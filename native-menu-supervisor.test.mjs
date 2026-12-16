import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNativeMenuSupervisor,
  KWP_SERVICE_LABEL,
  MAGPIE_MANAGED_STARTUP_VALUE,
  NATIVE_MENU_HANDOFF_DIR,
  NATIVE_MENU_SUPERVISOR_LOCK_FILE,
  NATIVE_MENU_SUPERVISOR_STATE_FILE,
} from './native-menu-supervisor.mjs';

const endpointKey = 'a'.repeat(64);
const buildId = '1.2.3-abc123';
const quote = value => `"${String(value).replaceAll('"', '\\"')}"`;

function jsonResponse(statusCode, value) {
  return {
    status: statusCode,
    headers: { get: () => 'application/json; charset=utf-8' },
    async text() { return JSON.stringify(value); },
  };
}

const routeAliases = ['byok-kth-kimi/alias-one', 'byok-kth-kimi/alias-two'];
const routeAccountDigest = `sha256:${'a'.repeat(64)}`;
const routeProfileDigest = `sha256:${'b'.repeat(64)}`;
function routeRepairState({
  operation = null,
  repaired = false,
  aliasList = routeAliases,
  connectionURL,
  integrationApplied = repaired,
  integrationState = repaired ? 'repaired' : 'needs-import',
  profileDigest = routeProfileDigest,
} = {}) {
  const gatewayURL = 'http://127.0.0.1:45679/v1';
  const readbackURL = repaired ? gatewayURL : 'http://127.0.0.1:45678/v1';
  return {
    operation,
    gateway: {
      state: 'running',
      activeRequests: 0,
      ...(repaired ? { modelCount: aliasList.length } : {}),
      url: gatewayURL,
    },
    connections: {
      active: [{
        id: 'magpie-native-menu',
        baseURL: connectionURL ?? (repaired ? gatewayURL : 'http://127.0.0.1:3457/v1'),
      }],
    },
    integration: {
      applied: integrationApplied,
      state: integrationState,
      aliases: Object.fromEntries(aliasList.map((alias, index) => [`model-${index}`, alias])),
      nativeImport: { reason: 'base_url_changed' },
      autoSync: { reason: 'base_url_changed' },
      readback: {
        active: repaired,
        accountDigest: routeAccountDigest,
        accountVerified: true,
        aliases: aliasList,
        configPresent: true,
        credentialRef: 'present',
        models: aliasList.length,
        profileDigest,
        profilePresent: true,
        storePresent: true,
        url: readbackURL,
      },
    },
  };
}

async function fixture({
  definition = true,
  endpoint = true,
  registered = true,
  enabled = true,
  runValue = true,
  processPath = 'verified',
  installationVerified = true,
  asyncOperation = false,
  onSpawn,
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-menu-supervisor-'));
  const stateDir = path.join(root, 'magpie-state');
  const kwpStateDir = path.join(root, 'Roaming', 'kimi-work-plus');
  const installRoot = path.join(root, 'Programs', 'Kimi Work+');
  const binary = path.join(installRoot, 'gateway-daemon.exe');
  const logPath = path.join(kwpStateDir, 'login-daemon.log');
  const endpointFile = path.join(kwpStateDir, 'desktop-endpoint.json');
  await fs.mkdir(kwpStateDir, { recursive: true });
  await fs.mkdir(installRoot, { recursive: true });
  const runCommand = [
    quote(binary), '--start-background', '--state-dir', quote(kwpStateDir), '--log-path', quote(logPath),
  ].join(' ');
  const portableRunCommand = [
    quote(binary), '--start-background', '--state-dir', quote(kwpStateDir), '--port', '0',
  ].join(' ');
  const definitionFile = path.join(kwpStateDir, 'service-definition.json');
  if (definition) {
    await fs.writeFile(definitionFile, JSON.stringify({
      label: KWP_SERVICE_LABEL,
      buildId,
      binary,
      stateDir: kwpStateDir,
      logPath,
      commandLine: runCommand,
      loginStart: runValue,
      keepAlive: false,
    }));
  }
  const endpointValue = {
    url: 'http://127.0.0.1:45678',
    key: endpointKey,
    pid: 4242,
    version: '1.2.3',
    buildId,
  };
  if (endpoint) await fs.writeFile(endpointFile, JSON.stringify(endpointValue));
  const calls = [];
  const runValues = new Map();
  if (runValue) runValues.set(KWP_SERVICE_LABEL, runCommand);
  let service = {
    kind: 'registry',
    label: KWP_SERVICE_LABEL,
    definitionPath: path.join(kwpStateDir, 'service-definition.json'),
    registered,
    enabled,
    running: true,
    pid: endpointValue.pid,
    registeredBuildId: buildId,
    currentBuildId: buildId,
  };
  let pendingOperation = null;
  const runner = {
    async inspectInstallation() { return { verified: installationVerified }; },
    async processPath(pid) {
      calls.push(['process', pid]);
      return processPath === 'verified' ? binary : path.join(root, 'Programs', 'Other', 'gateway-daemon.exe');
    },
    async spawnBackground(command) {
      calls.push(['spawn', command]);
      if (onSpawn) await onSpawn({ command, endpointFile, endpointValue });
      return { pid: 9000, code: 0, signal: null };
    },
    async queryStartup(name) {
      calls.push(['query-startup', name]);
      return runValues.get(name) ?? null;
    },
    async listStartup() {
      calls.push(['list-startup']);
      return [...runValues].map(([name, command]) => ({ name, type: 'REG_SZ', command }));
    },
    async setStartup(name, command) {
      calls.push(['set-startup', name, command]);
      if (runValues.has(name)) {
        throw Object.assign(new Error('startup value already exists'), {
          code: 'native_menu_supervisor_startup_conflict',
        });
      }
      runValues.set(name, command);
    },
    async deleteStartup(name) {
      calls.push(['delete-startup', name]);
      runValues.delete(name);
    },
  };
  const fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method || 'GET';
    calls.push(['fetch', method, parsed.pathname, options.body]);
    if (parsed.pathname === '/api/health') {
      return jsonResponse(200, {
        state: 'running', isolated: true, pid: endpointValue.pid, version: endpointValue.version, buildId,
      });
    }
    if (parsed.pathname !== '/api/service') return jsonResponse(404, { error: { code: 'not_found' } });
    if (method === 'GET') return jsonResponse(200, { service: { ...service } });
    const body = JSON.parse(options.body);
    if (body.action === 'read-service-operation') {
      if (!pendingOperation || body.operationId !== pendingOperation.id) {
        return jsonResponse(400, { error: { code: 'invalid_operation_id' } });
      }
      pendingOperation = {
        ...pendingOperation,
        phase: 'succeeded',
        state: { ...service },
      };
      return jsonResponse(200, { service: { ...service }, operation: pendingOperation });
    }
    if (!['register-service', 'enable-login-service', 'restart-daemon'].includes(body.action)) {
      return jsonResponse(400, { error: { code: 'invalid_service_action' } });
    }
    if (body.action === 'register-service') service = { ...service, registered: true };
    if (body.action === 'enable-login-service') {
      service = { ...service, enabled: true };
      runValues.set(KWP_SERVICE_LABEL, runCommand);
    }
    const operation = {
      id: `op-${body.action}`,
      action: body.action,
      phase: asyncOperation ? 'in_progress' : 'succeeded',
      loginStart: service.enabled,
      state: { ...service },
    };
    pendingOperation = asyncOperation ? operation : null;
    return jsonResponse(200, { service: { ...service }, operation });
  };
  const supervisor = overrides => createNativeMenuSupervisor({
    stateDir,
    platform: 'win32',
    env: { APPDATA: path.dirname(kwpStateDir), LOCALAPPDATA: path.dirname(installRoot) },
    installationRoot: installRoot,
    kwpStateDir,
    runner,
    fetch,
    requestTimeoutMs: 50,
    startTimeoutMs: 80,
    operationTimeoutMs: 100,
    pollIntervalMs: 2,
    launchTimeoutMs: 50,
    sleep: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    ...overrides,
  });
  return {
    root,
    stateDir,
    kwpStateDir,
    installRoot,
    binary,
    endpointFile,
    endpointValue,
    definitionFile,
    runCommand,
    portableRunCommand,
    service,
    calls,
    runValues,
    runner,
    supervisor,
    async cleanup() { await fs.rm(root, { recursive: true, force: true }); },
  };
}

function bundledLifecycle(f, { spawnWatcherAlive = true, hostAlive = true } = {}) {
  const state = {
    daemonPid: 0,
    watcherPid: 0,
    daemonAlive: false,
    watcherAlive: true,
    hostAlive,
    spawns: 0,
    stops: 0,
    calls: [],
    nextPid: 7000,
  };
  const publish = async () => {
    f.endpointValue.pid = state.daemonPid;
    await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
  };
  const runner = {
    async processPath(pid) {
      if (pid === process.pid && state.hostAlive) return process.execPath;
      if (pid === state.daemonPid && state.daemonAlive) return f.binary;
      if (pid === state.watcherPid && state.watcherAlive) return f.binary;
      return null;
    },
    async spawnOwnedDaemon() {
      state.spawns += 1;
      state.calls.push('spawn');
      state.daemonPid = state.nextPid++;
      state.watcherPid = state.nextPid++;
      state.daemonAlive = true;
      state.watcherAlive = spawnWatcherAlive;
      await publish();
      return { pid: state.watcherPid };
    },
  };
  const fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/health') {
      return jsonResponse(200, {
        state: state.daemonAlive ? 'running' : 'stopped',
        isolated: true,
        pid: state.daemonPid,
        version: f.endpointValue.version,
        buildId,
      });
    }
    if (parsed.pathname === '/api/daemon/stop' && (options.method || 'GET') === 'POST') {
      state.stops += 1;
      state.calls.push('stop');
      state.daemonAlive = false;
      state.watcherAlive = false;
      return jsonResponse(202, { operation: { state: 'stopping' } });
    }
    return jsonResponse(404, { error: { code: 'not_found' } });
  };
  const bundledDaemon = {
    async prepare() {
      return {
        binary: f.binary,
        root: f.installRoot,
        stateDir: f.kwpStateDir,
        buildId,
        bundled: true,
      };
    },
  };
  return { state, runner, fetch, bundledDaemon };
}

function ownershipRecord({
  token = '9'.repeat(64),
  hostPid = 8101,
  watcherPid = 8102,
  daemonPid = 7100,
} = {}) {
  return {
    owned: true,
    ownerToken: token,
    hostPid,
    watcherPid,
    daemonPid,
    buildId,
  };
}

async function publishBundledDaemon(f, lifecycle, pid = 7100) {
  lifecycle.state.daemonPid = pid;
  lifecycle.state.daemonAlive = true;
  f.endpointValue.pid = pid;
  await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
}

// A scheduled-task worker simulation for the .14 handoff flow. The poller
// plays the worker role: it answers request files, honors stop files and
// kills only the pids it "owns".
function handoffLifecycle(f, { hostAlive = true } = {}) {
  const state = {
    daemonPid: 0,
    workerPid: 0,
    watcherPid: 0,
    hostAlive,
    alive: new Set(),
    spawns: 0,
    adopts: 0,
    stops: 0,
    tasks: [],
    deletedTasks: [],
    calls: [],
    nextPid: 7000,
    acks: true,
    adoptGranted: true,
  };
  const answered = new Set();
  const answeredStops = new Set();
  const readJSON = async file => {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { return null; }
  };
  const ack = (dir, requestId, request, extra) => fs.writeFile(
    path.join(dir, `ack-${requestId}.json`),
    JSON.stringify({
      schemaVersion: 1,
      requestId,
      instanceId: request.instanceId,
      generation: request.generation,
      ackedAt: Date.now(),
      workerPid: state.workerPid,
      workerStartTime: 1,
      daemonPid: state.daemonPid,
      daemonHandleHeld: state.alive.has(state.daemonPid),
      watcherPid: state.watcherPid,
      stopping: false,
      ...extra,
    }),
  );
  async function tick() {
    const root = path.join(f.stateDir, NATIVE_MENU_HANDOFF_DIR);
    for (const dirName of await fs.readdir(root).catch(() => [])) {
      const dir = path.join(root, dirName);
      for (const name of await fs.readdir(dir).catch(() => [])) {
        const requestMatch = /^request-([a-f0-9]{32})\.json$/i.exec(name);
        if (requestMatch && !answered.has(requestMatch[1])) {
          answered.add(requestMatch[1]);
          const request = await readJSON(path.join(dir, name));
          if (!request || !state.acks) {
            answered.delete(requestMatch[1]);
            continue;
          }
          if (request.kind === 'adopt') {
            state.adopts += 1;
            await ack(dir, requestMatch[1], request, {
              hostVerified: true,
              adopted: state.adoptGranted
                && state.alive.has(state.workerPid)
                && request.daemonPid === state.daemonPid,
            });
          } else {
            state.spawns += 1;
            state.calls.push(request.kind);
            state.daemonPid = request.daemonPid || state.nextPid++;
            state.workerPid = state.nextPid++;
            state.watcherPid = state.nextPid++;
            state.alive.add(state.daemonPid);
            state.alive.add(state.workerPid);
            state.alive.add(state.watcherPid);
            f.endpointValue.pid = state.daemonPid;
            await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
            await ack(dir, requestMatch[1], request, {
              hostVerified: true,
              bridge: { pid: state.nextPid, ready: true },
            });
          }
          continue;
        }
        const stopMatch = /^stop-([a-f0-9]{32})\.json$/i.exec(name);
        if (stopMatch && !answeredStops.has(stopMatch[1])) {
          answeredStops.add(stopMatch[1]);
          const stop = await readJSON(path.join(dir, name));
          if (!stop) {
            answeredStops.delete(stopMatch[1]);
            continue;
          }
          await fs.writeFile(path.join(dir, `ack-${stopMatch[1]}.json`), JSON.stringify({
            schemaVersion: 1,
            requestId: stopMatch[1],
            instanceId: stop.instanceId,
            generation: stop.generation,
            ackedAt: Date.now(),
            workerPid: state.workerPid,
            workerStartTime: 1,
            daemonPid: state.daemonPid,
            daemonHandleHeld: false,
            watcherPid: state.watcherPid,
            stopping: true,
            stopAccepted: true,
          }));
          state.alive.delete(state.daemonPid);
          state.alive.delete(state.workerPid);
          state.alive.delete(state.watcherPid);
        }
      }
    }
  }
  const poller = setInterval(() => { tick().catch(() => {}); }, 2);
  poller.unref?.();
  const runner = {
    async inspectInstallation() { return { verified: true }; },
    async processPath(pid) {
      if (pid === process.pid && state.hostAlive) return process.execPath;
      if (state.alive.has(pid)) return f.binary;
      return null;
    },
    async processStartTime(pid) {
      if (pid === process.pid || state.alive.has(pid)) return 1;
      return null;
    },
    async createScheduledTask({ name }) {
      state.calls.push(['create-task', name]);
      state.tasks.push(name);
    },
    async runScheduledTask({ name }) { state.calls.push(['run-task', name]); },
    async deleteScheduledTask({ name }) {
      state.calls.push(['delete-task', name]);
      state.deletedTasks.push(name);
      state.tasks = state.tasks.filter(task => task !== name);
    },
    async spawnBackground() {
      state.calls.push('terminate');
      state.alive.delete(state.daemonPid);
      return { pid: 9999, code: 0, signal: null };
    },
  };
  const fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/health') {
      return jsonResponse(200, {
        state: state.alive.has(state.daemonPid) ? 'running' : 'stopped',
        isolated: true,
        pid: state.daemonPid,
        version: f.endpointValue.version,
        buildId,
      });
    }
    if (parsed.pathname === '/api/daemon/stop' && (options.method || 'GET') === 'POST') {
      state.stops += 1;
      state.alive.delete(state.daemonPid);
      return jsonResponse(202, { operation: { state: 'stopping' } });
    }
    return jsonResponse(404, { error: { code: 'not_found' } });
  };
  const bundledDaemon = {
    async prepare() {
      return {
        binary: f.binary,
        root: f.installRoot,
        stateDir: f.kwpStateDir,
        buildId,
        bundled: true,
      };
    },
  };
  const supervisor = overrides => f.supervisor({
    bundledDaemon,
    runner,
    fetch,
    handoffTimeoutMs: 60,
    workerExitTimeoutMs: 200,
    stopGraceMs: 50,
    ...overrides,
  });
  return {
    state,
    runner,
    fetch,
    bundledDaemon,
    supervisor,
    stopWorkers: () => clearInterval(poller),
  };
}

function v2OwnershipRecord({
  token = '9'.repeat(64),
  hostPid = 8101,
  watcherPid = 8102,
  daemonPid = 7100,
  workerPid = 8103,
  workerStartTime = 1,
  instanceId = 'a1b2c3d4e5f6a7b8',
  generation = 'b1c2d3e4f5a6b7c8',
  adoptable = true,
} = {}) {
  return {
    owned: true,
    ownerToken: token,
    hostPid,
    watcherPid,
    daemonPid,
    buildId,
    generation,
    instanceId,
    workerPid,
    workerStartTime,
    adoptable,
  };
}

describe('createNativeMenuSupervisor', () => {
  test('bundled startup belongs to the host and a failed process lookup cannot confirm shutdown', async () => {
    const f = await fixture({ endpoint: false });
    let processState = 'absent';
    const calls = [];
    try {
      const supervisor = f.supervisor({
        bundledDaemon: { async prepare() {
          return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
        } },
        runner: {
          async processPath() {
            if (processState === 'unavailable') throw new Error('process_query_failed');
            return processState === 'running' ? f.binary : null;
          },
          async spawnOwnedDaemon({ binary, stateDir }) {
            expect(binary).toBe(f.binary);
            expect(stateDir).toBe(f.kwpStateDir);
            processState = 'running';
            calls.push('spawn');
            await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
            return { pid: 7001 };
          },
          async queryStartup() { throw new Error('unexpected_registry_query'); },
          async listStartup() { throw new Error('unexpected_registry_query'); },
        },
        async fetch(url) {
          const pathname = new URL(url).pathname;
          if (pathname === '/api/health') return jsonResponse(200, {
            state: 'running', isolated: true, pid: f.endpointValue.pid, version: f.endpointValue.version, buildId,
          });
          expect(pathname).toBe('/api/daemon/stop');
          calls.push('stop');
          processState = 'absent';
          return jsonResponse(202, { operation: { state: 'stopping' } });
        },
      });
      const started = await supervisor.ensureStarted();
      expect(started.state).toBe('native_menu_supervisor_ready');
      expect(started.startup.mode).toBe('magpie_host');
      processState = 'unavailable';
      await expect(supervisor.stopBundled()).rejects.toThrow('native_menu_bundled_stop_pending');
      expect(calls).toEqual(['spawn']);
      processState = 'running';
      await supervisor.stopBundled();
      expect(calls).toEqual(['spawn', 'stop']);
      expect(supervisor.status().state).toBe('native_menu_supervisor_stopped');
    } finally { await f.cleanup(); }
  });

  test('waits for both another supervisor and its watcher to die before rebuilding', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    try {
      const first = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      expect((await first.ensureStarted()).state).toBe('native_menu_supervisor_ready');
      const firstOwnership = JSON.parse(
        await fs.readFile(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE), 'utf8'),
      ).bundledOwnership;

      const second = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      const waiting = await second.ensureStarted();
      const secondOwnership = JSON.parse(
        await fs.readFile(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE), 'utf8'),
      ).bundledOwnership;

      expect(waiting.state).toBe('native_menu_supervisor_owner_active');
      expect(waiting.action).toBe('wait');
      await expect(second.stopBundled())
        .rejects.toThrow('native_menu_bundled_stop_owned_elsewhere');
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(1);
      expect(firstOwnership.ownerToken).toMatch(/^[a-f0-9]{64}$/);
      expect(firstOwnership).toMatchObject({
        owned: true,
        hostPid: process.pid,
        watcherPid: 7001,
        daemonPid: 7000,
        buildId,
      });
      expect(secondOwnership).toEqual(firstOwnership);

      lifecycle.state.hostAlive = false;
      const ownerDeadWatcherAlive = await second.ensureStarted();
      expect(ownerDeadWatcherAlive.state).toBe('native_menu_supervisor_owner_active');
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(1);

      lifecycle.state.watcherAlive = false;
      const rebuilt = await second.ensureStarted();
      expect(rebuilt.state).toBe('native_menu_supervisor_ready');
      expect(rebuilt.spawned).toBe(true);
      expect(rebuilt.reused).toBe(false);
      expect(lifecycle.state.stops).toBe(1);
      expect(lifecycle.state.spawns).toBe(2);
    } finally { await f.cleanup(); }
  });

  test('serializes two supervisor cold starts into one bundled daemon spawn', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const originalSpawn = lifecycle.runner.spawnOwnedDaemon.bind(lifecycle.runner);
    lifecycle.runner.spawnOwnedDaemon = async options => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return originalSpawn(options);
    };
    try {
      const first = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      const second = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });

      const results = await Promise.all([first.ensureStarted(), second.ensureStarted()]);

      expect(results.map(result => result.state).sort()).toEqual([
        'native_menu_supervisor_owner_active',
        'native_menu_supervisor_ready',
      ]);
      expect(results.find(result => result.state === 'native_menu_supervisor_ready'))
        .toMatchObject({ action: 'start', spawned: true, reused: false });
      expect(results.find(result => result.state === 'native_menu_supervisor_owner_active'))
        .toMatchObject({ action: 'wait' });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      await expect(
        fs.stat(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });

  test('waits through an unknown process query instead of treating it as dead', async () => {
    const f = await fixture();
    let queryCalls = 0;
    let finished = false;
    let releaseQueries;
    let secondQueryResolve;
    const queryGate = new Promise(resolve => { releaseQueries = resolve; });
    const secondQuery = new Promise(resolve => { secondQueryResolve = resolve; });
    try {
      const supervisor = f.supervisor({
        runner: {
          ...f.runner,
          async processPath(pid) {
            queryCalls += 1;
            if (queryCalls === 1) throw new Error('process_query_failed');
            if (queryCalls === 2) secondQueryResolve();
            await queryGate;
            return pid === f.endpointValue.pid ? f.binary : null;
          },
        },
      });
      const pending = supervisor.ensureStarted().then(result => {
        finished = true;
        return result;
      });

      await secondQuery;
      expect(finished).toBe(false);
      expect(queryCalls).toBeGreaterThan(1);
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);

      releaseQueries();
      const result = await pending;
      expect(result.state).toBe('native_menu_supervisor_ready');
      expect(result.reused).toBe(true);
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('times out behind a live lease without disturbing it and recovers after release', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const lockFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE);
    const createdAt = Date.now();
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(lockFile, JSON.stringify({
        schemaVersion: 1,
        ownerToken: 'c'.repeat(64),
        hostPid: process.pid,
        createdAt,
        expiresAt: createdAt + 60000,
      }));
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
        lockTimeoutMs: 15,
        lockPollIntervalMs: 2,
      });

      const timedOut = await supervisor.ensureStarted();
      expect(timedOut).toMatchObject({
        state: 'native_menu_supervisor_failed',
        action: 'retry',
        reason: 'native_menu_supervisor_lock_timeout',
      });
      expect(lifecycle.state.spawns).toBe(0);
      expect(lifecycle.state.stops).toBe(0);
      expect(JSON.parse(await fs.readFile(lockFile, 'utf8')).ownerToken).toBe('c'.repeat(64));

      await fs.unlink(lockFile);
      const recovered = await supervisor.ensureStarted();
      expect(recovered).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'start',
        spawned: true,
      });
      expect(lifecycle.state.spawns).toBe(1);
      await expect(fs.stat(lockFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });

  test('reclaims an expired lease whose owner process is dead', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const lockFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE);
    const createdAt = Date.now() - 10000;
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(lockFile, JSON.stringify({
        schemaVersion: 1,
        ownerToken: 'd'.repeat(64),
        hostPid: 6001,
        createdAt,
        expiresAt: createdAt + 1000,
      }));
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
        lockStaleMs: 10,
      });

      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'start',
        spawned: true,
      });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      await expect(fs.stat(lockFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });

  test('reclaims an expired lease when its owner PID has been reused by a live process', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const lockFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE);
    const createdAt = Date.now() - 10000;
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(lockFile, JSON.stringify({
        schemaVersion: 1,
        ownerToken: 'e'.repeat(64),
        hostPid: process.pid,
        createdAt,
        expiresAt: createdAt + 1000,
      }));
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
        lockStaleMs: 10,
      });

      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'start',
        spawned: true,
      });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      await expect(fs.stat(lockFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });

  test('surfaces a failed lease release and safely reclaims its own leftover lock', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const lockFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE);
    let failRelease = true;
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
        lockTimeoutMs: 20,
        lockPollIntervalMs: 2,
        async unlinkLeaseFile(file) {
          if (failRelease) {
            failRelease = false;
            throw Object.assign(new Error('injected_release_failure'), { code: 'EACCES' });
          }
          await fs.unlink(file);
        },
      });

      const failed = await supervisor.ensureStarted();
      expect(failed).toMatchObject({
        state: 'native_menu_supervisor_failed',
        action: 'retry',
        reason: 'native_menu_supervisor_lock_release_failed',
      });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      const leftover = JSON.parse(await fs.readFile(lockFile, 'utf8'));
      expect(leftover).toMatchObject({
        hostPid: process.pid,
        schemaVersion: 1,
      });
      expect(leftover.ownerToken).toMatch(/^[a-f0-9]{64}$/);

      const recovered = await supervisor.ensureStarted();
      expect(recovered).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'reuse',
        reused: true,
        spawned: false,
      });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      await expect(fs.stat(lockFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });

  test('repeated and concurrent ensureStarted calls reuse the current owned bundled daemon', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      const [first, concurrent] = await Promise.all([
        supervisor.ensureStarted(),
        supervisor.ensureStarted(),
      ]);
      expect(first).toEqual(concurrent);
      expect(first.state).toBe('native_menu_supervisor_ready');

      const repeated = await supervisor.ensureStarted();
      expect(repeated.state).toBe('native_menu_supervisor_ready');
      expect(repeated.action).toBe('reuse');
      expect(repeated.reused).toBe(true);
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
    } finally { await f.cleanup(); }
  });

  test('a live owner with a disappeared watcher fails closed until the owner also dies', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      await supervisor.ensureStarted();
      const firstWatcherPid = lifecycle.state.watcherPid;
      lifecycle.state.watcherAlive = false;

      const waiting = await supervisor.ensureStarted();
      expect(waiting.state).toBe('native_menu_supervisor_owner_active');
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.watcherPid).toBe(firstWatcherPid);

      lifecycle.state.hostAlive = false;
      const rebuilt = await supervisor.ensureStarted();
      expect(rebuilt.state).toBe('native_menu_supervisor_ready');
      expect(rebuilt.spawned).toBe(true);
      expect(lifecycle.state.stops).toBe(1);
      expect(lifecycle.state.spawns).toBe(2);
      expect(lifecycle.state.watcherPid).not.toBe(firstWatcherPid);
    } finally { await f.cleanup(); }
  });

  for (const [name, prepareState] of [
    ['missing', async () => {}],
    ['invalid JSON', async stateFile => {
      await fs.mkdir(path.dirname(stateFile), { recursive: true });
      await fs.writeFile(stateFile, '{');
    }],
    ['an invalid ownership record', async stateFile => {
      await fs.mkdir(path.dirname(stateFile), { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1,
        bundledOwnership: { owned: true },
      }));
    }],
    ['an unreadable state path', async stateFile => {
      await fs.mkdir(stateFile, { recursive: true });
    }],
  ]) {
    test(`fails closed without stopping or spawning when bundled ownership is ${name}`, async () => {
      const f = await fixture({ endpoint: false });
      const lifecycle = bundledLifecycle(f);
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      try {
        await publishBundledDaemon(f, lifecycle);
        await prepareState(stateFile);
        const supervisor = f.supervisor({
          bundledDaemon: lifecycle.bundledDaemon,
          runner: lifecycle.runner,
          fetch: lifecycle.fetch,
        });

        const result = await supervisor.ensureStarted();
        expect(result).toMatchObject({
          state: 'native_menu_supervisor_ownership_unverified',
          action: 'resolve_conflict',
          reason: 'native_menu_supervisor_ownership_unverified',
        });
        expect(lifecycle.state.stops).toBe(0);
        expect(lifecycle.state.spawns).toBe(0);
        expect(lifecycle.state.daemonAlive).toBe(true);
      } finally { await f.cleanup(); }
    });
  }

  test('never invokes unhealthy-daemon recovery without verified ownership', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    try {
      await publishBundledDaemon(f, lifecycle);
      lifecycle.runner.spawnBackground = async () => {
        lifecycle.state.calls.push('terminate-without-ownership');
        return { pid: 9999, code: 0, signal: null };
      };
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: async (url, options = {}) => {
          if (new URL(url).pathname === '/api/health') {
            throw new Error('injected_health_unavailable');
          }
          return lifecycle.fetch(url, options);
        },
        startTimeoutMs: 5,
        pollIntervalMs: 1,
      });

      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_ownership_unverified',
        action: 'resolve_conflict',
        reason: 'native_menu_supervisor_ownership_unverified',
      });
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(0);
      expect(lifecycle.state.calls).not.toContain('terminate-without-ownership');
      expect(lifecycle.state.daemonAlive).toBe(true);
    } finally { await f.cleanup(); }
  });

  test('waits for a live external owner when health fails instead of terminating its daemon', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
    const externalHostPid = 8301;
    const externalWatcherPid = 8302;
    let healthUnavailable = true;
    let terminateSpawns = 0;
    try {
      await publishBundledDaemon(f, lifecycle);
      const ownership = ownershipRecord({
        hostPid: externalHostPid,
        watcherPid: externalWatcherPid,
        daemonPid: lifecycle.state.daemonPid,
      });
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1,
        bundledOwnership: ownership,
        lastStatus: { state: 'native_menu_supervisor_ready', action: 'start' },
      }));
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: {
          ...lifecycle.runner,
          async processPath(pid) {
            if (pid === externalHostPid || pid === externalWatcherPid) return f.binary;
            return lifecycle.runner.processPath(pid);
          },
          async spawnBackground() {
            terminateSpawns += 1;
            throw new Error('unexpected_terminate_spawn');
          },
        },
        async fetch(url, options = {}) {
          if (new URL(url).pathname === '/api/health' && healthUnavailable) {
            throw new Error('injected_health_unavailable');
          }
          return lifecycle.fetch(url, options);
        },
        startTimeoutMs: 5,
        pollIntervalMs: 1,
      });

      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_owner_active',
        action: 'wait',
        reason: 'native_menu_supervisor_owner_active',
      });
      expect(terminateSpawns).toBe(0);
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(0);
      expect(lifecycle.state.daemonAlive).toBe(true);
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership)
        .toEqual(ownership);

      healthUnavailable = false;
      expect(await supervisor.ensureStarted()).toMatchObject({
        state: 'native_menu_supervisor_owner_active',
        action: 'wait',
      });
      expect(terminateSpawns).toBe(0);
      expect(lifecycle.state.stops).toBe(0);
    } finally { await f.cleanup(); }
  });

  test('recovers a transiently unhealthy daemon owned by the current supervisor', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    let healthUnavailable = false;
    let terminateSpawns = 0;
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: {
          ...lifecycle.runner,
          async spawnBackground({ args }) {
            expect(args).toEqual([
              '--terminate-daemon',
              '--state-dir',
              f.kwpStateDir,
            ]);
            terminateSpawns += 1;
            lifecycle.state.daemonAlive = false;
            lifecycle.state.watcherAlive = false;
            return { pid: 9000, code: 0, signal: null };
          },
        },
        async fetch(url, options = {}) {
          if (new URL(url).pathname === '/api/health' && healthUnavailable) {
            throw new Error('injected_health_unavailable');
          }
          return lifecycle.fetch(url, options);
        },
        startTimeoutMs: 5,
        pollIntervalMs: 1,
      });

      expect(await supervisor.ensureStarted()).toMatchObject({
        state: 'native_menu_supervisor_ready',
        spawned: true,
      });
      healthUnavailable = true;
      expect(await supervisor.ensureStarted()).toMatchObject({
        state: 'native_menu_supervisor_recovering',
        action: 'retry',
        reason: 'native_menu_supervisor_recovering',
      });
      expect(terminateSpawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.daemonAlive).toBe(false);

      healthUnavailable = false;
      expect(await supervisor.ensureStarted()).toMatchObject({
        state: 'native_menu_supervisor_ready',
        spawned: true,
      });
      expect(terminateSpawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(2);
    } finally { await f.cleanup(); }
  });

  test('stops a live bundled daemon only after valid ownership proves both owners dead', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
    try {
      await publishBundledDaemon(f, lifecycle);
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1,
        bundledOwnership: ownershipRecord({
          hostPid: 8201,
          watcherPid: 8202,
          daemonPid: lifecycle.state.daemonPid,
        }),
        lastStatus: { state: 'native_menu_supervisor_ready', action: 'start' },
      }));
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });

      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'start',
        spawned: true,
      });
      expect(lifecycle.state.stops).toBe(1);
      expect(lifecycle.state.spawns).toBe(1);
    } finally { await f.cleanup(); }
  });

  test('stopBundled refuses a live bundled daemon without ownership', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    try {
      await publishBundledDaemon(f, lifecycle);
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });

      await expect(supervisor.stopBundled())
        .rejects.toThrow('native_menu_supervisor_ownership_unverified');
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.spawns).toBe(0);
      expect(lifecycle.state.daemonAlive).toBe(true);
    } finally { await f.cleanup(); }
  });

  test('stopBundled checks the owned daemon pid when the endpoint pid is stale', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      await supervisor.ensureStarted();
      const ownership = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;

      f.endpointValue.pid = 8999;
      await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
      await expect(supervisor.stopBundled())
        .rejects.toThrow('native_menu_bundled_stop_pending');
      expect(lifecycle.state.stops).toBe(0);
      expect(lifecycle.state.daemonAlive).toBe(true);
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership)
        .toEqual(ownership);

      lifecycle.state.daemonAlive = false;
      await supervisor.stopBundled();
      const stopped = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      expect(stopped.bundledOwnership).toBeNull();
      expect(stopped.lastStatus.state).toBe('native_menu_supervisor_stopped');
    } finally { await f.cleanup(); }
  });

  test('stopping the bundled daemon clears its persisted ownership record', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f);
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      await supervisor.ensureStarted();
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership.owned).toBe(true);

      await supervisor.stopBundled();
      const stopped = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      expect(lifecycle.state.daemonAlive).toBe(false);
      expect(stopped.bundledOwnership).toBeNull();
      expect(stopped.lastStatus.state).toBe('native_menu_supervisor_stopped');
    } finally { await f.cleanup(); }
  });

  test('a bundled spawn with no surviving watcher never reports ready', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = bundledLifecycle(f, { spawnWatcherAlive: false });
    try {
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        fetch: lifecycle.fetch,
      });
      const result = await supervisor.ensureStarted();
      const persisted = JSON.parse(
        await fs.readFile(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE), 'utf8'),
      );
      expect(result.state).toBe('native_menu_supervisor_start_failed');
      expect(result.reason).toBe('native_menu_supervisor_watcher_unavailable');
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(1);
      expect(persisted.bundledOwnership).toBeNull();
    } finally { await f.cleanup(); }
  });

  test('repairs a loopback route change through the non-destructive official import action', async () => {
    const f = await fixture();
    const actions = [];
    let currentOperation = null;
    let repaired = false;
    try {
      const lifecycle = bundledLifecycle(f);
      await fs.rm(f.endpointFile, { force: true });
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          const method = options.method || 'GET';
          if (parsed.pathname === '/api/health' || parsed.pathname === '/api/daemon/stop') {
            return lifecycle.fetch(url, options);
          }
          if (parsed.pathname === '/api/actions') {
            const body = JSON.parse(options.body);
            actions.push(body.action);
            currentOperation = { id: 'connect-op', action: body.action, state: 'running' };
            return jsonResponse(200, { operation: currentOperation });
          }
          if (parsed.pathname !== '/api/state' || method !== 'GET') {
            return jsonResponse(404, { error: { code: 'not_found' } });
          }
          if (currentOperation?.action === 'connect-kimi') {
            currentOperation = {
              ...currentOperation,
              state: 'prepared',
              result: { ok: true, applied: true, models: 2 },
            };
            repaired = true;
          }
          return jsonResponse(200, routeRepairState({
            operation: currentOperation,
            repaired,
          }));
        },
      });
      expect((await supervisor.ensureStarted()).state).toBe('native_menu_supervisor_ready');
      expect(await supervisor.repairBundledNativeRouteIdentity()).toEqual({
        state: 'native_menu_supervisor_route_repaired',
        action: 'connect-kimi',
        verified: true,
        restartRequired: false,
      });
      expect(actions).toEqual(['connect-kimi']);
    } finally { await f.cleanup(); }
  });

  test('inspection exposes stable eligible evidence and recognizes a verified repaired readback', async () => {
    const f = await fixture();
    const lifecycle = bundledLifecycle(f);
    let repaired = false;
    try {
      await fs.rm(f.endpointFile, { force: true });
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health' || parsed.pathname === '/api/daemon/stop') {
            return lifecycle.fetch(url, options);
          }
          if (parsed.pathname !== '/api/state') {
            return jsonResponse(404, { error: { code: 'not_found' } });
          }
          return jsonResponse(200, routeRepairState({
            operation: repaired
              ? {
                id: 'connect-op',
                action: 'connect-kimi',
                state: 'prepared',
                result: { ok: true, applied: true, models: routeAliases.length },
              }
              : null,
            repaired,
          }));
        },
      });
      expect((await supervisor.ensureStarted()).state).toBe('native_menu_supervisor_ready');

      const first = await supervisor.inspectBundledNativeRouteRepair();
      const second = await supervisor.inspectBundledNativeRouteRepair();
      expect(first).toMatchObject({
        state: 'native_menu_supervisor_route_repair_eligible',
        action: 'connect-kimi',
        verified: false,
      });
      expect(first.evidenceKey).toMatch(/^[a-f0-9]{64}$/);
      expect(second.evidenceKey).toBe(first.evidenceKey);

      repaired = true;
      const completed = await supervisor.inspectBundledNativeRouteRepair();
      expect(completed).toMatchObject({
        state: 'native_menu_supervisor_route_repaired',
        action: 'verify',
        verified: true,
        restartRequired: false,
      });
      expect(completed.evidenceKey).toMatch(/^[a-f0-9]{64}$/);
      expect(completed.evidenceKey).not.toBe(first.evidenceKey);
    } finally { await f.cleanup(); }
  });

  test('refuses a repair when the route evidence changes after inspection', async () => {
    const f = await fixture();
    const lifecycle = bundledLifecycle(f);
    let aliasList = routeAliases;
    let actionCalls = 0;
    try {
      await fs.rm(f.endpointFile, { force: true });
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health' || parsed.pathname === '/api/daemon/stop') {
            return lifecycle.fetch(url, options);
          }
          if (parsed.pathname === '/api/actions') {
            actionCalls += 1;
            return jsonResponse(500, { error: { code: 'unexpected_action' } });
          }
          return jsonResponse(200, routeRepairState({ aliasList }));
        },
      });
      await supervisor.ensureStarted();
      const inspected = await supervisor.inspectBundledNativeRouteRepair();
      aliasList = routeAliases.map((alias, index) =>
        index === routeAliases.length - 1 ? 'byok-kth-kimi/alias-replaced' : alias);

      await expect(supervisor.repairBundledNativeRouteIdentity({
        evidenceKey: inspected.evidenceKey,
      })).rejects.toThrow('native_menu_route_repair_evidence_changed');
      expect(actionCalls).toBe(0);
    } finally { await f.cleanup(); }
  });

  test('does not accept a different already-repaired incident under an old evidence key', async () => {
    const f = await fixture();
    const lifecycle = bundledLifecycle(f);
    let aliasList = routeAliases;
    try {
      await fs.rm(f.endpointFile, { force: true });
      const supervisor = f.supervisor({
        bundledDaemon: lifecycle.bundledDaemon,
        runner: lifecycle.runner,
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health' || parsed.pathname === '/api/daemon/stop') {
            return lifecycle.fetch(url, options);
          }
          return jsonResponse(200, routeRepairState({
            operation: {
              id: 'connect-op',
              action: 'connect-kimi',
              state: 'prepared',
              result: { ok: true, applied: true, models: aliasList.length },
            },
            repaired: true,
            aliasList,
          }));
        },
      });
      await supervisor.ensureStarted();
      const inspected = await supervisor.inspectBundledNativeRouteRepair();
      expect(inspected.state).toBe('native_menu_supervisor_route_repaired');
      aliasList = routeAliases.map((alias, index) =>
        index === routeAliases.length - 1 ? 'byok-kth-kimi/alias-replaced' : alias);

      await expect(supervisor.repairBundledNativeRouteIdentity({
        evidenceKey: inspected.evidenceKey,
      })).rejects.toThrow('native_menu_route_repair_evidence_changed');
    } finally { await f.cleanup(); }
  });

  test('refuses route identity repair when the old source or Magpie ownership is not verified', async () => {
    const f = await fixture();
    let actionCalls = 0;
    try {
      const supervisor = f.supervisor({
        bundledDaemon: {
          async prepare() {
            return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
          },
        },
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health') {
            return jsonResponse(200, {
              state: 'running', isolated: true, pid: f.endpointValue.pid,
              version: f.endpointValue.version, buildId,
            });
          }
          if (parsed.pathname === '/api/actions') actionCalls += 1;
          const payload = routeRepairState();
          payload.connections.active = [];
          return jsonResponse(200, payload);
        },
      });
      await supervisor.ensureStarted();
      await expect(supervisor.repairBundledNativeRouteIdentity())
        .rejects.toThrow('native_menu_route_repair_not_eligible');
      expect(actionCalls).toBe(0);
    } finally { await f.cleanup(); }
  });

  test('never falls back to a destructive batch disconnect when the official repair fails', async () => {
    const f = await fixture();
    const actions = [];
    let actionStarted = false;
    try {
      const supervisor = f.supervisor({
        bundledDaemon: {
          async prepare() {
            return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
          },
        },
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health') {
            return jsonResponse(200, {
              state: 'running', isolated: true, pid: f.endpointValue.pid,
              version: f.endpointValue.version, buildId,
            });
          }
          if (parsed.pathname === '/api/actions') {
            const body = JSON.parse(options.body);
            actions.push(body.action);
            actionStarted = true;
            return jsonResponse(200, { operation: { id: 'connect-op', action: body.action, state: 'running' } });
          }
          return jsonResponse(200, routeRepairState({
            operation: actionStarted
              ? { id: 'connect-op', action: 'connect-kimi', state: 'failed', result: { ok: false } }
              : null,
          }));
        },
      });
      await supervisor.ensureStarted();
      await expect(supervisor.repairBundledNativeRouteIdentity())
        .rejects.toThrow('native_menu_route_repair_connect_failed');
      expect(actions).toEqual(['connect-kimi']);
    } finally { await f.cleanup(); }
  });

  test('does not call an accepted but unapplied import a completed repair', async () => {
    const f = await fixture();
    const actions = [];
    let actionStarted = false;
    try {
      const supervisor = f.supervisor({
        bundledDaemon: {
          async prepare() {
            return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
          },
        },
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health') {
            return jsonResponse(200, {
              state: 'running', isolated: true, pid: f.endpointValue.pid,
              version: f.endpointValue.version, buildId,
            });
          }
          if (parsed.pathname === '/api/actions') {
            const body = JSON.parse(options.body);
            actions.push(body.action);
            actionStarted = true;
            return jsonResponse(200, { operation: { id: 'connect-op', action: body.action, state: 'running' } });
          }
          return jsonResponse(200, routeRepairState({
            operation: actionStarted
              ? { id: 'connect-op', action: 'connect-kimi', state: 'prepared', result: { ok: true, applied: false } }
              : null,
          }));
        },
      });
      await supervisor.ensureStarted();
      await expect(supervisor.repairBundledNativeRouteIdentity())
        .rejects.toThrow('native_menu_route_repair_connect_not_applied');
      expect(actions).toEqual(['connect-kimi']);
    } finally { await f.cleanup(); }
  });

  test('binds repair success to the account digest observed before the action', async () => {
    const f = await fixture();
    let actionStarted = false;
    try {
      const supervisor = f.supervisor({
        bundledDaemon: {
          async prepare() {
            return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
          },
        },
        async fetch(url, options = {}) {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/health') {
            return jsonResponse(200, {
              state: 'running', isolated: true, pid: f.endpointValue.pid,
              version: f.endpointValue.version, buildId,
            });
          }
          if (parsed.pathname === '/api/actions') {
            actionStarted = true;
            return jsonResponse(200, {
              operation: { id: 'connect-op', action: 'connect-kimi', state: 'running' },
            });
          }
          const payload = routeRepairState({
            operation: actionStarted
              ? { id: 'connect-op', action: 'connect-kimi', state: 'prepared', result: { ok: true, applied: true } }
              : null,
            repaired: actionStarted,
          });
          if (actionStarted) {
            payload.integration.readback.accountDigest = `sha256:${'c'.repeat(64)}`;
          }
          return jsonResponse(200, payload);
        },
      });
      await supervisor.ensureStarted();
      await expect(supervisor.repairBundledNativeRouteIdentity())
        .rejects.toThrow('native_menu_route_repair_not_verified');
    } finally { await f.cleanup(); }
  });

  for (const [name, override] of [
    ['an alias set with the expected count but different identities', { aliasList: [
      'byok-kth-kimi/alias-one',
      'byok-kth-kimi/alias-replaced',
    ] }],
    ['an owned connection that still points at the old route', {
      connectionURL: 'http://127.0.0.1:45678/v1',
    }],
    ['an integration that is not currently applied', {
      integrationApplied: false,
      integrationState: 'conflict',
    }],
  ]) {
    test(`does not verify repair success for ${name}`, async () => {
      const f = await fixture();
      let operation = null;
      let actionStarted = false;
      let clock = Date.now();
      try {
        const supervisor = f.supervisor({
          now: () => {
            clock += 1000;
            return clock;
          },
          sleep: async () => {},
          bundledDaemon: {
            async prepare() {
              return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
            },
          },
          async fetch(url, options = {}) {
            const parsed = new URL(url);
            if (parsed.pathname === '/api/health') {
              return jsonResponse(200, {
                state: 'running', isolated: true, pid: f.endpointValue.pid,
                version: f.endpointValue.version, buildId,
              });
            }
            if (parsed.pathname === '/api/actions') {
              const body = JSON.parse(options.body);
              actionStarted = true;
              operation = { id: 'connect-op', action: body.action, state: 'running' };
              return jsonResponse(200, { operation });
            }
            operation = actionStarted
              ? { id: 'connect-op', action: 'connect-kimi', state: 'prepared',
                result: { ok: true, applied: true } }
              : null;
            return jsonResponse(200, routeRepairState({
              operation,
              repaired: actionStarted,
              ...(actionStarted ? override : {}),
            }));
          },
        });
        await supervisor.ensureStarted();
        await expect(supervisor.repairBundledNativeRouteIdentity())
          .rejects.toThrow('native_menu_route_repair_not_verified');
      } finally { await f.cleanup(); }
    });
  }

  const catalogURL = 'http://127.0.0.1:4343/v1';
  const managedRow = { id: 'provider/visible', connectionId: 'magpie-native-menu' };
  const syncedIntegration = {
    desktop: { managed: true },
    autoSync: { state: 'synced', reason: '' },
    autoTakeover: { enabled: true },
    applied: true,
    aliases: { 'provider/visible': 'visible-alias' },
  };
  const staleCatalog = {
    gateway: { state: 'running', url: catalogURL, modelCount: 1, activeRequests: 0 },
    connections: { active: [{ id: 'magpie-native-menu' }] },
    models: [managedRow],
    integration: {
      ...syncedIntegration,
      readback: {
        url: catalogURL, active: true, accountVerified: true,
        models: 2, aliases: ['account-alias', 'other-account-alias'],
      },
    },
  };
  const extraAccountCatalog = {
    ...staleCatalog,
    integration: {
      ...syncedIntegration,
      readback: {
        url: catalogURL, active: true, accountVerified: true,
        models: 2, aliases: ['account-alias', 'visible-alias'],
      },
    },
  };
  for (const [name, state, retries] of [
    ['a deferred native sync', {
      integration: {
        desktop: { managed: true },
        autoSync: { state: 'deferred_offline', reason: 'kimi_not_running' },
      },
    }, true],
    ['a synced catalog with a missing owned alias', staleCatalog, true],
    ['a synced catalog with extra Kimi account models', extraAccountCatalog, false],
  ]) {
    test((retries ? 'retries ' : 'does not retry ') + name + ' once Kimi is running and managed', async () => {
      const f = await fixture();
      const actions = [];
      let operation = null;
      try {
        const supervisor = f.supervisor({
          bundledDaemon: {
            async prepare() {
              return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
            },
          },
          async fetch(url, options = {}) {
            const parsed = new URL(url);
            if (parsed.pathname === '/api/health') {
              return jsonResponse(200, {
                state: 'running', isolated: true, pid: f.endpointValue.pid,
                version: f.endpointValue.version, buildId,
              });
            }
            if (parsed.pathname === '/api/actions') {
              const body = JSON.parse(options.body);
              actions.push(body.action);
              operation = { id: 'sync-op', action: body.action, state: 'running' };
              return jsonResponse(200, { operation });
            }
            operation = operation?.action === 'connect-kimi'
              ? { ...operation, state: 'prepared', result: { ok: true, applied: true } }
              : operation;
            return jsonResponse(200, {
              operation,
              kimiProcess: { running: true, state: 'checked' },
              ...state,
            });
          },
        });
        await supervisor.ensureStarted();
        const result = await supervisor.retryBundledNativeSync();
        if (retries) {
          expect(result).toEqual({
            state: 'native_menu_supervisor_auto_sync_dispatched',
            action: 'connect-kimi',
            verified: true,
            restartRequired: false,
          });
          expect(actions).toEqual(['connect-kimi']);
        } else {
          expect(result.state).toBe('native_menu_supervisor_auto_sync_not_required');
          expect(actions).toEqual([]);
        }
      } finally { await f.cleanup(); }
    });
  }

  for (const [name, state] of [
    ['Kimi is not running', {
      kimiProcess: { running: false },
      integration: {
        desktop: { managed: true },
        autoSync: { state: 'deferred_offline', reason: 'kimi_not_running' },
      },
    }],
    ['the desktop is not managed', {
      kimiProcess: { running: true },
      integration: {
        desktop: { managed: false },
        autoSync: { state: 'deferred_offline', reason: 'kimi_not_running' },
      },
    }],
    ['auto-sync is already applied', {
      kimiProcess: { running: true },
      integration: {
        desktop: { managed: true },
        autoSync: { state: 'synced', reason: '' },
      },
    }],
    ['the gateway is busy with stale catalog entries', {
      ...staleCatalog,
      kimiProcess: { running: true },
      gateway: { ...staleCatalog.gateway, activeRequests: 1 },
    }],
    ['the stale catalog belongs to a different gateway', {
      ...staleCatalog,
      kimiProcess: { running: true },
      gateway: { ...staleCatalog.gateway, url: 'http://127.0.0.1:4344/v1' },
    }],
  ]) {
    test(`does not dispatch deferred native sync while ${name}`, async () => {
      const f = await fixture();
      let actionCalls = 0;
      try {
        const supervisor = f.supervisor({
          bundledDaemon: {
            async prepare() {
              return { binary: f.binary, root: f.installRoot, stateDir: f.kwpStateDir, buildId, bundled: true };
            },
          },
          async fetch(url, options = {}) {
            const parsed = new URL(url);
            if (parsed.pathname === '/api/health') {
              return jsonResponse(200, {
                state: 'running', isolated: true, pid: f.endpointValue.pid,
                version: f.endpointValue.version, buildId,
              });
            }
            if (parsed.pathname === '/api/actions') actionCalls += 1;
            return jsonResponse(200, { operation: null, ...state });
          },
        });
        await supervisor.ensureStarted();
        const result = await supervisor.retryBundledNativeSync();
        expect(result.verified).toBe(false);
        expect(actionCalls).toBe(0);
      } finally { await f.cleanup(); }
    });
  }

  test('reuses an already-running verified official daemon without spawning or writing startup', async () => {
    const f = await fixture();
    try {
      const supervisor = f.supervisor();
      const result = await supervisor.ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_ready');
      expect(result.action).toBe('reuse');
      expect(result.reused).toBe(true);
      expect(result.spawned).toBe(false);
      expect(result.endpoint).toEqual({
        url: f.endpointValue.url,
        pid: f.endpointValue.pid,
        version: f.endpointValue.version,
        buildId,
      });
      expect(result.startup).toEqual({
        mode: 'official_service',
        registered: true,
        enabled: true,
        runValuePresent: true,
        loginStart: true,
      });
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);
      expect(JSON.stringify(result)).not.toContain(endpointKey);
      expect(await fs.readFile(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE), 'utf8'))
        .not.toContain(endpointKey);
    } finally { await f.cleanup(); }
  });

  test('reuses a portable daemon with health-only validation and owns a hash-backed Run value', async () => {
    const f = await fixture({
      definition: false,
      endpoint: true,
      runValue: false,
    });
    try {
      const supervisor = f.supervisor();
      const result = await supervisor.ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_ready');
      expect(result.spawned).toBe(false);
      expect(result.reused).toBe(true);
      expect(result.startup).toEqual({
        mode: 'managed_run',
        registered: true,
        enabled: true,
        runValuePresent: true,
        loginStart: true,
      });
      expect(result.service).toEqual({ label: KWP_SERVICE_LABEL, mode: 'portable' });
      expect(f.calls.filter(call => call[0] === 'fetch' && call[2] !== '/api/health'))
        .toHaveLength(0);
      expect(f.calls.filter(call => call[0] === 'set-startup')).toEqual([
        ['set-startup', MAGPIE_MANAGED_STARTUP_VALUE, f.portableRunCommand],
      ]);
      const persisted = JSON.parse(
        await fs.readFile(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE), 'utf8'),
      );
      expect(persisted.managedStartup).toEqual({
        owned: true,
        valueName: MAGPIE_MANAGED_STARTUP_VALUE,
        command: f.portableRunCommand,
        commandSha256: createHash('sha256').update(f.portableRunCommand).digest('hex'),
      });

      expect((await supervisor.release()).state).toBe('native_menu_supervisor_released');
      expect(f.runValues.get(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(f.portableRunCommand);
      expect(await supervisor.removeManagedStartup()).toEqual({ removed: true, reason: 'removed' });
      expect(f.runValues.has(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(false);
    } finally { await f.cleanup(); }
  });

  test('cold-starts a portable daemon and creates only its own managed Run startup', async () => {
    let f;
    f = await fixture({
      definition: false,
      endpoint: false,
      runValue: false,
      onSpawn: async () => {
        await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
      },
    });
    try {
      const result = await f.supervisor().ensureStarted();
      const spawnCalls = f.calls.filter(call => call[0] === 'spawn');
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0][1]).toMatchObject({
        binary: f.binary,
        args: ['--start-background', '--state-dir', f.kwpStateDir, '--port', '0'],
        cwd: f.installRoot,
        detached: true,
        windowsHide: true,
      });
      expect(result.state).toBe('native_menu_supervisor_ready');
      expect(result.spawned).toBe(true);
      expect(result.startup.mode).toBe('managed_run');
      expect(f.calls.filter(call => call[0] === 'fetch' && call[2] !== '/api/health'))
        .toHaveLength(0);
      expect(f.runValues.get(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(f.portableRunCommand);
    } finally { await f.cleanup(); }
  });

  test('fails closed without replacing a different command under the managed Run name', async () => {
    const f = await fixture({ definition: false, endpoint: true, runValue: false });
    try {
      f.runValues.set(MAGPIE_MANAGED_STARTUP_VALUE, '"C:\\Other\\gateway-daemon.exe" --start-background');
      const result = await f.supervisor().ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_startup_conflict',
        action: 'resolve_conflict',
      });
      expect(f.runValues.get(MAGPIE_MANAGED_STARTUP_VALUE))
        .toBe('"C:\\Other\\gateway-daemon.exe" --start-background');
      expect(f.calls.filter(call => call[0] === 'set-startup')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('does not adopt an exact same-name Run value without ownership state', async () => {
    const f = await fixture({ definition: false, endpoint: true, runValue: false });
    try {
      f.runValues.set(MAGPIE_MANAGED_STARTUP_VALUE, f.portableRunCommand);
      const result = await f.supervisor().ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_startup_conflict');
      expect(f.calls.filter(call => call[0] === 'set-startup')).toHaveLength(0);
      expect(f.runValues.get(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(f.portableRunCommand);
    } finally { await f.cleanup(); }
  });

  test('detects a differently named Run value for the same portable target without overwriting it', async () => {
    const f = await fixture({ definition: false, endpoint: true, runValue: false });
    try {
      f.runValues.set('Existing.Kimi.Daemon', f.portableRunCommand);
      const result = await f.supervisor().ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_startup_conflict',
        action: 'resolve_conflict',
      });
      expect(f.calls.filter(call => call[0] === 'list-startup')).toHaveLength(1);
      expect(f.calls.filter(call => call[0] === 'set-startup')).toHaveLength(0);
      expect(f.runValues.get('Existing.Kimi.Daemon')).toBe(f.portableRunCommand);
      expect(f.runValues.has(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(false);
    } finally { await f.cleanup(); }
  });

  test('cold-starts the installed daemon with the official detached command and shares one spawn', async () => {
    let f;
    f = await fixture({
      endpoint: false,
      onSpawn: async () => {
        await fs.writeFile(f.endpointFile, JSON.stringify(f.endpointValue));
      },
    });
    try {
      const supervisor = f.supervisor();
      const [first, second] = await Promise.all([supervisor.ensureStarted(), supervisor.ensureStarted()]);
      expect(first).toEqual(second);
      const spawnCalls = f.calls.filter(call => call[0] === 'spawn');
      expect(spawnCalls).toHaveLength(1);
      const command = spawnCalls[0][1];
      expect(command.binary).toBe(f.binary);
      expect(command.args).toEqual([
        '--start-background', '--state-dir', f.kwpStateDir, '--port', '0',
        '--log-path', path.join(f.kwpStateDir, 'login-daemon.log'),
      ]);
      expect(command.cwd).toBe(f.installRoot);
      expect(command.windowsHide).toBe(true);
      expect(command.detached).toBe(true);
      expect(first.state).toBe('native_menu_supervisor_ready');
      expect(first.spawned).toBe(true);
      expect(first.reused).toBe(false);
    } finally { await f.cleanup(); }
  });

  test('uses the official service operation API to repair missing HKCU login startup', async () => {
    const f = await fixture({
      registered: false,
      enabled: false,
      runValue: false,
      asyncOperation: true,
    });
    try {
      const result = await f.supervisor().ensureStarted();
      const posts = f.calls.filter(call => call[0] === 'fetch' && call[1] === 'POST')
        .map(call => JSON.parse(call[3]));
      expect(posts).toEqual([
        { action: 'register-service' },
        { action: 'read-service-operation', operationId: 'op-register-service' },
        { action: 'enable-login-service' },
        { action: 'read-service-operation', operationId: 'op-enable-login-service' },
      ]);
      expect(result.state).toBe('native_menu_supervisor_ready');
      expect(result.startup.registered).toBe(true);
      expect(result.startup.enabled).toBe(true);
      expect(result.startup.runValuePresent).toBe(true);
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('never overwrites an official HKCU value that points to another command', async () => {
    const f = await fixture();
    try {
      f.runValues.set(KWP_SERVICE_LABEL, '"C:\\Other\\gateway-daemon.exe" "--start-background"');
      const result = await f.supervisor().ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_startup_conflict');
      expect(result.action).toBe('resolve_conflict');
      const posts = f.calls.filter(call => call[0] === 'fetch' && call[1] === 'POST');
      expect(posts).toHaveLength(0);
      expect(f.runValues.get(KWP_SERVICE_LABEL)).toContain('C:\\Other\\gateway-daemon.exe');
    } finally { await f.cleanup(); }
  });

  test('fails closed when the endpoint process is not the verified installation binary', async () => {
    const f = await fixture({ processPath: 'foreign' });
    try {
      const result = await f.supervisor().ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_process_mismatch');
      expect(result.action).toBe('resolve_conflict');
      expect(result.reason).toBe('native_menu_supervisor_process_mismatch');
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('rejects untrusted endpoint URLs before any process, API or spawn work', async () => {
    const f = await fixture();
    try {
      await fs.writeFile(f.endpointFile, JSON.stringify({ ...f.endpointValue, url: 'http://10.0.0.8:45678' }));
      const result = await f.supervisor().ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_endpoint_untrusted');
      expect(result.reason).toBe('native_menu_supervisor_endpoint_invalid');
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);
      expect(f.calls.filter(call => call[0] === 'fetch')).toHaveLength(0);
      expect(f.calls.filter(call => call[0] === 'process')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('a fetch that ignores AbortSignal cannot extend the request deadline', async () => {
    const f = await fixture();
    try {
      const supervisor = f.supervisor({
        requestTimeoutMs: 15,
        startTimeoutMs: 35,
        pollIntervalMs: 1,
        fetch: async () => new Promise(() => {}),
      });
      const startedAt = Date.now();
      const result = await supervisor.ensureStarted();
      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(result.state).not.toBe('native_menu_supervisor_ready');
    } finally { await f.cleanup(); }
  });

  test('an oversized response is cancelled while streaming instead of being buffered whole', async () => {
    const f = await fixture();
    try {
      let pulls = 0;
      let maxPulls = 0;
      let cancelled = false;
      const body = {
        getReader() {
          pulls = 0;
          return {
            async read() {
              pulls += 1;
              maxPulls = Math.max(maxPulls, pulls);
              return { done: false, value: new Uint8Array(64 * 1024) };
            },
            async cancel() { cancelled = true; },
            releaseLock() {},
          };
        },
      };
      const supervisor = f.supervisor({
        startTimeoutMs: 0,
        fetch: async () => ({ status: 200, body }),
      });
      const result = await supervisor.ensureStarted();
      expect(result.reason).toBe('native_menu_supervisor_response_invalid');
      expect(maxPulls).toBe(17);
      expect(cancelled).toBe(true);
    } finally { await f.cleanup(); }
  });

  test('a refused redirect cancels its response body', async () => {
    const f = await fixture();
    try {
      let cancelled = false;
      const supervisor = f.supervisor({
        startTimeoutMs: 0,
        fetch: async () => ({
          status: 302,
          body: { async cancel() { cancelled = true; } },
        }),
      });
      const result = await supervisor.ensureStarted();
      expect(result.reason).toBe('native_menu_supervisor_redirect_refused');
      expect(cancelled).toBe(true);
    } finally { await f.cleanup(); }
  });

  test('requires both the installed daemon and KimiWork+ companion in the verified root', async () => {
    const f = await fixture({ installationVerified: false });
    try {
      const result = await f.supervisor().ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_installation_unverified');
      expect(result.action).toBe('repair_installation');
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('returns a bounded start timeout when background startup never publishes an endpoint', async () => {
    const f = await fixture({ endpoint: false });
    try {
      const supervisor = f.supervisor({ startTimeoutMs: 5, pollIntervalMs: 1 });
      const result = await supervisor.ensureStarted();
      expect(result.state).toBe('native_menu_supervisor_start_timeout');
      expect(result.action).toBe('retry');
      expect(result.spawned).toBe(true);
      expect(f.calls.filter(call => call[0] === 'spawn')).toHaveLength(1);
    } finally { await f.cleanup(); }
  });

  test('does nothing on unsupported platforms and release never terminates the official daemon', async () => {
    const f = await fixture();
    try {
      const unsupported = f.supervisor({ platform: 'linux' });
      expect(await unsupported.ensureStarted()).toMatchObject({
        state: 'native_menu_supervisor_unsupported',
        reason: 'windows_required',
      });
      const supervisor = f.supervisor();
      await supervisor.ensureStarted();
      const released = await supervisor.release();
      expect(released.state).toBe('native_menu_supervisor_released');
      expect(f.runValues.get(KWP_SERVICE_LABEL)).toBe(f.runCommand);
      expect(f.calls.some(call => call[0] === 'kill')).toBe(false);
    } finally { await f.cleanup(); }
  });

  test('removeManagedStartup only removes a matching value recorded as supervisor-owned', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      const command = '"C:\\Verified\\gateway-daemon.exe" "--start-background"';
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1,
        managedStartup: {
          owned: true,
          valueName: MAGPIE_MANAGED_STARTUP_VALUE,
          command,
          commandSha256: createHash('sha256').update(command).digest('hex'),
        },
      }));
      f.runValues.set(MAGPIE_MANAGED_STARTUP_VALUE, command);
      f.runValues.set(KWP_SERVICE_LABEL, f.runCommand);
      const supervisor = f.supervisor();
      expect(await supervisor.removeManagedStartup()).toEqual({ removed: true, reason: 'removed' });
      expect(f.runValues.has(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(false);
      expect(f.runValues.get(KWP_SERVICE_LABEL)).toBe(f.runCommand);
      const updated = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      expect(updated.managedStartup).toBe(null);
    } finally { await f.cleanup(); }
  });

  test('removeManagedStartup preserves a supervisor-owned value after it changes', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      const command = '"C:\\Verified\\gateway-daemon.exe" "--start-background"';
      await fs.writeFile(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE), JSON.stringify({
        schemaVersion: 1,
        managedStartup: {
          owned: true,
          valueName: MAGPIE_MANAGED_STARTUP_VALUE,
          command,
          commandSha256: createHash('sha256').update(command).digest('hex'),
        },
      }));
      f.runValues.set(MAGPIE_MANAGED_STARTUP_VALUE, 'changed by another owner');
      expect(await f.supervisor().removeManagedStartup()).toEqual({ removed: false, reason: 'value_changed' });
      expect(f.runValues.get(MAGPIE_MANAGED_STARTUP_VALUE)).toBe('changed by another owner');
      expect(f.calls.filter(call => call[0] === 'delete-startup')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('removeManagedStartup merges a newer ownership and status before clearing its startup', async () => {
    const f = await fixture();
    const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
    const command = '"C:\\Verified\\gateway-daemon.exe" "--start-background"';
    const managedStartup = {
      owned: true,
      valueName: MAGPIE_MANAGED_STARTUP_VALUE,
      command,
      commandSha256: createHash('sha256').update(command).digest('hex'),
    };
    const earlierOwnership = ownershipRecord({
      token: 'a'.repeat(64),
      hostPid: 8301,
      watcherPid: 8302,
      daemonPid: 8303,
    });
    const concurrentOwnership = ownershipRecord({
      token: 'b'.repeat(64),
      hostPid: 8401,
      watcherPid: 8402,
      daemonPid: 8403,
    });
    const concurrentStatus = {
      state: 'native_menu_supervisor_ready',
      action: 'start',
      marker: 'another-supervisor',
    };
    let injected = false;
    let leaseHeldDuringWrite = false;
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1,
        managedStartup,
        bundledOwnership: earlierOwnership,
        lastStatus: { state: 'native_menu_supervisor_not_checked', action: 'none' },
      }));
      f.runValues.set(MAGPIE_MANAGED_STARTUP_VALUE, command);
      const supervisor = f.supervisor({
        runner: {
          ...f.runner,
          async queryStartup(name) {
            if (name === MAGPIE_MANAGED_STARTUP_VALUE && !injected) {
              injected = true;
              leaseHeldDuringWrite = (await fs.stat(
                path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE),
              )).isFile();
              await fs.writeFile(stateFile, JSON.stringify({
                schemaVersion: 1,
                managedStartup,
                bundledOwnership: concurrentOwnership,
                lastStatus: concurrentStatus,
              }));
            }
            return f.runValues.get(name) ?? null;
          },
        },
      });

      expect(await supervisor.removeManagedStartup()).toEqual({
        removed: true,
        reason: 'removed',
      });
      expect(leaseHeldDuringWrite).toBe(true);
      expect(f.runValues.has(MAGPIE_MANAGED_STARTUP_VALUE)).toBe(false);
      const updated = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      expect(updated.managedStartup).toBe(null);
      expect(updated.bundledOwnership).toEqual(concurrentOwnership);
      expect(updated.lastStatus).toEqual(concurrentStatus);
      expect(updated.updatedAt).toEqual(expect.any(Number));
      await expect(fs.stat(path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE)))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });
});

describe('createNativeMenuSupervisor scheduled-task handoff', () => {
  test('spawns a worker instance, commits only after its ack, then reuses it', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const supervisor = lifecycle.supervisor();
      const started = await supervisor.ensureStarted();
      expect(started).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'start',
        spawned: true,
        reused: false,
        resumed: false,
      });
      expect(started.bridge).toMatchObject({ ready: true });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.deletedTasks).toHaveLength(1);
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const ownership = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      expect(ownership).toMatchObject({
        owned: true,
        workerPid: lifecycle.state.workerPid,
        daemonPid: lifecycle.state.daemonPid,
        adoptable: true,
      });
      expect(ownership.generation).toMatch(/^[a-f0-9]{16}$/);

      const reused = await supervisor.ensureStarted();
      expect(reused).toMatchObject({ action: 'reuse', reused: true, resumed: false });
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.tasks).toHaveLength(0);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('a new supervisor generation adopts a live instance with resumed true', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const first = lifecycle.supervisor();
      expect((await first.ensureStarted()).resumed).toBe(false);
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const firstOwnership = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;

      const second = lifecycle.supervisor();
      const adopted = await second.ensureStarted({ adoptOnly: true });
      expect(adopted).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'adopt',
        spawned: false,
        reused: false,
        resumed: true,
      });
      expect(lifecycle.state.adopts).toBe(1);
      const secondOwnership = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      expect(secondOwnership.generation).toBe(firstOwnership.generation);
      expect(secondOwnership.workerPid).toBe(firstOwnership.workerPid);
      expect(secondOwnership.ownerToken).not.toBe(firstOwnership.ownerToken);

      const again = await second.ensureStarted();
      expect(again).toMatchObject({ action: 'reuse', resumed: false });
      expect(lifecycle.state.spawns).toBe(1);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('adoptOnly reports an absent instance instead of starting one', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const supervisor = lifecycle.supervisor();
      const result = await supervisor.ensureStarted({ adoptOnly: true });
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_instance_absent',
        action: 'none',
      });
      expect(lifecycle.state.spawns).toBe(0);
      expect(lifecycle.state.tasks).toHaveLength(0);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('a stale adoption cannot overwrite a newer owner of the same instance', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    let releaseProbe;
    let probeStarted;
    const probing = new Promise(resolve => { probeStarted = resolve; });
    const gate = new Promise(resolve => { releaseProbe = resolve; });
    const originalProcessPath = lifecycle.runner.processPath;
    let armed = false;
    lifecycle.runner.processPath = async pid => {
      if (armed && pid === lifecycle.state.workerPid && lifecycle.state.adopts > 0) {
        armed = false;
        probeStarted();
        await gate;
      }
      return originalProcessPath(pid);
    };
    try {
      await lifecycle.supervisor().ensureStarted();
      const second = lifecycle.supervisor({ runner: lifecycle.runner });
      armed = true;
      const stale = second.ensureStarted({ adoptOnly: true });
      await probing;
      const third = lifecycle.supervisor();
      expect((await third.ensureStarted({ adoptOnly: true })).state)
        .toBe('native_menu_supervisor_ready');
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const committed = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      releaseProbe();
      expect((await stale).state).toBe('native_menu_supervisor_ownership_unverified');
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership)
        .toEqual(committed);
    } finally {
      releaseProbe();
      lifecycle.stopWorkers();
      await f.cleanup();
    }
  });

  test('a second host can commit an acknowledged instance before the launcher finishes', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    let blockCommit = false;
    let releaseCommit;
    const gate = new Promise(resolve => { releaseCommit = resolve; });
    const delayedFetch = async (...args) => {
      if (blockCommit && new URL(args[0]).pathname === '/api/health') await gate;
      return lifecycle.fetch(...args);
    };
    try {
      const first = lifecycle.supervisor({ fetch: delayedFetch });
      const starting = first.ensureStarted();
      const deadline = Date.now() + 1000;
      while (!lifecycle.state.spawns && Date.now() < deadline) await Bun.sleep(2);
      expect(lifecycle.state.spawns).toBe(1);
      blockCommit = true;
      const second = lifecycle.supervisor();
      expect(await second.ensureStarted()).toMatchObject({ state: 'native_menu_supervisor_ready' });
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const committed = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      releaseCommit();
      expect((await starting).state).toBe('native_menu_supervisor_ready');
      const final = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      expect(final.generation).toBe(committed.generation);
      expect(final.workerPid).toBe(committed.workerPid);
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
    } finally {
      releaseCommit();
      lifecycle.stopWorkers();
      await f.cleanup();
    }
  });

  test('two hosts serialize cold starts into one worker spawn and one adoption', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const first = lifecycle.supervisor();
      const second = lifecycle.supervisor();
      const results = await Promise.all([first.ensureStarted(), second.ensureStarted()]);
      expect(results.every(result => result.state === 'native_menu_supervisor_ready')).toBe(true);
      expect(results.some(result => result.resumed === true)).toBe(true);
      expect(lifecycle.state.spawns).toBe(1);
      expect(lifecycle.state.stops).toBe(0);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('an expired spawn request abandons task, files and directory', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    lifecycle.state.acks = false;
    try {
      const supervisor = lifecycle.supervisor({ handoffTimeoutMs: 30 });
      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_handoff_failed',
        action: 'retry',
        reason: 'native_menu_supervisor_handoff_timeout',
      });
      expect(lifecycle.state.deletedTasks).toHaveLength(1);
      const handoffRoot = path.join(f.stateDir, NATIVE_MENU_HANDOFF_DIR);
      const entries = await fs.readdir(handoffRoot).catch(() => []);
      expect(entries).toHaveLength(0);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('beginBundledStop closes the gate atomically and stopBundled confirms cleanup', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const supervisor = lifecycle.supervisor();
      await supervisor.ensureStarted();
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const before = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;

      const marked = await supervisor.beginBundledStop();
      expect(marked).toMatchObject({
        marked: true,
        alreadyStopping: false,
        generation: before.generation,
      });
      const gated = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      expect(gated.adoptable).toBe(false);

      const ensureDuringStop = await supervisor.ensureStarted();
      expect(ensureDuringStop).toMatchObject({
        state: 'native_menu_supervisor_stopping',
        action: 'wait',
      });
      expect(lifecycle.state.spawns).toBe(1);

      const stopped = await supervisor.stopBundled();
      expect(stopped).toEqual({ stopped: true });
      const cleared = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      expect(cleared.bundledOwnership).toBeNull();
      expect(cleared.lastStatus.state).toBe('native_menu_supervisor_stopped');
      const handoffRoot = path.join(f.stateDir, NATIVE_MENU_HANDOFF_DIR);
      const entries = await fs.readdir(handoffRoot).catch(() => []);
      expect(entries).toHaveLength(0);
      expect(lifecycle.state.alive.size).toBe(0);

      const idempotent = await supervisor.beginBundledStop();
      expect(idempotent.marked).toBe(true);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('a dead worker re-attaches to the same daemon without restarting it', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const first = lifecycle.supervisor();
      await first.ensureStarted();
      const daemonPid = lifecycle.state.daemonPid;
      lifecycle.state.alive.delete(lifecycle.state.workerPid);

      const second = lifecycle.supervisor();
      const adopted = await second.ensureStarted();
      expect(adopted).toMatchObject({
        state: 'native_menu_supervisor_ready',
        action: 'adopt',
        spawned: false,
        resumed: true,
      });
      expect(lifecycle.state.daemonPid).toBe(daemonPid);
      expect(lifecycle.state.workerPid).not.toBe(0);
      expect(lifecycle.state.stops).toBe(0);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('a closed gate blocks boot even when the endpoint file is missing', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const ownership = v2OwnershipRecord({ adoptable: false });
      lifecycle.state.daemonPid = ownership.daemonPid;
      lifecycle.state.workerPid = ownership.workerPid;
      lifecycle.state.alive.add(ownership.workerPid);
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      await fs.mkdir(f.stateDir, { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1,
        bundledOwnership: ownership,
        lastStatus: { state: 'native_menu_supervisor_ready', action: 'start' },
      }));

      const supervisor = lifecycle.supervisor();
      const result = await supervisor.ensureStarted();
      expect(result).toMatchObject({
        state: 'native_menu_supervisor_stopping',
        action: 'wait',
      });
      expect(lifecycle.state.spawns).toBe(0);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('beginBundledStop refuses to claim a foreign-owned live instance', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const first = lifecycle.supervisor();
      await first.ensureStarted();
      const second = lifecycle.supervisor();
      await expect(second.beginBundledStop())
        .rejects.toThrow('native_menu_bundled_stop_owned_elsewhere');
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const ownership = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;
      expect(ownership.adoptable).toBe(true);
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('an uncommitted instance expires only through the explicit worker path', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      await fs.mkdir(f.stateDir, { recursive: true });
      const worker = lifecycle.supervisor();
      const input = {
        instanceId: 'a1b2c3d4e5f6a7b8', generation: 'b1c2d3e4f5a6b7c8',
        expectedHostPid: process.pid, expectedOwnerToken: 'f'.repeat(64),
      };
      expect(await worker.expireBundledInstance(input))
        .toEqual({ expired: false, reason: 'owner_changed' });
      expect(await worker.expireBundledInstance({ ...input, allowMissingOwner: true }))
        .toEqual({ expired: true, alreadyAbsent: true });
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      await fs.writeFile(stateFile, JSON.stringify({
        schemaVersion: 1, bundledOwnership: v2OwnershipRecord(),
      }));
      expect(await worker.expireBundledInstance({ ...input, allowMissingOwner: true }))
        .toEqual({ expired: false, reason: 'owner_changed' });
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });

  test('expireBundledInstance closes an instance only for the expected owner', async () => {
    const f = await fixture({ endpoint: false });
    const lifecycle = handoffLifecycle(f);
    try {
      const first = lifecycle.supervisor();
      await first.ensureStarted();
      const stateFile = path.join(f.stateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
      const ownership = JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership;

      const worker = createNativeMenuSupervisor({
        stateDir: f.stateDir,
        platform: 'win32',
        env: {},
        fetch: lifecycle.fetch,
        runner: lifecycle.runner,
        bundledDaemon: lifecycle.bundledDaemon,
      });
      const wrong = await worker.expireBundledInstance({
        instanceId: ownership.instanceId,
        generation: ownership.generation,
        expectedHostPid: 4242,
        expectedOwnerToken: 'f'.repeat(64),
      });
      expect(wrong).toEqual({ expired: false, reason: 'owner_changed' });
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership.adoptable)
        .toBe(true);

      const expired = await worker.expireBundledInstance({
        instanceId: ownership.instanceId,
        generation: ownership.generation,
        expectedHostPid: ownership.hostPid,
        expectedOwnerToken: ownership.ownerToken,
      });
      expect(expired).toEqual({ expired: true });
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).bundledOwnership.adoptable)
        .toBe(false);

      const again = await worker.expireBundledInstance({
        instanceId: ownership.instanceId,
        generation: ownership.generation,
        expectedHostPid: ownership.hostPid,
        expectedOwnerToken: ownership.ownerToken,
      });
      expect(again).toEqual({ expired: true, alreadyClosed: true });
    } finally { lifecycle.stopWorkers(); await f.cleanup(); }
  });
});
