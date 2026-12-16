import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COMPANION_ACTION,
  COMPANION_STATE,
  NATIVE_MENU_CONNECTION_ID,
  NATIVE_MENU_OWNERSHIP_FILE,
  NATIVE_MENU_PROVIDER_PRESET_ID,
  createNativeMenuCompanion,
} from './native-menu-companion.mjs';

const API_SECRET = 'synthetic-magpie-api-key';
const UPDATED_API_SECRET = 'synthetic-magpie-api-key-port-2';

const clone = value => structuredClone(value);
const revisionOf = document => crypto.createHash('sha256')
  .update(JSON.stringify(document))
  .digest('hex');

function foreignConnection(id = 'foreign') {
  return {
    id,
    name: 'Foreign workspace',
    providerPresetId: 'foreign',
    baseURL: 'https://models.example.test/v1',
    apiKeyEnv: `${id.toUpperCase()}_KEY`,
    protocols: ['responses'],
  };
}

function foreignModel(connectionId = 'foreign', id = `${connectionId}/model`) {
  return {
    id,
    name: 'Foreign model',
    connectionId,
    upstreamModelId: id,
    protocol: 'responses',
    contextWindow: 65536,
    tools: true,
    reasoning: false,
  };
}

function model(id, overrides = {}) {
  return {
    id,
    name: `Magpie ${id}`,
    protocol: 'responses',
    contextWindow: 200000,
    tools: true,
    reasoning: true,
    reasoningEfforts: ['medium', 'high'],
    defaultEffort: 'high',
    inputModalities: ['text', 'image'],
    ...overrides,
  };
}

function nativeMenuModelID(upstreamModelID, protocol = 'responses') {
  const digest = crypto.createHash('sha256')
    .update(`${protocol}\0${upstreamModelID}`)
    .digest('hex')
    .slice(0, 24);
  return protocol === 'chat' ? `kimi-magpie-${digest}` : `magpie-${digest}`;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

class SyntheticDaemon {
  constructor(stateDir, options = {}) {
    this.stateDir = stateDir;
    this.key = options.key || 'a'.repeat(64);
    this.version = options.version || '1.1.17';
    this.buildId = options.buildId || 'synthetic-v1117';
    this.autoTakeover = options.autoTakeover === true;
    this.restartRequired = false;
    this.autoSync = clone(options.autoSync || { state: 'idle', pending: false });
    this.integration = clone(options.integration || {
      state: 'unchecked',
      imported: false,
      applied: false,
      adopted: false,
    });
    this.config = clone(options.config || { connections: [], models: [] });
    this.activeConnectionsOverride = Array.isArray(options.activeConnections)
      ? clone(options.activeConnections)
      : null;
    this.requests = [];
    this.server = null;
    this.port = 0;
    this.beforeWorkspace = null;
    this.workspacePosts = 0;
    this.autoTakeoverPosts = 0;
    this.autoTakeoverPayloads = [];
    this.dropAutoTakeoverResponses = 0;
    this.dropWorkspaceResponses = 0;
    this.handler = this.handle.bind(this);
  }

  get url() {
    return `http://127.0.0.1:${this.port}`;
  }

  get revision() {
    return revisionOf({ ...this.config, autoTakeover: this.autoTakeover });
  }

  async start() {
    await this.bind();
    await this.writeEndpoint();
    return this;
  }

  async bind() {
    this.server = http.createServer(this.handler);
    const address = await listen(this.server);
    this.port = address.port;
  }

  async relocate({ rotateKey = false } = {}) {
    const previousPort = this.port;
    await closeServer(this.server);
    if (rotateKey) this.key = 'b'.repeat(64);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await this.bind();
      if (this.port !== previousPort) break;
      await closeServer(this.server);
    }
    await this.writeEndpoint();
  }

  async writeEndpoint() {
    await fs.mkdir(this.stateDir, { recursive: true });
    await fs.writeFile(path.join(this.stateDir, 'desktop-endpoint.json'), JSON.stringify({
      url: this.url,
      key: this.key,
      pid: 4100,
      version: this.version,
      buildId: this.buildId,
    }));
  }

  async mutate(mutator) {
    const next = clone(this.config);
    mutator(next);
    this.config = next;
  }

  setNative({ autoSync = this.autoSync, integration = this.integration } = {}) {
    this.autoSync = clone(autoSync);
    this.integration = clone(integration);
  }

  projectedConnections(connections = this.config.connections) {
    return connections.map(connection => ({
      ...connection,
      apiKeySet: true,
      environment: { apiKeySet: true },
      legacy: false,
      modelCount: this.config.models.filter(model => model.connectionId === connection.id).length,
    }));
  }

  stateDocument() {
    return {
      schemaVersion: 1,
      revision: this.revision,
      capabilities: { modelEditor: { upstreamProtocol: true } },
      integrationMode: 'gateway',
      kimiK3Compatibility: true,
      autoTakeover: this.autoTakeover,
      integration: {
        ...this.integration,
        autoSync: this.autoSync,
        autoTakeover: { enabled: this.autoTakeover, state: this.autoTakeover ? 'watching' : 'disabled' },
      },
      models: this.config.models,
      connections: {
        active: this.activeConnectionsOverride === null
          ? this.projectedConnections()
          : this.projectedConnections(this.activeConnectionsOverride),
        saved: this.projectedConnections(),
        restartRequired: this.restartRequired,
      },
    };
  }

  reply(response, status, value) {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  }

  async readJSON(request) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  }

  async handle(request, response) {
    const host = `127.0.0.1:${this.port}`;
    this.requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      origin: request.headers.origin,
      host: request.headers.host,
    });
    if (request.headers.host !== host) {
      this.reply(response, 403, { error: { code: 'origin_refused' } });
      return;
    }
    if (request.headers.authorization !== `Bearer ${this.key}`) {
      this.reply(response, 401, { error: { code: 'unauthorized' } });
      return;
    }
    if (request.method === 'GET' && request.url === '/api/health') {
      this.reply(response, 200, {
        version: this.version,
        buildId: this.buildId,
        pid: 4100,
        state: 'running',
        isolated: true,
      });
      return;
    }
    if (request.method === 'GET' && request.url === '/api/state') {
      this.reply(response, 200, this.stateDocument());
      return;
    }
    if (request.method === 'POST' && request.url === '/api/auto-takeover') {
      if (request.headers.origin !== this.url
          || request.headers['content-type'] !== 'application/json') {
        this.reply(response, 403, { error: { code: 'origin_refused' } });
        return;
      }
      const body = await this.readJSON(request);
      this.autoTakeoverPosts += 1;
      this.autoTakeoverPayloads.push(clone(body));
      if (body.revision !== this.revision || typeof body.enabled !== 'boolean') {
        this.reply(response, 409, { error: { code: 'configuration_conflict' } });
        return;
      }
      this.autoTakeover = body.enabled;
      if (this.dropAutoTakeoverResponses > 0) {
        this.dropAutoTakeoverResponses -= 1;
        request.socket.destroy();
        return;
      }
      this.reply(response, 200, { ok: true, state: this.stateDocument() });
      return;
    }
    if (request.method === 'POST' && request.url === '/api/workspace') {
      if (request.headers.origin !== this.url
          || request.headers['content-type'] !== 'application/json') {
        this.reply(response, 403, { error: { code: 'origin_refused' } });
        return;
      }
      const body = await this.readJSON(request);
      this.workspacePosts += 1;
      if (body.connections.some(row => 'modelCount' in row || 'apiKeySet' in row
          || 'environment' in row || 'legacy' in row)) {
        this.reply(response, 400, { error: { code: 'invalid_connections' } });
        return;
      }
      if (this.beforeWorkspace) {
        const action = await this.beforeWorkspace({
          body: clone(body),
          post: this.workspacePosts,
          fixture: this,
        });
        if (action === 'conflict') {
          this.reply(response, 409, { error: { code: 'configuration_conflict' } });
          return;
        }
      }
      if (body.revision !== this.revision) {
        this.reply(response, 409, { error: { code: 'configuration_conflict' } });
        return;
      }
      this.config = {
        connections: body.connections.map(row => {
          const { apiKey: _apiKey, ...connection } = row;
          return connection;
        }),
        models: clone(body.models),
      };
      if (this.dropWorkspaceResponses > 0) {
        this.dropWorkspaceResponses -= 1;
        request.socket.destroy();
        return;
      }
      this.reply(response, 200, { ok: true, state: this.stateDocument() });
      return;
    }
    this.reply(response, 404, { error: { code: 'not_found' } });
  }

  async close() {
    if (this.server) await closeServer(this.server);
  }
}

async function fixture(options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-native-menu-'));
  const daemon = await new SyntheticDaemon(directory, options).start();
  return {
    directory,
    daemon,
    companion: extra => createNativeMenuCompanion({
      stateDir: directory,
      timeoutMs: 1000,
      now: () => 1_800_000_000_000,
      ...extra,
    }),
    async cleanup() {
      await daemon.close();
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

function errorCode(code) {
  return error => {
    assert.equal(error?.code, code);
    return true;
  };
}

test('readStatus and assertCanOwn distinguish an empty workspace from foreign models', async () => {
  const empty = await fixture();
  const foreign = await fixture({
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
  });
  try {
    const emptyClient = empty.companion();
    const emptyStatus = await emptyClient.readStatus();
    assert.equal(emptyStatus.state, COMPANION_STATE.UNOWNED);
    assert.equal(emptyStatus.canOwn, true);
    assert.equal(emptyStatus.startup.serviceAutoStart, false);
    assert.equal(emptyStatus.startup.takeoverAutoStart, false);
    await emptyClient.assertCanOwn();

    const foreignClient = foreign.companion();
    const foreignStatus = await foreignClient.readStatus();
    assert.equal(foreignStatus.state, COMPANION_STATE.FOREIGN_WORKSPACE);
    assert.equal(foreignStatus.canOwn, true);
    assert.equal(foreignStatus.workspace.foreignModels, 1);
    await foreignClient.assertCanOwn();
    const before = clone(foreign.daemon.config);
    await assert.rejects(
      foreignClient.sync({
        baseURL: 'http://127.0.0.1:3456/v1',
        apiKey: API_SECRET,
        models: [model('magpie/model')],
      }),
      errorCode('native_menu_foreign_workspace'),
    );
    assert.deepEqual(foreign.daemon.config, before);
    assert.equal(foreign.daemon.workspacePosts, 0);
  } finally {
    await empty.cleanup();
    await foreign.cleanup();
  }
});

test('active and saved configuration waiting for a daemon restart blocks mutation', async () => {
  const f = await fixture();
  try {
    f.daemon.restartRequired = true;
    const client = f.companion();
    await assert.rejects(client.assertCanOwn(), errorCode('native_menu_companion_restart_required'));
    await assert.rejects(client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('example/model')],
    }), errorCode('native_menu_companion_restart_required'));
    await assert.rejects(client.release(), errorCode('native_menu_companion_restart_required'));
    assert.equal(f.daemon.workspacePosts, 0);
  } finally {
    await f.cleanup();
  }
});

test('oversized workspace blocks managed sync and release before changing takeover', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: { connections: [foreignConnection()], models: [foreignModel()] },
  });
  try {
    const client = f.companion();
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('magpie/model')],
    };
    const ownershipFile = path.join(f.daemon.stateDir, NATIVE_MENU_OWNERSHIP_FILE);
    const small = clone(f.daemon.config.models);
    const large = Array.from({ length: 140 }, (_, i) => ({
      ...foreignModel('foreign', `foreign/model-${i}`),
      name: `Model ${i} ${'测试'.repeat(30)}`,
    }));
    await f.daemon.mutate(config => { config.models = large; });
    const beforeSync = f.daemon.revision;
    await assert.rejects(client.enableManagedWorkspace(input), errorCode('native_menu_workspace_too_large'));
    assert.equal(f.daemon.revision, beforeSync);
    assert.equal(f.daemon.autoTakeoverPosts, 0);
    assert.equal(f.daemon.workspacePosts, 0);
    await assert.rejects(fs.stat(ownershipFile), { code: 'ENOENT' });

    await f.daemon.mutate(config => { config.models = small; });
    await client.enableManagedWorkspace(input);
    await f.daemon.mutate(config => {
      config.models = config.models.filter(row => row.connectionId === NATIVE_MENU_CONNECTION_ID).concat(large);
    });
    const beforeRelease = f.daemon.revision;
    const beforeOwnership = await fs.readFile(ownershipFile, 'utf8');
    const posts = [f.daemon.autoTakeoverPosts, f.daemon.workspacePosts];
    await assert.rejects(client.release(), errorCode('native_menu_workspace_too_large'));
    assert.equal(f.daemon.revision, beforeRelease);
    assert.equal(f.daemon.autoTakeover, true);
    assert.deepEqual([f.daemon.autoTakeoverPosts, f.daemon.workspacePosts], posts);
    assert.equal(await fs.readFile(ownershipFile, 'utf8'), beforeOwnership);
  } finally {
    await f.cleanup();
  }
});

test('managed sync adopts a foreign workspace through saved config and enables managed takeover', async () => {
  const f = await fixture({
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const foreignConnectionsBefore = clone(f.daemon.config.connections);
    const foreignModelsBefore = clone(f.daemon.config.models);
    const client = f.companion();
    const result = await client.enableManagedWorkspace({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    assert.equal(result.state, COMPANION_STATE.READY);
    assert.equal(result.changed, true);
    assert.equal(result.takeover, 'managed');
    assert.equal(result.automatic, true);
    assert.equal(result.startup.takeoverAutoStart, true);
    assert.equal(result.readiness, 'ready');
    assert.equal(result.ownership.takeover, 'managed');
    assert.equal(f.daemon.autoTakeover, true);
    assert.equal(f.daemon.autoTakeoverPosts, 1);
    assert.deepEqual(f.daemon.autoTakeoverPayloads.map(row => row.enabled), [true]);
    assert.equal(f.daemon.workspacePosts, 1);
    assert.deepEqual(
      f.daemon.config.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
      foreignConnectionsBefore,
    );
    assert.deepEqual(
      f.daemon.config.models.filter(row => row.connectionId !== NATIVE_MENU_CONNECTION_ID),
      foreignModelsBefore,
    );

    const ownership = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.deepEqual(ownership.takeover, { managed: true, baselineEnabled: false });
    assert.equal(ownership.pending, null);
  } finally {
    await f.cleanup();
  }
});

test('managed sync disables and re-enables external auto takeover around one workspace write', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const client = f.companion();
    const result = await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      managed: true,
      models: [model('openai/gpt-5')],
    });
    assert.equal(result.takeover, 'managed');
    assert.equal(result.automatic, true);
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [false, true],
    );
    const mutationPaths = f.daemon.requests
      .filter(row => row.method === 'POST')
      .map(row => row.path);
    assert.deepEqual(mutationPaths, [
      '/api/auto-takeover',
      '/api/workspace',
      '/api/auto-takeover',
    ]);
    assert.deepEqual(f.daemon.config.connections.slice(0, 1), [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models.slice(0, 1), [foreignModel()]);
  } finally {
    await f.cleanup();
  }
});

test('managed sync is idempotent after ownership and takeover are verified', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      managed: true,
      models: [model('openai/gpt-5')],
    };
    const client = f.companion();
    const first = await client.sync(input);
    assert.equal(first.takeover, 'managed');
    const repeat = await client.sync(input);
    assert.equal(repeat.state, COMPANION_STATE.READY);
    assert.equal(repeat.changed, false);
    assert.equal(repeat.posted, false);
    assert.equal(repeat.takeover, 'managed');
    assert.equal(repeat.automatic, true);
    assert.equal(f.daemon.workspacePosts, 1);
    assert.equal(f.daemon.autoTakeoverPosts, 1);
  } finally {
    await f.cleanup();
  }
});

test('managed sync re-posts when the daemon keeps no sync evidence', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      managed: true,
      models: [model('openai/gpt-5')],
    };
    const client = f.companion();
    await client.sync(input);
    const posts = f.daemon.workspacePosts;
    // A restart keeps the rows but resets the evidence that they were synced.
    f.daemon.setNative({
      autoSync: { state: 'idle', pending: false },
      integration: { state: 'ready', imported: true, applied: true, adopted: true },
    });
    f.daemon.beforeWorkspace = async ({ post }) => {
      if (post === posts + 1) f.daemon.autoSync = { state: 'synced', pending: false };
      return 'ok';
    };

    const again = await client.sync(input);
    assert.equal(f.daemon.workspacePosts, posts + 1);
    assert.equal(again.readiness, 'ready');
    assert.equal(again.sync, 'synced');
    assert.equal(f.daemon.workspacePosts, posts + 1);
  } finally {
    f.daemon.beforeWorkspace = null;
    await f.cleanup();
  }
});

test('an idle daemon must prove the full active route and alias set before skipping a write', async () => {
  const f = await fixture({ autoSync: { state: 'synced', pending: false } });
  try {
    const input = { baseURL: 'http://127.0.0.1:3456/v1', apiKey: API_SECRET,
      managed: true, models: [model('openai/gpt-5')] };
    const client = f.companion();
    await client.sync(input);
    const previous = f.daemon.workspacePosts;
    const original = f.daemon.stateDocument.bind(f.daemon);
    const url = 'http://127.0.0.1:5678/v1';
    f.daemon.stateDocument = () => ({ ...original(), gateway: { state: 'running', url } });
    const integration = {
      state: 'ready', imported: true, applied: true, credentialRef: 'fixture',
      aliases: { [f.daemon.config.models[0].id]: 'visible' },
      readback: { active: true, accountVerified: true, profilePresent: true, configPresent: true,
        storePresent: true, credentialRef: 'fixture', models: 1, aliases: ['visible'], url },
    };
    f.daemon.setNative({ autoSync: { state: 'idle', pending: false }, integration });
    const verified = await client.sync(input);
    assert.equal(verified.readiness, 'ready');
    assert.equal(verified.importedCount, 1);
    assert.equal(f.daemon.workspacePosts, previous);
    for (const patch of [{ aliases: ['different'] }, { accountVerified: false },
      { credentialRef: 'unrelated' }, { url: 'http://127.0.0.1:9999/v1' }]) {
      f.daemon.setNative({ integration: { ...integration, readback: { ...integration.readback, ...patch } } });
      assert.notEqual((await client.readStatus()).readiness, 'ready');
    }
  } finally { await f.cleanup(); }
});

test('managed sync reads saved rows even when active rows differ or are stale', async () => {
  const f = await fixture({
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    activeConnections: [],
  });
  try {
    const client = f.companion();
    const result = await client.enableManagedWorkspace({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    assert.equal(result.state, COMPANION_STATE.READY);
    assert.deepEqual(f.daemon.config.connections.slice(0, 1), [foreignConnection()]);
    assert.equal(f.daemon.config.models[0].id, 'foreign/model');
  } finally {
    await f.cleanup();
  }
});

test('managed sync rejects unknown owned rows and foreign ID collisions without mutation', async () => {
  const unknownOwned = await fixture({
    config: {
      connections: [{
        ...foreignConnection('unknown-owned-connection'),
        providerPresetId: 'magpie-native-menu',
      }],
      models: [],
    },
  });
  const foreignModelID = nativeMenuModelID('openai/gpt-5');
  const foreignCollision = await fixture({
    config: {
      connections: [foreignConnection(foreignModelID)],
      models: [foreignModel(foreignModelID, 'foreign/collision')],
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      managed: true,
      models: [model('openai/gpt-5')],
    };
    await assert.rejects(
      unknownOwned.companion().sync(input),
      errorCode('native_menu_unknown_owned_connection'),
    );
    assert.equal(unknownOwned.daemon.workspacePosts, 0);
    assert.equal(unknownOwned.daemon.autoTakeoverPosts, 0);

    await assert.rejects(
      foreignCollision.companion().sync(input),
      errorCode('native_menu_foreign_connection_id_collision'),
    );
    assert.equal(foreignCollision.daemon.workspacePosts, 0);
    assert.equal(foreignCollision.daemon.autoTakeoverPosts, 0);
  } finally {
    await unknownOwned.cleanup();
    await foreignCollision.cleanup();
  }
});

test('managed sync restores the external takeover baseline before retrying a workspace conflict', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    let conflicts = 1;
    f.daemon.beforeWorkspace = async () => {
      if (conflicts <= 0) return undefined;
      conflicts -= 1;
      return 'conflict';
    };
    const result = await f.companion().sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      managed: true,
      models: [model('openai/gpt-5')],
    });
    assert.equal(result.state, COMPANION_STATE.READY);
    assert.equal(result.takeover, 'managed');
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [false, true, false, true],
    );
    assert.equal(f.daemon.workspacePosts, 2);
    assert.deepEqual(f.daemon.config.connections.slice(0, 1), [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models.slice(0, 1), [foreignModel()]);
  } finally {
    await f.cleanup();
  }
});

test('managed sync restores the takeover baseline when the disable response is interrupted', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      managed: true,
      models: [model('openai/gpt-5')],
    };
    f.daemon.dropAutoTakeoverResponses = 1;
    const client = f.companion();
    await assert.rejects(
      client.sync(input),
      errorCode('native_menu_daemon_unavailable'),
    );
    assert.equal(f.daemon.autoTakeover, true);
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);
    await assert.rejects(
      fs.access(path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE)),
      /ENOENT/,
    );

    const recovered = await client.sync(input);
    assert.equal(recovered.state, COMPANION_STATE.READY);
    assert.equal(recovered.takeover, 'managed');
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [false, true, false, true],
    );
    assert.equal(f.daemon.workspacePosts, 1);
  } finally {
    await f.cleanup();
  }
});

test('managed takeover keeps its original baseline across restart and restores it after release', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  const rawFetch = globalThis.fetch;
  let interrupted = true;
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const flaky = f.companion({
      fetch: async (...args) => {
        const method = String(args[1]?.method || 'GET').toUpperCase();
        const pathname = new URL(String(args[0])).pathname;
        const body = method === 'POST' && typeof args[1]?.body === 'string'
          ? JSON.parse(args[1].body)
          : null;
        if (interrupted && method === 'POST' && pathname === '/api/workspace') {
          throw new Error('synthetic pre-send workspace failure');
        }
        if (interrupted && method === 'POST'
            && pathname === '/api/auto-takeover' && body?.enabled === true) {
          throw new Error('synthetic recovery failure');
        }
        return rawFetch(...args);
      },
    });
    await assert.rejects(
      flaky.enableManagedWorkspace(input),
      errorCode('native_menu_daemon_unavailable'),
    );
    assert.equal(f.daemon.autoTakeover, false);
    const pending = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(pending.pending.managed, true);
    assert.equal(pending.pending.takeoverBaseline, true);
    const pendingStatus = await flaky.readStatus();
    assert.equal(pendingStatus.state, COMPANION_STATE.TAKEOVER_PENDING);
    assert.equal(pendingStatus.action, COMPANION_ACTION.RESUME_MANAGED_TAKEOVER);
    assert.equal(pendingStatus.takeover, 'managed_pending');
    assert.equal(pendingStatus.automatic, false);
    await assert.rejects(
      flaky.release(),
      errorCode('native_menu_takeover_pending'),
    );

    interrupted = false;
    const restarted = f.companion();
    const reconciled = await restarted.enableManagedWorkspace(input);
    assert.equal(reconciled.state, COMPANION_STATE.READY);
    assert.equal(reconciled.takeover, 'managed');
    assert.equal(reconciled.automatic, true);
    const ownership = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.deepEqual(ownership.takeover, { managed: true, baselineEnabled: true });

    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    const released = await restarted.release();
    assert.equal(released.released, true);
    assert.equal(f.daemon.autoTakeover, true);
    assert.equal(released.startup.takeoverAutoStart, true);
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [false, true, false, true],
    );
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);
  } finally {
    interrupted = false;
    await f.cleanup();
  }
});

test('resume completes a written workspace whose managed takeover was interrupted', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  const rawFetch = globalThis.fetch;
  let interruptedAfterWorkspace = false;
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const flaky = f.companion({
      fetch: async (...args) => {
        const method = String(args[1]?.method || 'GET').toUpperCase();
        const pathname = new URL(String(args[0])).pathname;
        const body = method === 'POST' && typeof args[1]?.body === 'string'
          ? JSON.parse(args[1].body)
          : null;
        if (!interruptedAfterWorkspace && method === 'POST'
            && pathname === '/api/auto-takeover' && body?.enabled === true) {
          interruptedAfterWorkspace = true;
          throw new Error('synthetic takeover response loss');
        }
        if (interruptedAfterWorkspace) throw new Error('synthetic host interruption');
        return rawFetch(...args);
      },
    });
    await assert.rejects(
      flaky.enableManagedWorkspace(input),
      errorCode('native_menu_daemon_unavailable'),
    );
    assert.equal(f.daemon.workspacePosts, 1);
    assert.equal(f.daemon.autoTakeover, false);
    const interrupted = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(interrupted.pending.operation, 'sync');
    assert.equal(interrupted.pending.managed, true);

    const restarted = f.companion();
    const repaired = await restarted.resumeManagedWorkspace(input);
    assert.equal(repaired.state, COMPANION_STATE.READY);
    assert.equal(repaired.takeover, 'managed');
    assert.equal(repaired.automatic, true);
    assert.equal(f.daemon.autoTakeover, true);
    assert.deepEqual(f.daemon.autoTakeoverPayloads.map(row => row.enabled), [true]);
    const settled = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(settled.pending, null);
    assert.deepEqual(settled.takeover, { managed: true, baselineEnabled: false });
  } finally {
    await f.cleanup();
  }
});

test('managed release disables takeover before cleanup and leaves a disabled baseline disabled', async () => {
  const f = await fixture({
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const client = f.companion();
    await client.enableManagedWorkspace(input);
    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });

    const released = await client.release();
    assert.equal(released.state, COMPANION_STATE.RELEASED);
    assert.equal(released.released, true);
    assert.equal(released.changed, true);
    assert.equal(released.automatic, false);
    assert.equal(f.daemon.autoTakeover, false);
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [true, false],
    );
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);

    const restarted = f.companion();
    const repeated = await restarted.release();
    assert.equal(repeated.released, true);
    assert.equal(repeated.changed, false);
    assert.equal(f.daemon.autoTakeover, false);
    assert.equal(f.daemon.autoTakeoverPosts, 2);
  } finally {
    await f.cleanup();
  }
});

test('readback verifies only managed models and ignores other Kimi account models', async () => {
  const f = await fixture();
  try {
    const client = f.companion();
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
      managed: true,
    };
    await client.enableManagedWorkspace(input);
    const ownedModelID = f.daemon.config.models[0].id;
    assert.equal(f.daemon.config.models[0].connectionId, NATIVE_MENU_CONNECTION_ID);
    const original = f.daemon.stateDocument.bind(f.daemon);
    const readbackURL = 'http://127.0.0.1:5678/v1';
    f.daemon.stateDocument = () => ({ ...original(), gateway: { state: 'running', url: readbackURL } });
    const integration = {
      state: 'ready', imported: true, applied: true, credentialRef: 'fixture',
      aliases: { [ownedModelID]: 'visible-alias' },
    };
    const readback = {
      active: true, accountVerified: true, profilePresent: true, configPresent: true,
      storePresent: true, credentialRef: 'fixture', url: readbackURL,
    };
    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { ...integration, readback: {
        ...readback, models: 2, aliases: ['account-alias', 'visible-alias'],
      } },
    });
    const ready = await client.sync(input);
    assert.equal(ready.readiness, 'ready');
    assert.equal(ready.syncReason, '');
    assert.equal(ready.importedCount, 1);

    // A missing managed alias is stale even while unrelated account models exist.
    f.daemon.setNative({ integration: { ...integration, readback: {
      ...readback, models: 2, aliases: ['account-alias', 'other-account-alias'],
    } } });
    const pending = await client.sync(input);
    assert.equal(pending.readiness, 'pending');
    assert.equal(pending.syncReason, 'native_catalog_stale_models');
    assert.equal(pending.importedCount, 0);

    for (const state of [
      { models: 0, aliases: [] },
      { models: 1, aliases: ['account-alias'] },
    ]) {
      f.daemon.setNative({ integration: { ...integration, readback: { ...readback, ...state } } });
      const drift = await client.sync(input);
      assert.equal(drift.readiness, 'pending');
      assert.equal(drift.syncReason, 'native_catalog_stale_models');
    }

    f.daemon.setNative({ integration: { ...integration, readback: {
      ...readback, accountVerified: false, models: 2, aliases: ['account-alias', 'visible-alias'],
    } } });
    const blocked = await client.sync(input);
    assert.equal(blocked.readiness, 'blocked');
    assert.equal(blocked.syncReason, 'native_readback_unverified');

    f.daemon.setNative({ integration: { ...integration, readback: {
      ...readback, models: 2, aliases: ['account-alias', 'visible-alias'],
    } } });
    const final = await client.sync(input);
    assert.equal(final.readiness, 'ready');
    assert.equal(final.syncReason, '');
    assert.equal(final.importedCount, 1);
  } finally {
    await f.cleanup();
  }
});

test('managed release waits for cleanup before restoring an enabled external baseline', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    await f.companion().enableManagedWorkspace(input);
    f.daemon.setNative({
      autoSync: { state: 'scheduled', pending: true },
      integration: { state: 'pending', imported: true, applied: false, adopted: false },
    });

    const pending = await f.companion().release();
    assert.equal(pending.state, COMPANION_STATE.RELEASE_PENDING);
    assert.equal(pending.released, false);
    assert.equal(pending.takeover, 'disabled');
    assert.equal(f.daemon.autoTakeover, false);
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [false, true, false],
    );
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);
    const persisted = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(persisted.pending.managed, true);
    assert.equal(persisted.pending.takeoverBaseline, true);

    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    const restarted = f.companion();
    const released = await restarted.release();
    assert.equal(released.state, COMPANION_STATE.RELEASED);
    assert.equal(released.released, true);
    assert.equal(f.daemon.autoTakeover, true);
    assert.deepEqual(
      f.daemon.autoTakeoverPayloads.map(row => row.enabled),
      [false, true, false, true],
    );
    await assert.rejects(
      fs.access(path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE)),
      /ENOENT/,
    );
  } finally {
    await f.cleanup();
  }
});

test('sync creates owned rows, preserves foreign rows, stores no secret, and persists revision ownership', async () => {
  const f = await fixture();
  try {
    const client = f.companion();
    await client.assertCanOwn();
    const firstModel = model('openai/gpt-5');
    const first = await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [firstModel],
    });
    assert.equal(first.state, COMPANION_STATE.READY);
    assert.equal(first.changed, true);
    assert.equal(first.ownership.modelCount, 1);
    assert.equal(f.daemon.config.connections.length, 1);
    assert.equal(f.daemon.config.connections[0].id, NATIVE_MENU_CONNECTION_ID);
    assert.equal(f.daemon.config.connections[0].apiKey, undefined);

    const post = f.daemon.requests.filter(entry => entry.method === 'POST').at(-1);
    assert.equal(post.origin, f.daemon.url);

    await f.daemon.mutate(config => {
      config.connections.unshift(foreignConnection());
      config.models.unshift(foreignModel());
    });
    await f.daemon.relocate({ rotateKey: true });
    const second = await client.sync({
      baseURL: 'http://127.0.0.1:4567/v1',
      apiKey: UPDATED_API_SECRET,
      models: [firstModel, model('openai/gpt-5-mini')],
    });
    assert.equal(second.state, COMPANION_STATE.READY);
    assert.equal(second.endpoint.url, f.daemon.url);
    assert.equal(second.workspace.foreignConnections, 1);
    assert.equal(second.workspace.foreignModels, 1);
    assert.deepEqual(f.daemon.config.connections[0], foreignConnection());
    assert.deepEqual(f.daemon.config.models[0], foreignModel());
    const ownedConnection = f.daemon.config.connections.find(row =>
      row.id === NATIVE_MENU_CONNECTION_ID);
    assert.equal(ownedConnection.baseURL, 'http://127.0.0.1:4567/v1');
    const latestPost = f.daemon.requests.filter(entry => entry.method === 'POST').at(-1);
    assert.equal(latestPost.authorization, `Bearer ${f.daemon.key}`);

    const ownershipText = await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    );
    assert.equal(ownershipText.includes(API_SECRET), false);
    assert.equal(ownershipText.includes(UPDATED_API_SECRET), false);
    const restored = await client.readStatus();
    assert.equal(restored.state, COMPANION_STATE.READY);
    assert.equal(restored.canOwn, true);
    assert.equal(restored.revision, f.daemon.revision);
  } finally {
    await f.cleanup();
  }
});

test('a Magpie port change rewrites the connection even when the apiKey is unchanged', async () => {
  const f = await fixture();
  const payloads = [];
  try {
    const original = f.daemon.beforeWorkspace;
    f.daemon.beforeWorkspace = async input => {
      payloads.push(clone(input.body));
      return original ? original(input) : undefined;
    };
    const client = f.companion();
    const inputModel = model('openai/gpt-5');
    await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [inputModel],
    });
    const firstPort = f.daemon.port;
    await f.daemon.relocate();
    assert.notEqual(f.daemon.port, firstPort);
    await client.sync({
      baseURL: 'http://127.0.0.1:9999/v1',
      apiKey: API_SECRET,
      models: [inputModel],
    });
    assert.equal(payloads.length, 2);
    assert.equal(
      payloads[0].connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID).apiKey,
      API_SECRET,
    );
    assert.equal(
      payloads[1].connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID).apiKey,
      API_SECRET,
    );
    assert.equal(
      payloads[1].connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID).baseURL,
      'http://127.0.0.1:9999/v1',
    );
  } finally {
    await f.cleanup();
  }
});

test('a lost ownership file safely refreshes the credential once before adopting exact rows', async () => {
  const f = await fixture();
  try {
    const inputModel = model('openai/gpt-5');
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [inputModel],
    };
    await f.companion().sync(input);
    await f.daemon.mutate(config => {
      config.connections.unshift(foreignConnection());
      config.models.unshift(foreignModel());
    });
    await fs.unlink(path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE));
    const beforePosts = f.daemon.workspacePosts;
    const client = f.companion();
    const preflight = await client.readStatus();
    assert.equal(preflight.state, COMPANION_STATE.MIGRATION_REQUIRED);
    assert.equal(preflight.canOwn, true);
    assert.equal((await client.assertCanOwn()).state, COMPANION_STATE.MIGRATION_REQUIRED);
    const migrated = await client.sync(input);
    assert.equal(migrated.state, COMPANION_STATE.READY);
    assert.equal(migrated.adopted, true);
    assert.equal(migrated.changed, true);
    assert.equal(migrated.credentialRefreshed, true);
    assert.equal(f.daemon.workspacePosts, beforePosts + 1);
    assert.equal(
      (await client.readStatus()).ownership.state,
      'present',
    );
  } finally {
    await f.cleanup();
  }
});

test('lost ownership migration atomically refreshes the managed endpoint and preserves foreign rows', async () => {
  const f = await fixture();
  try {
    const inputModels = [
      model('openai/gpt-5'),
      model('openai/gpt-5-mini'),
    ];
    const originalInput = {
      baseURL: 'http://127.0.0.1:32109/v1',
      apiKey: API_SECRET,
      models: inputModels,
      managed: true,
    };
    await f.companion().enableManagedWorkspace(originalInput);
    await f.daemon.mutate(config => {
      config.connections.unshift(foreignConnection());
      config.models.unshift(foreignModel());
      const managedConnection = config.connections.find(row =>
        row.id === NATIVE_MENU_CONNECTION_ID);
      managedConnection.baseURL = 'http://127.0.0.1:32110/v1';
      managedConnection.apiKeyEnv = 'KIMI_WORK_MAGPIE_LEGACY_ENDPOINT_KEY';
    });
    await fs.unlink(path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE));
    const foreignConnections = clone(
      f.daemon.config.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
    );
    const foreignModels = clone(
      f.daemon.config.models.filter(row => row.connectionId !== NATIVE_MENU_CONNECTION_ID),
    );
    const managedModels = clone(
      f.daemon.config.models.filter(row => row.connectionId === NATIVE_MENU_CONNECTION_ID),
    );
    const beforePosts = f.daemon.workspacePosts;
    const restarted = f.companion();

    const migrated = await restarted.sync({
      ...originalInput,
      baseURL: 'http://127.0.0.1:32111/v1',
      apiKey: UPDATED_API_SECRET,
    });

    assert.equal(migrated.state, COMPANION_STATE.READY);
    assert.equal(migrated.adopted, true);
    assert.equal(migrated.changed, true);
    assert.equal(f.daemon.workspacePosts, beforePosts + 1);
    assert.equal(f.daemon.autoTakeover, true);
    const managedConnection = f.daemon.config.connections.find(row =>
      row.id === NATIVE_MENU_CONNECTION_ID);
    assert.equal(managedConnection.id, NATIVE_MENU_CONNECTION_ID);
    assert.equal(managedConnection.name, 'Magpie');
    assert.equal(managedConnection.providerPresetId, NATIVE_MENU_PROVIDER_PRESET_ID);
    assert.deepEqual(managedConnection.protocols, ['responses']);
    assert.equal(managedConnection.baseURL, 'http://127.0.0.1:32111/v1');
    assert.equal(managedConnection.apiKeyEnv, 'KIMI_WORK_MAGPIE_NATIVE_MENU_KEY');
    assert.deepEqual(
      f.daemon.config.models.filter(row =>
        row.connectionId === NATIVE_MENU_CONNECTION_ID),
      managedModels,
    );
    assert.deepEqual(
      f.daemon.config.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
      foreignConnections,
    );
    assert.deepEqual(
      f.daemon.config.models.filter(row => row.connectionId !== NATIVE_MENU_CONNECTION_ID),
      foreignModels,
    );
    assert.equal((await restarted.readStatus()).ownership.state, 'present');
  } finally {
    await f.cleanup();
  }
});

test('lost ownership migration fails closed when managed connection identity changed', async () => {
  const f = await fixture();
  try {
    const inputModels = [
      model('openai/gpt-5'),
      model('openai/gpt-5-mini'),
    ];
    await f.companion().enableManagedWorkspace({
      baseURL: 'http://127.0.0.1:32209/v1',
      apiKey: API_SECRET,
      models: inputModels,
      managed: true,
    });
    await f.daemon.mutate(config => {
      config.connections.unshift(foreignConnection());
      config.models.unshift(foreignModel());
      const managedConnection = config.connections.find(row =>
        row.id === NATIVE_MENU_CONNECTION_ID);
      managedConnection.name = 'Externally edited';
      managedConnection.baseURL = 'http://127.0.0.1:32210/v1';
    });
    const ownershipFile = path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE);
    await fs.unlink(ownershipFile);
    const beforeConfig = clone(f.daemon.config);
    const beforePosts = f.daemon.workspacePosts;
    const beforeAutoTakeoverPosts = f.daemon.autoTakeoverPosts;

    await assert.rejects(
      f.companion().sync({
        baseURL: 'http://127.0.0.1:32211/v1',
        apiKey: UPDATED_API_SECRET,
        models: inputModels,
        managed: true,
      }),
      errorCode('native_menu_ownership_conflict'),
    );

    assert.equal(f.daemon.workspacePosts, beforePosts);
    assert.equal(f.daemon.autoTakeoverPosts, beforeAutoTakeoverPosts);
    assert.deepEqual(f.daemon.config, beforeConfig);
    await assert.rejects(fs.stat(ownershipFile), { code: 'ENOENT' });
  } finally {
    await f.cleanup();
  }
});

test('lost ownership migration fails closed when the managed model set differs', async () => {
  const f = await fixture();
  try {
    const inputModel = model('openai/gpt-5');
    await f.companion().enableManagedWorkspace({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [inputModel],
      managed: true,
    });
    await f.daemon.mutate(config => {
      config.connections.unshift(foreignConnection());
      config.models.unshift(foreignModel());
    });
    const ownershipFile = path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE);
    await fs.unlink(ownershipFile);
    const beforeConfig = clone(f.daemon.config);
    const beforePosts = f.daemon.workspacePosts;
    const beforeAutoTakeoverPosts = f.daemon.autoTakeoverPosts;

    await assert.rejects(
      f.companion().sync({
        baseURL: 'http://127.0.0.1:4567/v1',
        apiKey: UPDATED_API_SECRET,
        models: [model('openai/gpt-5-mini')],
        managed: true,
      }),
      errorCode('native_menu_unknown_owned_model'),
    );

    assert.equal(f.daemon.workspacePosts, beforePosts);
    assert.equal(f.daemon.autoTakeoverPosts, beforeAutoTakeoverPosts);
    assert.deepEqual(f.daemon.config, beforeConfig);
    await assert.rejects(fs.stat(ownershipFile), { code: 'ENOENT' });
  } finally {
    await f.cleanup();
  }
});

test('reserved-id collisions stay conflicts while catalog metadata edits are tolerated', async () => {
  const collision = await fixture({
    config: {
      connections: [{
        ...foreignConnection(NATIVE_MENU_CONNECTION_ID),
        providerPresetId: 'someone-else',
      }],
      models: [],
    },
  });
  const owned = await fixture();
  try {
    const collisionClient = collision.companion();
    assert.equal(
      (await collisionClient.readStatus()).state,
      COMPANION_STATE.OWNERSHIP_CONFLICT,
    );
    await assert.rejects(
      collisionClient.sync({
        baseURL: 'http://127.0.0.1:3456/v1',
        apiKey: API_SECRET,
        models: [model('openai/gpt-5')],
      }),
      errorCode('native_menu_ownership_conflict'),
    );
    assert.equal(collision.daemon.workspacePosts, 0);

    const ownedClient = owned.companion();
    await ownedClient.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    await owned.daemon.mutate(config => {
      const row = config.models.find(entry => entry.connectionId === NATIVE_MENU_CONNECTION_ID);
      // The daemon owns capability/display metadata over time; the id still
      // names the same upstream model, so ownership remains verified.
      row.name = 'Refreshed by the catalog';
      row.maxOutputTokens = 999999;
    });
    const beforePosts = owned.daemon.workspacePosts;
    assert.equal(
      (await ownedClient.readStatus()).state,
      COMPANION_STATE.READY,
    );
    const reconciled = await ownedClient.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    assert.equal(reconciled.state, COMPANION_STATE.READY);
    assert.equal(owned.daemon.workspacePosts, beforePosts);
  } finally {
    await collision.cleanup();
    await owned.cleanup();
  }
});

test('release removes only verified owned rows and keeps foreign configuration', async () => {
  const f = await fixture();
  try {
    const client = f.companion();
    await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5'), model('openai/gpt-5-mini')],
    });
    await f.daemon.mutate(config => {
      config.connections.push(foreignConnection());
      config.models.push(foreignModel());
    });
    const foreignConnectionBefore = clone(f.daemon.config.connections.find(row =>
      row.id === 'foreign'));
    const foreignModelBefore = clone(f.daemon.config.models.find(row =>
      row.id === 'foreign/model'));
    const result = await client.release();
    assert.equal(result.released, true);
    assert.equal(result.changed, true);
    assert.deepEqual(f.daemon.config.connections, [foreignConnectionBefore]);
    assert.deepEqual(f.daemon.config.models, [foreignModelBefore]);
    await assert.rejects(
      fs.access(path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE)),
      /ENOENT/,
    );
    assert.equal((await client.readStatus()).state, COMPANION_STATE.UNOWNED);
  } finally {
    await f.cleanup();
  }
});

test('a stale revision retries with the latest foreign configuration instead of overwriting it', async () => {
  const f = await fixture();
  try {
    const client = f.companion();
    let injected = false;
    f.daemon.beforeWorkspace = async ({ fixture: current }) => {
      if (injected) return undefined;
      injected = true;
      await current.mutate(config => {
        config.connections.push(foreignConnection('race'));
        config.models.push(foreignModel('race', 'race/model'));
      });
      return 'conflict';
    };
    const result = await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    assert.equal(result.state, COMPANION_STATE.READY);
    assert.equal(injected, true);
    assert.equal(f.daemon.workspacePosts, 2);
    assert.ok(f.daemon.config.connections.some(row => row.id === 'race'));
    assert.ok(f.daemon.config.models.some(row => row.id === 'race/model'));
  } finally {
    await f.cleanup();
  }
});

test('endpoint trust, authentication, compatibility, and auto takeover are checked without starting services', async () => {
  const auto = await fixture({ autoTakeover: true });
  const auth = await fixture();
  const old = await fixture({ version: '1.1.16' });
  const fetched = [];
  try {
    const autoClient = auto.companion();
    const autoStatus = await autoClient.readStatus();
    assert.equal(autoStatus.state, COMPANION_STATE.UNOWNED);
    assert.equal(autoStatus.canOwn, true);
    assert.equal(autoStatus.autoTakeover, true);
    assert.equal(autoStatus.action, COMPANION_ACTION.ENABLE_MANAGED_TAKEOVER);
    assert.deepEqual(autoStatus.blockedBy, []);
    await autoClient.assertCanOwn();
    await assert.rejects(
      autoClient.sync({
        baseURL: 'http://127.0.0.1:3456/v1',
        apiKey: API_SECRET,
        models: [model('openai/gpt-5')],
      }),
      errorCode('native_menu_auto_takeover_enabled'),
    );
    assert.equal(auto.daemon.workspacePosts, 0);
    assert.equal(auto.daemon.requests.some(entry =>
      entry.path === '/api/auto-takeover' || entry.path === '/api/service'), false);

    auth.daemon.key = 'c'.repeat(64);
    const authStatus = await auth.companion().readStatus();
    assert.equal(authStatus.state, COMPANION_STATE.AUTH_FAILED);

    const oldStatus = await old.companion().readStatus();
    assert.equal(oldStatus.state, COMPANION_STATE.INCOMPATIBLE);

    const untrustedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-native-menu-untrusted-'));
    await fs.writeFile(path.join(untrustedDir, 'desktop-endpoint.json'), JSON.stringify({
      url: 'https://example.test',
      key: 'd'.repeat(64),
      pid: 1,
      version: '1.1.17',
      buildId: 'synthetic',
    }));
    const untrusted = createNativeMenuCompanion({
      stateDir: untrustedDir,
      fetch: (...args) => {
        fetched.push(args);
        throw new Error('must not fetch an untrusted endpoint');
      },
    });
    const untrustedStatus = await untrusted.readStatus();
    assert.equal(untrustedStatus.state, COMPANION_STATE.UNAVAILABLE);
    assert.equal(untrustedStatus.guards.endpointTrusted, false);
    assert.equal(fetched.length, 0);
    await fs.rm(untrustedDir, { recursive: true, force: true });
  } finally {
    await auto.cleanup();
    await auth.cleanup();
    await old.cleanup();
  }
});

test('sync accepts only the literal loopback /v1 base URL and refuses before any request', async () => {
  const f = await fixture();
  try {
    const client = f.companion();
    const inputModel = model('openai/gpt-5');
    const invalidURLs = [
      'https://127.0.0.1:3456/v1',
      'http://127.0.0.1:3456/v2',
      'http://127.0.0.1:3456/other/v1',
      'http://localhost:3456/v1',
      'http://127.0.0.1/v1',
      'http://127.0.0.1:70000/v1',
    ];
    for (const baseURL of invalidURLs) {
      await assert.rejects(
        client.sync({ baseURL, apiKey: API_SECRET, models: [inputModel] }),
        errorCode('native_menu_invalid_base_url'),
      );
    }
    assert.equal(f.daemon.requests.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('unchanged workspace and auth use no-op sync while a new companion refreshes the key once', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: {
      state: 'ready',
      imported: true,
      applied: true,
      adopted: true,
    },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const client = f.companion();
    const first = await client.sync(input);
    assert.equal(first.posted, true);
    assert.equal(first.readiness, 'ready');
    assert.equal(first.sync, 'synced');
    assert.equal(first.takeover, 'disabled');
    assert.equal(first.automatic, false);
    assert.equal(f.daemon.workspacePosts, 1);

    const repeated = await client.sync(input);
    assert.equal(repeated.posted, false);
    assert.equal(repeated.changed, false);
    assert.equal(repeated.readiness, 'ready');
    assert.equal(repeated.sync, 'synced');
    assert.equal(repeated.takeover, 'disabled');
    assert.equal(repeated.automatic, false);
    assert.equal(f.daemon.workspacePosts, 1);

    await f.daemon.relocate({ rotateKey: true });
    const relocated = await client.sync(input);
    assert.equal(relocated.posted, false);
    assert.equal(f.daemon.workspacePosts, 1);
    assert.equal(
      f.daemon.requests.at(-1).authorization,
      `Bearer ${f.daemon.key}`,
    );

    const restarted = f.companion();
    const refreshed = await restarted.sync(input);
    assert.equal(refreshed.posted, true);
    assert.equal(refreshed.changed, true);
    assert.equal(refreshed.credentialRefreshed, true);
    assert.equal(refreshed.automatic, false);
    assert.equal(f.daemon.workspacePosts, 2);

    const afterRestartRepeat = await restarted.sync(input);
    assert.equal(afterRestartRepeat.posted, false);
    assert.equal(f.daemon.workspacePosts, 2);
  } finally {
    await f.cleanup();
  }
});

test('handoff to the same daemon keeps the verified managed directory without writing it', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1', apiKey: API_SECRET,
      models: [model('openai/gpt-5')], managed: true,
    };
    await f.companion().sync(input);
    const requestsBefore = f.daemon.requests.length;
    const reusedEndpoint = { pid: 4100, url: f.daemon.url, buildId: f.daemon.buildId };
    const resumed = await f.companion().sync(input, { reusedEndpoint });
    assert.equal(resumed.changed, false);
    assert.equal(resumed.posted, false);
    assert.equal(resumed.credentialRefreshed, false);
    assert.equal(resumed.takeover, 'managed');
    assert.ok(f.daemon.requests.slice(requestsBefore).every(request => request.method === 'GET'));
    const changed = await f.companion().sync({ ...input, apiKey: UPDATED_API_SECRET }, { reusedEndpoint });
    assert.equal(changed.posted, true);
    assert.equal(changed.credentialRefreshed, true);
  } finally {
    await f.cleanup();
  }
});

test('a new companion instance rotates a changed apiKey once and reports the credential change', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  const payloads = [];
  try {
    const inputModel = model('openai/gpt-5');
    await f.companion().sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [inputModel],
    });
    f.daemon.beforeWorkspace = async ({ body }) => {
      payloads.push(clone(body));
    };

    const restarted = f.companion();
    const rotated = await restarted.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: UPDATED_API_SECRET,
      models: [inputModel],
    });
    assert.equal(rotated.posted, true);
    assert.equal(rotated.changed, true);
    assert.equal(rotated.credentialRefreshed, true);
    assert.equal(rotated.readiness, 'ready');
    assert.equal(rotated.sync, 'synced');
    assert.equal(rotated.takeover, 'disabled');
    assert.equal(rotated.automatic, false);
    assert.equal(payloads.length, 1);
    assert.equal(
      payloads[0].connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID).apiKey,
      UPDATED_API_SECRET,
    );

    const repeated = await restarted.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: UPDATED_API_SECRET,
      models: [inputModel],
    });
    assert.equal(repeated.posted, false);
    assert.equal(repeated.changed, false);
    assert.equal(payloads.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('sync reports native evidence instead of treating workspace save as ready', async () => {
  const f = await fixture({
    autoSync: { state: 'scheduled', pending: true },
  });
  try {
    const client = f.companion();
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const scheduled = await client.sync(input);
    assert.equal(scheduled.state, COMPANION_STATE.READY);
    assert.equal(scheduled.readiness, 'pending');
    assert.equal(scheduled.sync, 'scheduled');
    assert.equal(scheduled.syncPending, true);
    assert.equal(scheduled.action, COMPANION_ACTION.WAIT_FOR_NATIVE_SYNC);
    assert.equal(scheduled.takeover, 'disabled');
    assert.equal(scheduled.automatic, false);

    f.daemon.setNative({
      autoSync: { state: 'syncing', pending: true },
      integration: { state: 'pending', imported: true, applied: false, adopted: false },
    });
    const syncing = await client.readStatus();
    assert.equal(syncing.readiness, 'pending');
    assert.equal(syncing.sync, 'syncing');

    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'ready', imported: true, applied: true, adopted: true },
    });
    const synced = await client.readStatus();
    assert.equal(synced.readiness, 'ready');
    assert.equal(synced.sync, 'synced');
    assert.equal(synced.action, COMPANION_ACTION.KEEP);

    f.daemon.setNative({
      autoSync: { state: 'failed', pending: false, reason: 'synthetic_failure' },
      integration: { state: 'conflict', imported: false, applied: false, adopted: false },
    });
    const failed = await client.readStatus();
    assert.equal(failed.readiness, 'blocked');
    assert.equal(failed.sync, 'failed');
    assert.equal(failed.action, COMPANION_ACTION.REPAIR_NATIVE_SYNC);
  } finally {
    await f.cleanup();
  }
});

test('release waits for verified native cleanup and the same object can reacquire afterward', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const client = f.companion();
    const inputModel = model('openai/gpt-5');
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [inputModel],
    };
    await client.sync(input);
    await f.daemon.mutate(config => {
      config.connections.push(foreignConnection());
      config.models.push(foreignModel());
    });
    f.daemon.setNative({
      autoSync: { state: 'scheduled', pending: true },
      integration: { state: 'pending', imported: true, applied: false, adopted: false },
    });

    const pending = await client.release();
    assert.equal(pending.state, COMPANION_STATE.RELEASE_PENDING);
    assert.equal(pending.released, false);
    assert.equal(pending.readiness, 'pending');
    assert.equal(pending.sync, 'scheduled');
    assert.equal(pending.automatic, false);
    assert.equal(
      f.daemon.config.connections.some(row => row.id === NATIVE_MENU_CONNECTION_ID),
      false,
    );
    await fs.access(path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE));

    const stillPending = await client.release();
    assert.equal(stillPending.released, false);
    assert.equal(stillPending.readiness, 'pending');
    assert.equal(f.daemon.workspacePosts, 2);
    assert.equal((await client.readStatus()).state, COMPANION_STATE.RELEASE_PENDING);

    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    const released = await client.release();
    assert.equal(released.state, COMPANION_STATE.RELEASED);
    assert.equal(released.released, true);
    assert.equal(released.readiness, 'ready');
    assert.equal(released.takeover, 'disabled');
    assert.deepEqual(
      f.daemon.config.connections,
      [foreignConnection()],
    );
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);

    const baselineStatus = await client.readStatus();
    assert.equal(baselineStatus.state, COMPANION_STATE.UNOWNED);
    assert.equal(baselineStatus.canOwn, true);
    await client.assertCanOwn();

    const reacquired = await client.sync(input);
    assert.equal(reacquired.state, COMPANION_STATE.READY);
    assert.equal(reacquired.changed, true);
    assert.equal(f.daemon.config.connections[0].id, 'foreign');
    assert.equal(f.daemon.config.models[0].id, 'foreign/model');
  } finally {
    await f.cleanup();
  }
});

test('release is idempotent for an unowned foreign workspace and never changes it', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
  });
  try {
    const before = clone(f.daemon.config);
    const client = f.companion();
    const released = await client.release();
    assert.equal(released.state, COMPANION_STATE.RELEASED);
    assert.equal(released.released, true);
    assert.equal(released.changed, false);
    assert.equal(released.reason, 'ownership_not_present');
    assert.deepEqual(f.daemon.config, before);
    assert.equal(f.daemon.workspacePosts, 0);
    assert.equal(f.daemon.autoTakeoverPosts, 0);
    assert.equal(f.daemon.autoTakeover, true);
    assert.equal((await client.readStatus()).state, COMPANION_STATE.FOREIGN_WORKSPACE);

    const restarted = f.companion();
    const restartedRelease = await restarted.release();
    assert.equal(restartedRelease.released, true);
    assert.equal(restartedRelease.changed, false);
    assert.deepEqual(f.daemon.config, before);
    assert.equal((await restarted.readStatus()).state, COMPANION_STATE.FOREIGN_WORKSPACE);
  } finally {
    await f.cleanup();
  }
});

test('release does not claim completion while native cleanup is pending even without an ownership file', async () => {
  const f = await fixture({
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'scheduled', pending: true },
  });
  try {
    const client = f.companion();
    const pending = await client.release();
    assert.equal(pending.state, COMPANION_STATE.RELEASE_PENDING);
    assert.equal(pending.released, false);
    assert.equal(pending.readiness, 'pending');
    assert.equal(pending.action, COMPANION_ACTION.WAIT_FOR_NATIVE_CLEANUP);
    assert.equal(f.daemon.workspacePosts, 0);

    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    const released = await client.release();
    assert.equal(released.released, true);
    assert.equal(released.changed, false);
    assert.equal(f.daemon.workspacePosts, 0);
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
  } finally {
    await f.cleanup();
  }
});

test('release remains blocked when native models are active or cleanup requires restart', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const client = f.companion();
    await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    f.daemon.setNative({
      autoSync: { state: 'requires_restart', pending: false, reason: 'restart_required' },
      integration: { state: 'ready', imported: true, applied: true, adopted: false },
    });
    const pending = await client.release();
    assert.equal(pending.state, COMPANION_STATE.RELEASE_PENDING);
    assert.equal(pending.released, false);
    assert.equal(pending.readiness, 'blocked');
    assert.equal(pending.action, COMPANION_ACTION.REPAIR_NATIVE_CLEANUP);
    assert.equal(pending.nativeEvidence.applied, true);
  } finally {
    await f.cleanup();
  }
});

test('an interrupted workspace write is reconciled from persisted pending ownership', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const client = f.companion();
    const firstModel = model('openai/gpt-5');
    const secondModel = model('openai/gpt-5-mini');
    await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [firstModel],
    });
    f.daemon.dropWorkspaceResponses = 1;
    await assert.rejects(
      client.sync({
        baseURL: 'http://127.0.0.1:4567/v1',
        apiKey: UPDATED_API_SECRET,
        models: [firstModel, secondModel],
      }),
      errorCode('native_menu_daemon_unavailable'),
    );
    assert.equal(f.daemon.config.models.some(row => row.id !== undefined
      && row.upstreamModelId === 'openai/gpt-5-mini'), true);
    const pendingOwnership = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(pendingOwnership.schemaVersion, 2);
    assert.equal(pendingOwnership.pending.operation, 'sync');

    const recovered = await client.sync({
      baseURL: 'http://127.0.0.1:4567/v1',
      apiKey: UPDATED_API_SECRET,
      models: [firstModel, secondModel],
    });
    assert.equal(recovered.state, COMPANION_STATE.READY);
    assert.equal(recovered.changed, true);
    assert.equal(recovered.credentialRefreshed, true);
    assert.equal(f.daemon.config.models.filter(row =>
      row.connectionId === NATIVE_MENU_CONNECTION_ID).length, 2);
    const settledOwnership = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(settledOwnership.pending, null);
    assert.equal(settledOwnership.manifest.models.length, 2);
  } finally {
    await f.cleanup();
  }
});

test('a catalog refresh settles an interrupted write instead of wedging ownership', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const client = f.companion();
    const firstModel = model('openai/gpt-5');
    const secondModel = model('openai/gpt-5-mini');
    await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [firstModel],
    });
    f.daemon.dropWorkspaceResponses = 1;
    await assert.rejects(
      client.sync({
        baseURL: 'http://127.0.0.1:4567/v1',
        apiKey: UPDATED_API_SECRET,
        models: [firstModel, secondModel],
      }),
      errorCode('native_menu_daemon_unavailable'),
    );
    // The daemon refreshed capability metadata from the live catalog after
    // applying the rows. The ids and upstream models are unchanged.
    await f.daemon.mutate(config => {
      for (const row of config.models) {
        if (row.connectionId === NATIVE_MENU_CONNECTION_ID) row.maxOutputTokens = 999999;
      }
    });

    const recovered = await client.sync({
      baseURL: 'http://127.0.0.1:4567/v1',
      apiKey: UPDATED_API_SECRET,
      models: [firstModel, secondModel],
    });
    assert.equal(recovered.state, COMPANION_STATE.READY);
    assert.equal(recovered.changed, true);
    const settledOwnership = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(settledOwnership.pending, null);
    assert.equal(settledOwnership.manifest.models.length, 2);
  } finally {
    await f.cleanup();
  }
});

test('a persisted reacquire retries after restart even when foreign rows existed at release', async () => {
  const f = await fixture();
  const rawFetch = globalThis.fetch;
  let failWorkspacePosts = false;
  try {
    const flaky = f.companion({
      fetch: async (...args) => {
        const method = String(args[1]?.method || 'GET').toUpperCase();
        if (failWorkspacePosts && method === 'POST') {
          throw new Error('synthetic pre-send failure');
        }
        return rawFetch(...args);
      },
    });
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    await flaky.sync(input);
    await f.daemon.mutate(config => {
      config.connections.push(foreignConnection());
      config.models.push(foreignModel());
    });
    const released = await flaky.release();
    assert.equal(released.released, true);

    failWorkspacePosts = true;
    await assert.rejects(
      flaky.sync(input),
      errorCode('native_menu_daemon_unavailable'),
    );
    const pending = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(pending.pending.operation, 'sync');
    assert.equal(pending.pending.before, null);

    failWorkspacePosts = false;
    const restarted = f.companion();
    const recovered = await restarted.sync(input);
    assert.equal(recovered.state, COMPANION_STATE.READY);
    assert.deepEqual(f.daemon.config.connections[0], foreignConnection());
    assert.deepEqual(f.daemon.config.models[0], foreignModel());
    assert.equal(f.daemon.config.connections[1].id, NATIVE_MENU_CONNECTION_ID);
  } finally {
    failWorkspacePosts = false;
    await f.cleanup();
  }
});

test('an interrupted release reconciles without deleting foreign rows', async () => {
  const f = await fixture({
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const client = f.companion();
    await client.sync({
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    });
    await f.daemon.mutate(config => {
      config.connections.push(foreignConnection());
      config.models.push(foreignModel());
    });
    f.daemon.dropWorkspaceResponses = 1;
    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    await assert.rejects(
      client.release(),
      errorCode('native_menu_daemon_unavailable'),
    );
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);
    const pending = JSON.parse(await fs.readFile(
      path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE),
      'utf8',
    ));
    assert.equal(pending.pending.operation, 'release');

    const recovered = await client.release();
    assert.equal(recovered.state, COMPANION_STATE.RELEASED);
    assert.equal(recovered.released, true);
    assert.deepEqual(f.daemon.config.connections, [foreignConnection()]);
    assert.deepEqual(f.daemon.config.models, [foreignModel()]);
  } finally {
    await f.cleanup();
  }
});

test('resume cancels an interrupted release before re-establishing managed sync', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  const rawFetch = globalThis.fetch;
  let interruptReleaseWorkspace = false;
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const client = f.companion({
      fetch: async (...args) => {
        const method = String(args[1]?.method || 'GET').toUpperCase();
        const pathname = new URL(String(args[0])).pathname;
        if (interruptReleaseWorkspace
            && method === 'POST'
            && pathname === '/api/workspace') {
          throw new Error('synthetic interrupted release workspace write');
        }
        return rawFetch(...args);
      },
    });
    await client.enableManagedWorkspace(input);
    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    interruptReleaseWorkspace = true;
    await assert.rejects(
      client.release(),
      errorCode('native_menu_daemon_unavailable'),
    );
    interruptReleaseWorkspace = false;

    const ownershipFile = path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE);
    const interrupted = JSON.parse(await fs.readFile(ownershipFile, 'utf8'));
    assert.equal(interrupted.pending.operation, 'release');
    assert.equal(interrupted.pending.managed, true);
    assert.ok(interrupted.manifest);
    assert.equal(
      f.daemon.config.connections.some(row => row.id === NATIVE_MENU_CONNECTION_ID),
      true,
    );
    assert.equal(
      f.daemon.config.models.some(row =>
        row.connectionId === NATIVE_MENU_CONNECTION_ID),
      true,
    );

    const resumed = await f.companion().resumeManagedWorkspace(input);
    assert.equal(resumed.state, COMPANION_STATE.READY);
    assert.equal(resumed.takeover, 'managed');
    assert.equal(resumed.automatic, true);
    assert.equal(f.daemon.autoTakeover, true);
    const settled = JSON.parse(await fs.readFile(ownershipFile, 'utf8'));
    assert.equal(settled.pending, null);
    assert.ok(settled.manifest);
    assert.equal(
      settled.manifest.connectionFingerprint,
      interrupted.manifest.connectionFingerprint,
    );
    assert.deepEqual(settled.manifest.models, interrupted.manifest.models);
    assert.deepEqual(settled.takeover, { managed: true, baselineEnabled: true });
    assert.deepEqual(
      f.daemon.config.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
      [foreignConnection()],
    );
    assert.deepEqual(
      f.daemon.config.models.filter(row =>
        row.connectionId !== NATIVE_MENU_CONNECTION_ID),
      [foreignModel()],
    );
  } finally {
    interruptReleaseWorkspace = false;
    await f.cleanup();
  }
});

test('resume rejects a pending release after foreign configuration changes without writing workspace', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  const rawFetch = globalThis.fetch;
  let interruptReleaseWorkspace = false;
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    const client = f.companion({
      fetch: async (...args) => {
        const method = String(args[1]?.method || 'GET').toUpperCase();
        const pathname = new URL(String(args[0])).pathname;
        if (interruptReleaseWorkspace
            && method === 'POST'
            && pathname === '/api/workspace') {
          throw new Error('synthetic interrupted release workspace write');
        }
        return rawFetch(...args);
      },
    });
    await client.enableManagedWorkspace(input);
    f.daemon.setNative({
      autoSync: { state: 'synced', pending: false },
      integration: { state: 'disabled', imported: false, applied: false, adopted: false },
    });
    interruptReleaseWorkspace = true;
    await assert.rejects(
      client.release(),
      errorCode('native_menu_daemon_unavailable'),
    );
    interruptReleaseWorkspace = false;

    const ownershipFile = path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE);
    const interruptedOwnership = await fs.readFile(ownershipFile, 'utf8');
    assert.equal(
      JSON.parse(interruptedOwnership).pending.operation,
      'release',
    );
    await f.daemon.mutate(config => {
      config.connections.find(row => row.id === 'foreign').name = 'Externally changed';
    });
    const changedConfig = clone(f.daemon.config);
    const workspacePosts = f.daemon.workspacePosts;
    const autoTakeoverPosts = f.daemon.autoTakeoverPosts;

    await assert.rejects(
      f.companion().resumeManagedWorkspace(input),
      errorCode('native_menu_foreign_config_changed'),
    );
    assert.equal(f.daemon.workspacePosts, workspacePosts);
    assert.equal(f.daemon.autoTakeoverPosts, autoTakeoverPosts);
    assert.deepEqual(f.daemon.config, changedConfig);
    assert.equal(await fs.readFile(ownershipFile, 'utf8'), interruptedOwnership);
  } finally {
    interruptReleaseWorkspace = false;
    await f.cleanup();
  }
});

test('resume safely re-adopts exact owned rows from a takeover-only legacy state', async () => {
  const f = await fixture({
    autoTakeover: true,
    config: {
      connections: [foreignConnection()],
      models: [foreignModel()],
    },
    autoSync: { state: 'synced', pending: false },
    integration: { state: 'ready', imported: true, applied: true, adopted: true },
  });
  try {
    const input = {
      baseURL: 'http://127.0.0.1:3456/v1',
      apiKey: API_SECRET,
      models: [model('openai/gpt-5')],
    };
    await f.companion().enableManagedWorkspace(input);
    const ownershipFile = path.join(f.directory, NATIVE_MENU_OWNERSHIP_FILE);
    const current = JSON.parse(await fs.readFile(ownershipFile, 'utf8'));
    const takeover = clone(current.takeover);
    await fs.writeFile(ownershipFile, `${JSON.stringify({
      schemaVersion: 2,
      connectionId: NATIVE_MENU_CONNECTION_ID,
      manifest: null,
      pending: null,
      takeover,
    }, null, 2)}\n`);
    f.daemon.autoTakeover = false;
    const foreignConnections = clone(
      f.daemon.config.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
    );
    const foreignModels = clone(
      f.daemon.config.models.filter(row =>
        row.connectionId !== NATIVE_MENU_CONNECTION_ID),
    );

    const resumed = await f.companion().resumeManagedWorkspace(input);
    assert.equal(resumed.state, COMPANION_STATE.READY);
    assert.equal(resumed.adopted, true);
    assert.equal(resumed.takeover, 'managed');
    assert.equal(f.daemon.autoTakeover, true);
    const repaired = JSON.parse(await fs.readFile(ownershipFile, 'utf8'));
    assert.ok(repaired.manifest);
    assert.equal(repaired.pending, null);
    assert.deepEqual(repaired.takeover, takeover);
    assert.deepEqual(
      f.daemon.config.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
      foreignConnections,
    );
    assert.deepEqual(
      f.daemon.config.models.filter(row =>
        row.connectionId !== NATIVE_MENU_CONNECTION_ID),
      foreignModels,
    );
    assert.equal(
      f.daemon.config.models.filter(row =>
        row.connectionId === NATIVE_MENU_CONNECTION_ID).length,
      1,
    );
  } finally {
    await f.cleanup();
  }
});
