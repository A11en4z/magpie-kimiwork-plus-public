// Synthetic only: loopback HTTP, fake Magpie responses, temporary files.
import { test, expect, spyOn } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { KimiAdapter } from './adapter.mjs';
import { createNativeMenuBridge } from './native-menu-bridge.mjs';

const GATEWAY = 'http://127.0.0.1:43119/v1';
const GATEWAY_KEY = 'synthetic-magpie-gateway-key';
const LOCAL_KEY = 'synthetic-dedicated-local-key';
const KIMI_KEY = 'synthetic-kimi-credential';
const PRIMARY = 'synthetic/primary';
const SECONDARY = 'synthetic/secondary';
const LIVE_ONLY = 'synthetic/live-only';
const SELECTED = 'synthetic/selected';
const OFFICIAL_GATEWAY = 'https://agent-gw.kimi.com/coding/v1';

const catalog = () => ({
  object: 'list',
  data: [
    {
      id: PRIMARY,
      display_name: 'Synthetic Primary',
      context_window: 262144,
      tool_call: true,
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      modalities: { input: ['text', 'image'] },
    },
    {
      id: SECONDARY,
      display_name: 'Synthetic Secondary',
      context_window: 131072,
      tool_call: true,
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'medium' }],
    },
    {
      id: SELECTED,
      display_name: 'Synthetic Selected',
      context_length: 131072,
      tool_call: true,
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'medium' }],
    },
    {
      id: LIVE_ONLY,
      display_name: 'Synthetic Hidden',
      context_window: 65536,
      reasoning: false,
    },
  ],
});

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

function seedConfig(adapter, overrides = {}) {
  writeJSON(adapter.configFile, {
    credentials: { kimiCode: { apiKey: KIMI_KEY } },
    model: {
      current: 'native-wire-model',
      models: { 'native-wire-model': { model: 'native-wire-model', provider: 'daimon-kimi-code' } },
      providers: {
        'daimon-kimi-code': { type: 'kimi', baseUrl: 'https://agent-gw.kimi.com/coding/v1' },
      },
    },
    unrelated: 'preserve-exactly',
    ...overrides,
  });
}

function fixture({ secondaryModel = '', modelOptions = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-native-menu-'));
  const adapter = new KimiAdapter({
    home: directory,
    kimiDir: path.join(directory, 'kimi'),
    stateDir: path.join(directory, 'state'),
    nativeMenuMode: false,
    fetchImpl: globalThis.fetch,
    rpcCall: async () => { throw Error('unexpected synthetic RPC'); },
  });
  seedConfig(adapter);
  writeJSON(adapter.connectionFile, {
    enabled: true,
    model: PRIMARY,
    secondaryModel,
    gateway: { url: GATEWAY, key: GATEWAY_KEY },
    modelOptions,
  });
  fs.mkdirSync(adapter.stateDir, { recursive: true });
  fs.writeFileSync(adapter.instructionsFile, 'Synthetic shared instructions.\n', 'utf8');
  return { adapter, directory };
}

function gatewayFetch(payload = catalog(), { count = 25, chatBody = null, chatHeaders = {} } = {}) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    requests.push({ url, method: init.method || 'GET', headers,
      body: typeof init.body === 'string' ? init.body : null });
    if (url === GATEWAY + '/models') {
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === GATEWAY + '/messages/count_tokens') {
      return new Response(JSON.stringify({ input_tokens: count }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === GATEWAY + '/chat/completions') {
      return new Response(chatBody || JSON.stringify({
        id: 'synthetic-completion',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json', ...chatHeaders } });
    }
    throw Error('unexpected synthetic fetch ' + url);
  };
  return { fetchImpl, requests };
}

async function own(adapter) {
  expect(adapter.bootstrap()).toBe(true);
  expect(adapter.ownLock()).toBe(true);
}

function seedSignedRoles(adapter) {
  const router = adapter.ensureAgentRouter();
  const liveModels = catalog().data.map(row => row.id);
  router.registerModels([SELECTED], liveModels);
  router.registerRoles({ primaryModel: PRIMARY, secondaryModel: SECONDARY }, liveModels);
  adapter.persistAgentBindings(router);
  adapter.state.agentPlugin = { id: 'local-work-model-roles-synthetic', phase: 'ready', files: {} };
  adapter.saveState();
  return {
    primary: router.profileText(PRIMARY, 'primary'),
    secondary: router.profileText(SECONDARY, 'secondary'),
    native: router.profileText(SELECTED),
  };
}

async function cleanup(f) {
  if (f.adapter.server) await f.adapter.stop();
  else {
    f.adapter.state = { active: false };
    f.adapter.releaseLock();
  }
  fs.rmSync(f.directory, { recursive: true, force: true });
}

test('the stable native endpoint routes a waiting request once with the replacement host credential', async () => {
  const f = fixture();
  const first = f.adapter;
  const key = 'a'.repeat(64);
  const synthetic = gatewayFetch();
  first.handoff = true;
  first.fetchImpl = synthetic.fetchImpl;
  fs.writeFileSync(path.join(first.stateDir, 'native-menu-key'), `${key}\n`, { mode: 0o600 });
  const bridge = await createNativeMenuBridge({ stateDir: first.stateDir });
  let next;
  try {
    const configuration = { enabled: true, apiKey: key, modelIds: [SELECTED] };
    await own(first);
    expect(await first.applyNativeMenu(configuration)).toMatchObject({ ready: true, endpoint: bridge.endpoint });
    await first.stop();

    const request = fetch(`${bridge.endpoint}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: SELECTED, messages: [{ role: 'user', content: 'test' }] }),
      signal: AbortSignal.timeout(5000),
    });
    next = new KimiAdapter({
      stateDir: first.stateDir, kimiDir: first.kimiDir, handoff: true,
      fetchImpl: synthetic.fetchImpl, rpcCall: first.rpcCall,
    });
    writeJSON(next.connectionFile, { enabled: true, model: PRIMARY,
      gateway: { url: GATEWAY, key: 'replacement-gateway-key' } });
    await own(next);
    expect(await next.applyNativeMenu(configuration)).toMatchObject({ ready: true, endpoint: bridge.endpoint });
    const result = await request;
    expect(result.status).toBe(200);
    expect((await result.json()).choices[0].message.content).toBe('ok');
    const requests = synthetic.requests.filter(row => row.url === `${GATEWAY}/chat/completions`);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.get('authorization')).toBe('Bearer replacement-gateway-key');
    expect(requests[0].headers.get('user-agent')).toBe('kimi-desktop');
  } finally {
    await next?.stop();
    await bridge.close();
    await cleanup(f);
  }
});

test('fixed mode is the constructor default and native activation cannot listen without ownership', async () => {
  const f = fixture();
  try {
    expect(f.adapter.nativeMenuMode).toBe(false);
    expect(f.adapter.nativeMenuEndpoint()).toBeNull();
    expect(f.adapter.bootstrap()).toBe(true);
    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [PRIMARY],
    });
    expect(status).toMatchObject({ requested: true, ready: false, code: 'native_menu_not_owner' });
    expect(f.adapter.server).toBeUndefined();
    expect(f.adapter.nativeMenuEndpoint()).toBeNull();
  } finally {
    await cleanup(f);
  }
});

test('native activation preserves signed roles, secondary ownership, model pools and the role plugin', async () => {
  const role = fixture({ secondaryModel: SECONDARY });
  const synthetic = gatewayFetch();
  role.adapter.fetchImpl = synthetic.fetchImpl;
  try {
    await own(role.adapter);
    role.adapter.state.secondary = {
      alias: 'synthetic-legacy-secondary',
      baseline: { model: null, enabled: null, hasSecondaryTable: false, hasExperimentalTable: false },
    };
    role.adapter.state.secondaryPool = {
      baseline: { models: {}, defaultModel: null, hasSecondaryTable: false, hasModelsTable: true },
      written: { models: {}, defaultModel: null, hasSecondaryTable: false, hasModelsTable: true },
    };
    seedSignedRoles(role.adapter);
    const restoredPools = spyOn(role.adapter, 'restoreModelPools');
    const retiredPlugin = spyOn(role.adapter, 'retireRolePlugin');
    const restoredSecondary = spyOn(role.adapter, 'restoreNativeSecondaryOnExit');
    const restoredPool = spyOn(role.adapter, 'restoreModelPoolOnExit');
    try {
      const status = await role.adapter.applyNativeMenu({
        enabled: true,
        apiKey: LOCAL_KEY,
        modelIds: [PRIMARY],
      });
      expect(status).toMatchObject({
        requested: true,
        ready: true,
        code: 'ready',
        roleBindingsReady: true,
      });
      expect(restoredPools).not.toHaveBeenCalled();
      expect(retiredPlugin).not.toHaveBeenCalled();
      expect(role.adapter.state.agentPlugin.phase).toBe('ready');
      expect(role.adapter.state.secondary.alias).toBe('synthetic-legacy-secondary');
      expect(role.adapter.state.secondaryPool.written).toEqual({
        models: {}, defaultModel: null, hasSecondaryTable: false, hasModelsTable: true,
      });

      await role.adapter.stop();
      expect(restoredSecondary).not.toHaveBeenCalled();
      expect(restoredPool).not.toHaveBeenCalled();
      expect(retiredPlugin).not.toHaveBeenCalled();
      expect(role.adapter.state.agentPlugin.phase).toBe('ready');
    } finally {
      restoredPools.mockRestore();
      retiredPlugin.mockRestore();
      restoredSecondary.mockRestore();
      restoredPool.mockRestore();
    }
  } finally {
    role.adapter.state = { active: false };
    await cleanup(role);
  }
});

test('native synchronous exit leaves owned secondary fields, model pools and role plugins in place', async () => {
  const f = fixture({ secondaryModel: SECONDARY });
  try {
    await own(f.adapter);
    f.adapter.state.secondary = {
      alias: 'synthetic-legacy-secondary',
      baseline: { model: null, enabled: null, hasSecondaryTable: false, hasExperimentalTable: false },
    };
    f.adapter.state.secondaryPool = {
      baseline: { models: {}, defaultModel: null, hasSecondaryTable: false, hasModelsTable: true },
      written: { models: {}, defaultModel: null, hasSecondaryTable: false, hasModelsTable: true },
    };
    seedSignedRoles(f.adapter);
    f.adapter.setNativeMenuMode(true);
    const restoredSecondary = spyOn(f.adapter, 'restoreNativeSecondaryOnExit');
    const restoredPool = spyOn(f.adapter, 'restoreModelPoolOnExit');
    const retiredPlugin = spyOn(f.adapter, 'retireRolePluginOnDisk');
    try {
      f.adapter.restoreFileOnExit();
      expect(restoredSecondary).not.toHaveBeenCalled();
      expect(restoredPool).not.toHaveBeenCalled();
      expect(retiredPlugin).not.toHaveBeenCalled();
      expect(f.adapter.state.agentPlugin.phase).toBe('ready');
      expect(f.adapter.state.secondary.alias).toBe('synthetic-legacy-secondary');
    } finally {
      restoredSecondary.mockRestore();
      restoredPool.mockRestore();
      retiredPlugin.mockRestore();
    }
  } finally {
    f.adapter.state = { active: false };
    await cleanup(f);
  }
});

test('native requests route KWP parent and authenticated primary, secondary and native profiles', async () => {
  const f = fixture({ secondaryModel: SECONDARY });
  const synthetic = gatewayFetch();
  f.adapter.fetchImpl = synthetic.fetchImpl;
  try {
    await own(f.adapter);
    const profiles = seedSignedRoles(f.adapter);
    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [LIVE_ONLY],
    });
    expect(status).toMatchObject({ ready: true, code: 'ready', roleBindingsReady: true });
    const endpoint = f.adapter.nativeMenuEndpoint();

    const send = async ({ identity, identityRole = 'system',
      userContent = 'Synthetic route request.', extra = {} } = {}) => {
      const messages = [
        ...(identity ? [{ role: identityRole, content: identity }] : []),
        { role: 'user', content: userContent },
      ];
      const response = await fetch(endpoint + '/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + LOCAL_KEY,
          'Content-Type': 'application/json',
          'x-user-supplied-role': 'secondary',
        },
        body: JSON.stringify({
          model: LIVE_ONLY,
          messages,
          userRoleClaim: 'secondary',
          ...extra,
        }),
      });
      return response;
    };
    const outboundModel = async response => {
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      const requests = synthetic.requests.filter(row => row.url.endsWith('/chat/completions'));
      const outbound = JSON.parse(requests.at(-1).body);
      expect(JSON.stringify(outbound)).not.toContain('[agent-profile-route');
      return outbound.model;
    };

    expect(await outboundModel(await send())).toBe(LIVE_ONLY);
    expect(await outboundModel(await send({ identity: profiles.primary, identityRole: 'developer' }))).toBe(PRIMARY);
    expect(await outboundModel(await send({
      identity: [{ type: 'text', text: profiles.secondary }],
    }))).toBe(SECONDARY);
    expect(await outboundModel(await send({ identity: profiles.native }))).toBe(SELECTED);
    expect(await outboundModel(await send({
      userContent: profiles.secondary,
      extra: { selectedRole: 'primary', route: 'secondary' },
    }))).toBe(LIVE_ONLY);

    const selectedOnly = await fetch(endpoint + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + LOCAL_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: SECONDARY, messages: [{ role: 'user', content: 'synthetic' }] }),
    });
    expect(selectedOnly.status).toBe(409);
    expect((await selectedOnly.json()).error.code).toBe('model_not_enabled_for_kimi');
  } finally {
    await cleanup(f);
  }
});

test('native responses still use the preserved scoped role plugin profiles', async () => {
  const f = fixture({
    secondaryModel: SECONDARY,
    modelOptions: {
      primary: { model: PRIMARY, reasoningEffort: '', contextTokens: null },
      secondary: { model: SECONDARY, reasoningEffort: '', contextTokens: null },
    },
  });
  const completion = {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        tool_calls: [{
          id: 'synthetic-agent-call',
          type: 'function',
          function: {
            name: 'Agent',
            arguments: JSON.stringify({
              prompt: 'Read the assigned synthetic file.',
              description: 'Read one synthetic file',
              model: 'secondary',
            }),
          },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  };
  const synthetic = gatewayFetch(catalog(), {
    chatBody: JSON.stringify(completion),
    chatHeaders: { 'content-type': 'application/json' },
  });
  f.adapter.fetchImpl = synthetic.fetchImpl;
  try {
    await own(f.adapter);
    seedSignedRoles(f.adapter);
    const router = f.adapter.ensureAgentRouter();
    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [LIVE_ONLY],
    });
    expect(status).toMatchObject({ ready: true, roleBindingsReady: true });

    const agentTool = {
      type: 'function',
      function: {
        name: 'Agent',
        description: 'Launch one synthetic worker.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['prompt', 'description'],
        },
      },
    };
    const response = await fetch(f.adapter.nativeMenuEndpoint() + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + LOCAL_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: LIVE_ONLY,
        messages: [{ role: 'user', content: 'Synthetic worker request.' }],
        tools: [agentTool],
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    const translated = JSON.parse(body.choices[0].message.tool_calls[0].function.arguments);
    expect(translated.subagent_type).toBe(router.profileName(SECONDARY, 'secondary'));
    expect(translated).not.toHaveProperty('model');
  } finally {
    await cleanup(f);
  }
});

test('native activation restores a legacy bridge file but waits for Kimi before listening', async () => {
  const f = fixture();
  const bridge = 'http://127.0.0.1:45678/v1';
  try {
    const document = JSON.parse(fs.readFileSync(f.adapter.configFile, 'utf8'));
    document.model.providers['daimon-kimi-code'].baseUrl = bridge;
    writeJSON(f.adapter.configFile, document);
    writeJSON(f.adapter.stateFile, {
      active: true,
      bridgeURL: bridge,
      originalBase: OFFICIAL_GATEWAY,
    });
    expect(f.adapter.bootstrap()).toBe(true);
    expect(f.adapter.ownLock()).toBe(true);

    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [PRIMARY],
    });
    expect(status).toMatchObject({
      requested: true,
      ready: false,
      code: 'native_menu_legacy_restore_pending',
    });
    expect(f.adapter.server).toBeUndefined();
    expect(f.adapter.nativeMenuEndpoint()).toBeNull();
    expect(JSON.parse(fs.readFileSync(f.adapter.configFile, 'utf8'))
      .model.providers['daimon-kimi-code'].baseUrl).toBe(OFFICIAL_GATEWAY);
    expect(f.adapter.state.active).toBe(true);
  } finally {
    await cleanup(f);
  }
});

test('a busy fixed-mode turn can still send follow-up inference while native mode waits', async () => {
  const f = fixture();
  const synthetic = gatewayFetch();
  try {
    f.adapter.fetchImpl = synthetic.fetchImpl;
    await own(f.adapter);
    await f.adapter.listen();
    const bridge = f.adapter.bridgeURL;
    const document = JSON.parse(fs.readFileSync(f.adapter.configFile, 'utf8'));
    document.model.providers['daimon-kimi-code'].baseUrl = bridge;
    writeJSON(f.adapter.configFile, document);
    writeJSON(f.adapter.runnerFile, { lifecycleStatus: 'running', activeKernelTurns: 1 });
    f.adapter.state = { active: true, bridgeURL: bridge, originalBase: OFFICIAL_GATEWAY };
    f.adapter.live = {
      model: PRIMARY, gatewayURL: GATEWAY, gatewayKey: GATEWAY_KEY, originalBase: OFFICIAL_GATEWAY,
    };
    const status = await f.adapter.applyNativeMenu({
      enabled: true, apiKey: LOCAL_KEY, modelIds: [SELECTED],
    });
    expect(status.code).toBe('native_menu_waiting_kimi_idle');
    expect(status.ready).toBe(false);
    const response = await fetch(bridge + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + KIMI_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'legacy-alias', messages: [{ role: 'user', content: 'synthetic' }] }),
    });
    expect(response.status).toBe(200);
    const forwarded = synthetic.requests.find(request => request.url.endsWith('/chat/completions'));
    expect(JSON.parse(forwarded.body).model).toBe(PRIMARY);
  } finally {
    await cleanup(f);
  }
});

test('switching back to fixed mode clears native routing and leaves Kimi configuration untouched', async () => {
  const f = fixture();
  const synthetic = gatewayFetch();
  f.adapter.fetchImpl = synthetic.fetchImpl;
  try {
    await own(f.adapter);
    const before = fs.readFileSync(f.adapter.configFile);
    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [PRIMARY],
    });
    expect(status.ready).toBe(true);
    expect(f.adapter.nativeMenuEndpoint()).not.toBeNull();

    const fixed = f.adapter.setNativeMenuMode(false);
    expect(fixed).toMatchObject({
      requested: false,
      configured: false,
      ready: false,
      code: 'native_menu_disabled',
      endpoint: null,
      roleBindingsReady: false,
    });
    expect(f.adapter.nativeMenuEndpoint()).toBeNull();
    expect(fs.readFileSync(f.adapter.configFile).equals(before)).toBe(true);
  } finally {
    await cleanup(f);
  }
});

test('raw native catalog preserves Magpie capabilities while the menu exposes only the live whitelist', async () => {
  const f = fixture();
  const synthetic = gatewayFetch();
  f.adapter.fetchImpl = synthetic.fetchImpl;
  try {
    await own(f.adapter);
    const raw = await f.adapter.readNativeMenuCatalog();
    expect(raw.data.map(row => row.id)).toEqual([PRIMARY, SECONDARY, SELECTED, LIVE_ONLY]);
    expect(raw.data[0]).toMatchObject({
      tool_call: true,
      context_window: 262144,
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    });

    const reused = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: GATEWAY_KEY,
      modelIds: [PRIMARY],
    });
    expect(reused).toMatchObject({ ready: false, code: 'native_menu_key_not_dedicated' });
    expect(f.adapter.server).toBeUndefined();
    expect(f.adapter.nativeMenuEndpoint()).toBeNull();

    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [PRIMARY, LIVE_ONLY, 'synthetic/not-live'],
    });
    expect(status).toMatchObject({
      ready: true,
      code: 'ready',
      modelIds: [PRIMARY, LIVE_ONLY],
    });
    const endpoint = f.adapter.nativeMenuEndpoint();
    expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);

    const list = await fetch(endpoint + '/models', {
      headers: { Authorization: 'Bearer ' + LOCAL_KEY },
    });
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.data.map(row => row.id)).toEqual([PRIMARY, LIVE_ONLY]);
    expect(body.data[0]).toMatchObject({
      object: 'model',
      context_length: 262144,
      supports_tool_call: true,
      supports_reasoning: true,
      supports_image_in: true,
    });
    expect(body.data[1].supports_tool_call).toBe(false);

    for (const headers of [
      { Authorization: 'Bearer ' + KIMI_KEY },
      { Authorization: 'Bearer ' + LOCAL_KEY, Origin: 'https://example.invalid' },
    ]) {
      const refused = await fetch(endpoint + '/models', { headers });
      expect([401, 403]).toContain(refused.status);
    }
  } finally {
    await cleanup(f);
  }
});

test('a changed gateway connection cannot reuse the previous directory authorization', async () => {
  const f = fixture();
  const synthetic = gatewayFetch();
  try {
    f.adapter.fetchImpl = synthetic.fetchImpl;
    await own(f.adapter);
    const status = await f.adapter.applyNativeMenu({
      enabled: true, apiKey: LOCAL_KEY, modelIds: [PRIMARY],
    });
    expect(status.ready).toBe(true);
    f.adapter.fetchImpl = async (input, init) => {
      const response = await synthetic.fetchImpl(input, init);
      if (String(input) === GATEWAY + '/models') {
        const previous = JSON.parse(fs.readFileSync(f.adapter.connectionFile, 'utf8'));
        writeJSON(f.adapter.connectionFile, {
          ...previous,
          gateway: { url: 'http://127.0.0.1:43120/v1', key: 'synthetic-new-key' },
        });
      }
      return response;
    };
    const response = await fetch(status.endpoint + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + LOCAL_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: PRIMARY, messages: [{ role: 'user', content: 'synthetic' }] }),
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('connection_changed');
    expect(synthetic.requests.some(row => row.method === 'POST')).toBe(false);
  } finally {
    await cleanup(f);
  }
});

test('native inference keeps full IDs, instructions, bound context/reasoning, gateway headers and streaming', async () => {
  const f = fixture({
    modelOptions: {
      primary: { model: PRIMARY, reasoningEffort: 'high', contextTokens: 1000 },
    },
  });
  const sse = 'data: {"id":"synthetic-stream","choices":[{"index":0,"delta":{"content":"synthetic"},"finish_reason":"stop"}]}\n\n'
    + 'data: [DONE]\n\n';
  const synthetic = gatewayFetch(catalog(), {
    count: 25,
    chatBody: new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'retry-after': '7' },
    }).body,
    chatHeaders: { 'content-type': 'text/event-stream', 'retry-after': '7' },
  });
  f.adapter.fetchImpl = synthetic.fetchImpl;
  try {
    await own(f.adapter);
    const status = await f.adapter.applyNativeMenu({
      enabled: true,
      apiKey: LOCAL_KEY,
      modelIds: [PRIMARY],
    });
    expect(status.ready).toBe(true);

    const response = await fetch(f.adapter.nativeMenuEndpoint() + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + LOCAL_KEY,
        'Content-Type': 'application/json',
        'User-Agent': 'Synthetic KimiWork+',
        'x-msh-version': 'synthetic-msh',
        'r-timezone': 'Asia/Shanghai',
        'session_id': 'synthetic-session',
        'x-user-supplied-role': 'secondary',
      },
      body: JSON.stringify({
        model: PRIMARY,
        messages: [{ role: 'user', content: 'Synthetic request' }],
        thinking: { enabled: true, effort: 'max' },
        userRoleClaim: 'secondary',
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(await response.text()).toBe(sse);

    const count = synthetic.requests.find(row => row.url.endsWith('/messages/count_tokens'));
    const chat = synthetic.requests.find(row => row.url.endsWith('/chat/completions'));
    expect(count.headers.get('authorization')).toBe('Bearer ' + GATEWAY_KEY);
    expect(count.headers.get('user-agent')).toBe('kimi-desktop');
    expect(chat.headers.get('authorization')).toBe('Bearer ' + GATEWAY_KEY);
    expect(chat.headers.get('user-agent')).toBe('kimi-desktop');
    expect(chat.headers.get('x-msh-version')).toBe('synthetic-msh');
    expect(chat.headers.get('r-timezone')).toBe('Asia/Shanghai');
    expect(chat.headers.get('session_id')).toBe('synthetic-session');
    expect(JSON.stringify([...chat.headers])).not.toContain(LOCAL_KEY);
    const outbound = JSON.parse(chat.body);
    expect(outbound.model).toBe(PRIMARY);
    expect(outbound.reasoning_effort).toBe('high');
    expect(outbound).not.toHaveProperty('thinking');
    expect(outbound.messages[0].role).toBe('system');
    expect(outbound.messages[0].content).toContain('Synthetic shared instructions.');
    expect(outbound.userRoleClaim).toBe('secondary');
  } finally {
    await cleanup(f);
  }
});

test('native role authority stays authenticated and concurrent activation creates one loopback listener', async () => {
  const f = fixture();
  const synthetic = gatewayFetch();
  f.adapter.fetchImpl = synthetic.fetchImpl;
  const createServer = spyOn(http, 'createServer');
  try {
    await own(f.adapter);
    const profiles = seedSignedRoles(f.adapter);
    const tampered = profiles.secondary.replace(/:([a-f0-9]{64})\n/,
      (_, mac) => ':' + (mac[0] === '0' ? '1' : '0') + mac.slice(1) + '\n');
    await Promise.all([
      f.adapter.applyNativeMenu({ enabled: true, apiKey: LOCAL_KEY, modelIds: [PRIMARY] }),
      f.adapter.applyNativeMenu({ enabled: true, apiKey: LOCAL_KEY, modelIds: [PRIMARY] }),
    ]);
    expect(createServer).toHaveBeenCalledTimes(1);

    const refused = await fetch(f.adapter.nativeMenuEndpoint() + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + LOCAL_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: PRIMARY,
        messages: [{
          role: 'system',
          content: tampered,
        }],
      }),
    });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe('agent_profile_unbound');
    expect(synthetic.requests.some(row => row.url.endsWith('/chat/completions'))).toBe(false);
  } finally {
    createServer.mockRestore();
    await cleanup(f);
  }
});

test('stopping waits for settings and native controller before legacy restore', async () => {
  const f = fixture();
  const events = [];
  try {
    await own(f.adapter);
    f.adapter.settingsServer = { stop: async () => { events.push('settings'); } };
    f.adapter.nativeMenuController = { stop: async () => { events.push('native_controller'); } };
    const restore = spyOn(f.adapter, 'restore').mockImplementation(async () => {
      events.push('restore');
      return { restored: true, waiting: false };
    });
    try {
      await f.adapter.stop();
    } finally {
      restore.mockRestore();
    }
    expect(events).toEqual(['settings', 'native_controller', 'restore']);
  } finally {
    await cleanup(f);
  }
});
