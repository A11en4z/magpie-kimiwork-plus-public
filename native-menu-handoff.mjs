// Bundled daemon handoff worker. Runs as the interactive user outside the
// Magpie Job Object so the bundled daemon survives host restarts.
// Communicates with host supervisors only through request and ack
// files inside the instance directory. Holds the real daemon process handle
// through bun:ffi OpenProcess; only that held handle may terminate the daemon.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SUPERVISOR_MODULE = fileURLToPath(new URL('./native-menu-supervisor.mjs', import.meta.url));

const HANDOFF_SCHEMA_VERSION = 1;
const MAX_JSON_BYTES = 64 * 1024;
const POLL_INTERVAL_MS = 200;
const ORPHAN_GRACE_MS = 60000;
const HOST_EXPIRY_GRACE_MS = 30000;
const ENDPOINT_WAIT_TIMEOUT_MS = 45000;
const DEFAULT_STOP_GRACE_MS = 30000;
const DEFAULT_BRIDGE_READY_TIMEOUT_MS = 15000;
const BRIDGE_RESTART_LIMIT = 12;
const BRIDGE_RESTART_BACKOFF_MAX_MS = 30000;
const BRIDGE_PORT_CONFLICT = /eaddrinuse|address already in use|port.*(?:in use|conflict|occupied)/i;
const REQUEST_FILE = /^request-[a-f0-9]{32}\.json$/i;
const STOP_FILE = /^stop-[a-f0-9]{32}\.json$/i;
const SAFE_ID = /^[a-f0-9]{16,64}$/i;
const IDENTITY_TOLERANCE_MS = 1000;

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 32768) => typeof value === 'string'
  && value.length > 0 && value.length <= max && !/[\x00-\x1f]/.test(value) ? value : '';

// Real process handles via kernel32. OpenProcess gives a stable handle whose
// signal state reports liveness and whose held object is the only permitted
// kill path. Without bun:ffi the worker fails closed rather than simulating
// handle guarantees.
const kernel32 = await (async () => {
  try {
    const ffi = await import('bun:ffi');
    if (typeof ffi.dlopen !== 'function' || typeof ffi.ptr !== 'function') return null;
    const lib = ffi.dlopen('kernel32.dll', {
      OpenProcess: { args: ['u32', 'bool', 'u32'], returns: 'ptr' },
      WaitForSingleObject: { args: ['ptr', 'u32'], returns: 'u32' },
      TerminateProcess: { args: ['ptr', 'u32'], returns: 'bool' },
      CloseHandle: { args: ['ptr'], returns: 'bool' },
      QueryFullProcessImageNameW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'bool' },
      GetProcessTimes: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'bool' },
    });
    const tokens = ffi.dlopen('advapi32.dll', {
      OpenProcessToken: { args: ['ptr', 'u32', 'ptr'], returns: 'bool' },
      GetTokenInformation: { args: ['ptr', 'u32', 'ptr', 'u32', 'ptr'], returns: 'bool' },
    });
    const QUERY_LIMITED = 0x1000;
    const TERMINATE = 0x0001;
    const SYNCHRONIZE = 0x00100000;
    const FILETIME_EPOCH_OFFSET_MS = 11644473600000;
    const open = (pid, terminate = false) => {
      const access = QUERY_LIMITED | SYNCHRONIZE | (terminate ? TERMINATE : 0);
      const handle = lib.symbols.OpenProcess(access, false, pid);
      if (!handle || Number(handle) === 0) return null;
      return {
        handle,
        hasExited() {
          return lib.symbols.WaitForSingleObject(handle, 0) === 0;
        },
        imagePath() {
          const size = Buffer.alloc(4);
          size.writeUInt32LE(32768, 0);
          const buffer = Buffer.alloc(32768 * 2);
          if (!lib.symbols.QueryFullProcessImageNameW(handle, 0, ffi.ptr(buffer), ffi.ptr(size))) {
            return '';
          }
          return new TextDecoder('utf-16le').decode(buffer.subarray(0, size.readUInt32LE(0) * 2));
        },
        creationTime() {
          const times = [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)];
          if (!lib.symbols.GetProcessTimes(
            handle, ffi.ptr(times[0]), ffi.ptr(times[1]), ffi.ptr(times[2]), ffi.ptr(times[3]),
          )) return 0;
          return Number(times[0].readBigUInt64LE(0) / 10000n) - FILETIME_EPOCH_OFFSET_MS;
        },
        isElevated() {
          const tokenBuffer = Buffer.alloc(8);
          if (!tokens.symbols.OpenProcessToken(handle, 0x0008, ffi.ptr(tokenBuffer))) return null;
          const token = Number(tokenBuffer.readBigUInt64LE());
          try {
            const value = Buffer.alloc(4), length = Buffer.alloc(4);
            if (!tokens.symbols.GetTokenInformation(token, 20, ffi.ptr(value), 4, ffi.ptr(length))) return null;
            return value.readUInt32LE() !== 0;
          } finally {
            lib.symbols.CloseHandle(token);
          }
        },
        kill() { lib.symbols.TerminateProcess(handle, 1); },
        close() { lib.symbols.CloseHandle(handle); },
      };
    };
    return { open };
  } catch { return null; }
})();

async function lstatOrNull(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

async function readJSON(file) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_JSON_BYTES) return null;
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}

async function atomicJSON(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

function loopbackEndpoint(raw) {
  if (!isObject(raw) || !text(raw.url, 2048) || !text(raw.key, 8192)
      || !/^[a-f0-9]{64}$/i.test(raw.key)) return null;
  let url;
  try { url = new URL(raw.url); }
  catch { return null; }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || url.origin !== raw.url) return null;
  return { url: url.origin, key: raw.key, pid: Number.isSafeInteger(raw.pid) ? raw.pid : 0 };
}

function validRequest(raw, file) {
  if (!isObject(raw) || raw.schemaVersion !== HANDOFF_SCHEMA_VERSION
      || !SAFE_ID.test(raw.requestId || '') || !SAFE_ID.test(raw.instanceId || '')
      || !SAFE_ID.test(raw.generation || '')
      || !Number.isSafeInteger(raw.expiresAt) || !Number.isSafeInteger(raw.createdAt)
      || !text(raw.stateDir)) return null;
  const kind = raw.kind;
  if (!['spawn', 'attach', 'adopt'].includes(kind)) return null;
  if ((kind === 'spawn' || kind === 'attach')
      && (!path.isAbsolute(raw.binary || '') || !path.isAbsolute(raw.daemonStateDir || ''))) {
    return null;
  }
  if ((kind === 'attach' || kind === 'adopt')
      && (!Number.isSafeInteger(raw.daemonPid) || raw.daemonPid <= 0)) return null;
  if (!Number.isSafeInteger(raw.hostPid) || raw.hostPid <= 0) return null;
  const bridge = isObject(raw.bridge) && text(raw.bridge.module) && text(raw.bridge.pluginStateDir)
    ? {
      module: raw.bridge.module,
      pluginStateDir: raw.bridge.pluginStateDir,
      execPath: text(raw.bridge.execPath) || process.execPath,
      readyTimeoutMs: Number.isSafeInteger(raw.bridge.readyTimeoutMs)
        ? raw.bridge.readyTimeoutMs : DEFAULT_BRIDGE_READY_TIMEOUT_MS,
    }
    : null;
  const release = isObject(raw.release) && text(raw.release.module)
      && text(raw.release.daemonStateDir)
    ? {
      module: raw.release.module,
      daemonStateDir: raw.release.daemonStateDir,
      connectionFile: text(raw.release.connectionFile),
      execPath: text(raw.release.execPath) || process.execPath,
      timeoutMs: Number.isSafeInteger(raw.release.timeoutMs) && raw.release.timeoutMs > 0
        ? raw.release.timeoutMs : 30000,
    }
    : null;
  return {
    file,
    requestId: raw.requestId,
    kind,
    instanceId: raw.instanceId,
    generation: raw.generation,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    stateDir: raw.stateDir,
    binary: raw.binary || '',
    daemonStateDir: raw.daemonStateDir || '',
    daemonPid: Number.isSafeInteger(raw.daemonPid) ? raw.daemonPid : 0,
    daemonStartTime: Number.isSafeInteger(raw.daemonStartTime) ? raw.daemonStartTime : 0,
    hostPid: raw.hostPid,
    hostStartTime: Number.isSafeInteger(raw.hostStartTime) ? raw.hostStartTime : 0,
    ownerToken: text(raw.ownerToken, 128),
    supervisorModule: text(raw.supervisorModule) || SUPERVISOR_MODULE,
    taskName: text(raw.taskName, 160),
    bridge,
    release,
  };
}

function validStopRequest(raw) {
  return isObject(raw) && raw.schemaVersion === HANDOFF_SCHEMA_VERSION
    && raw.kind === 'stop' && SAFE_ID.test(raw.requestId || '')
    && SAFE_ID.test(raw.instanceId || '') && SAFE_ID.test(raw.generation || '')
    && Number.isSafeInteger(raw.createdAt)
    ? {
      requestId: raw.requestId,
      instanceId: raw.instanceId,
      generation: raw.generation,
      graceMs: Number.isSafeInteger(raw.graceMs) && raw.graceMs > 0
        ? raw.graceMs : DEFAULT_STOP_GRACE_MS,
    }
    : null;
}

async function listRequests(instanceDir, matcher) {
  const names = await fs.readdir(instanceDir).catch(() => []);
  const rows = [];
  for (const name of names) {
    if (!matcher.test(name)) continue;
    const file = path.join(instanceDir, name);
    const loaded = await readJSON(file);
    const request = matcher === REQUEST_FILE ? validRequest(loaded, file) : validStopRequest(loaded);
    if (request) rows.push(request);
  }
  return rows.sort((left, right) => left.createdAt - right.createdAt);
}

async function requestDaemonStop(endpointFile, daemonPid) {
  const endpoint = loopbackEndpoint(await readJSON(endpointFile));
  if (!endpoint || endpoint.pid !== daemonPid) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${endpoint.url}/api/daemon/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${endpoint.key}`,
          'Content-Type': 'application/json',
          Origin: endpoint.url,
        },
        body: '{}',
        signal: controller.signal,
      });
      return response.status >= 200 && response.status < 300;
    } finally { clearTimeout(timer); }
  } catch { return false; }
}

async function waitForDaemonEndpoint(endpointFile, expectedPid, deadline) {
  do {
    const endpoint = loopbackEndpoint(await readJSON(endpointFile));
    if (endpoint?.pid === expectedPid) return endpoint;
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  } while (Date.now() < deadline);
  return null;
}

async function writeState(instanceDir, value) {
  await atomicJSON(path.join(instanceDir, 'worker-status.json'), {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    updatedAt: Date.now(),
    ...value,
  });
}

async function writeAck(instanceDir, request, extra) {
  await atomicJSON(path.join(instanceDir, `ack-${request.requestId}.json`), {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    requestId: request.requestId,
    instanceId: request.instanceId,
    generation: request.generation,
    ackedAt: Date.now(),
    ...extra,
  });
}

export function handoffExpiryTarget(state, { instanceId, generation, deadHosts, bootstrap }) {
  const ownership = isObject(state?.bundledOwnership) ? state.bundledOwnership : null;
  if (ownership) {
    if (ownership.instanceId !== instanceId || ownership.generation !== generation
        || !deadHosts.has(ownership.hostPid)) return null;
    return {
      expectedHostPid: ownership.hostPid,
      expectedOwnerToken: ownership.ownerToken,
      allowMissingOwner: false,
    };
  }
  if (!deadHosts.has(bootstrap.hostPid)) return null;
  return {
    expectedHostPid: bootstrap.hostPid,
    expectedOwnerToken: bootstrap.ownerToken,
    allowMissingOwner: true,
  };
}

// True expiry marks the instance non-adoptable through the real supervisor
// lease path, so the close is atomic with any concurrent adoption commit.
async function expireBundledInstance({ supervisorModule, stateDir, instanceId, generation,
  expectedHostPid, expectedOwnerToken, allowMissingOwner = false }) {
  try {
    const module = await import(pathToFileURL(supervisorModule).href);
    if (typeof module.createNativeMenuSupervisor !== 'function') return null;
    const supervisor = module.createNativeMenuSupervisor({ stateDir });
    return await supervisor.expireBundledInstance({
      instanceId, generation, expectedHostPid, expectedOwnerToken, allowMissingOwner,
    });
  } catch { return null; }
}

async function run(instanceDir) {
  const startedAt = Date.now();
  const requests = await listRequests(instanceDir, REQUEST_FILE);
  const bootstrap = requests.find(request => request.kind === 'spawn' || request.kind === 'attach');
  if (!bootstrap || bootstrap.expiresAt <= Date.now()) return;

  const endpointFile = path.join(bootstrap.daemonStateDir, 'desktop-endpoint.json');
  let daemonPid = bootstrap.daemonPid;
  let daemonHandle = null;
  // Direct spawn keeps the daemon a retained ChildProcess of this worker, so
  // no launcher pid can be mistaken for the daemon pid.
  let daemonChild = null;
  let bridgeChild = null;
  let bridgeReady = false;
  let bridgeReason = '';
  let bridgeRestarts = 0;
  let stopping = null;
  let failedReason = '';
  // pid -> real held host handle. Entries only exist after pid + creation-time
  // identity verification, and each handle stays open across the generation.
  const hostHandles = new Map();
  const hostDeadAt = new Map();
  const seenRequests = new Set();
  const seenStops = new Set();

  const selfHandle = kernel32?.open(process.pid);
  const workerStartTime = selfHandle?.creationTime() || Date.now();
  const elevated = selfHandle?.isElevated();
  selfHandle?.close();

  if (!kernel32) failedReason = 'ffi_unavailable';
  else if (elevated !== false) failedReason = 'worker_privilege_unverified';

  // A process identity is only trusted through its held handle: the image
  // path and creation time must match what the supervisor recorded, so pid
  // reuse cannot adopt or authorize a stop.
  const daemonIdentityValid = expectedStartTime => {
    if (!daemonHandle) return false;
    const image = daemonHandle.imagePath();
    if (bootstrap.binary && (!image
        || path.win32.resolve(image).toLowerCase() !== path.win32.resolve(bootstrap.binary).toLowerCase())) return false;
    if (expectedStartTime > 0) {
      const created = daemonHandle.creationTime();
      if (created > 0 && Math.abs(created - expectedStartTime) > IDENTITY_TOLERANCE_MS) {
        return false;
      }
    }
    return true;
  };

  const trackHost = request => {
    if (hostHandles.has(request.hostPid)) return true;
    if (hostDeadAt.has(request.hostPid)) return false;
    const handle = kernel32.open(request.hostPid);
    if (!handle || handle.hasExited()) {
      handle?.close();
      hostDeadAt.set(request.hostPid, Date.now());
      return false;
    }
    if (request.hostStartTime > 0) {
      const created = handle.creationTime();
      if (created > 0 && Math.abs(created - request.hostStartTime) > IDENTITY_TOLERANCE_MS) {
        handle.close();
        hostDeadAt.set(request.hostPid, Date.now());
        return false;
      }
    }
    hostHandles.set(request.hostPid, handle);
    return true;
  };

  if (!failedReason && bootstrap.kind === 'spawn') {
    daemonChild = spawn(bootstrap.binary, [
      '--state-dir', bootstrap.daemonStateDir,
    ], {
      cwd: path.dirname(bootstrap.binary), windowsHide: true, stdio: 'ignore',
    });
    const endpoint = await waitForDaemonEndpoint(
      endpointFile, daemonChild.pid,
      Math.min(bootstrap.expiresAt, Date.now() + ENDPOINT_WAIT_TIMEOUT_MS),
    );
    if (endpoint) {
      daemonPid = endpoint.pid;
      if (daemonChild.exitCode !== null || daemonPid !== daemonChild.pid) {
        failedReason = 'daemon_mismatch';
      }
    } else {
      failedReason = 'daemon_endpoint_timeout';
    }
  }

  if (!failedReason) {
    daemonHandle = kernel32.open(daemonPid, true);
    if (!daemonHandle || daemonHandle.hasExited()) {
      daemonHandle?.close();
      daemonHandle = null;
      failedReason = 'daemon_handle_unavailable';
    } else if (!daemonIdentityValid(bootstrap.daemonStartTime)) {
      failedReason = 'daemon_identity_mismatch';
    }
  }

  if (!failedReason && !trackHost(bootstrap)) {
    failedReason = 'host_unavailable';
  }

  const daemonAlive = () => {
    if (daemonChild && daemonChild.exitCode === null) return true;
    return Boolean(daemonHandle) && !daemonHandle.hasExited();
  };
  const killDaemon = () => {
    // Only the held kernel handle may terminate the daemon.
    daemonHandle?.kill();
    if (daemonChild && daemonChild.exitCode === null) {
      try { daemonChild.kill(); } catch { /* best effort */ }
    }
  };

  const ackBase = () => ({
    workerPid: process.pid,
    workerStartTime,
    daemonPid,
    daemonHandleHeld: daemonAlive(),
    watcherPid: daemonHandle ? process.pid : 0,
    stopping: stopping !== null,
  });

  if (failedReason) {
    try {
      await writeAck(instanceDir, bootstrap, { ...ackBase(), rejected: failedReason });
      await writeState(instanceDir, { state: 'failed', reason: failedReason, daemonPid });
    } finally {
      if (daemonChild && daemonChild.exitCode === null) daemonChild.kill();
      daemonHandle?.close();
    }
    return;
  }

  // The bridge announces readiness through a structured stdout line. stdout is
  // piped solely for that event; the worker keeps retrying the bridge without
  // disturbing the daemon and reports port-owner conflicts recognizably.
  const spawnBridge = () => {
    if (!bootstrap.bridge) return;
    if (bridgeChild && bridgeChild.exitCode === null) return;
    const child = spawn(bootstrap.bridge.execPath, [
      'run', bootstrap.bridge.module, '--bridge-worker', bootstrap.bridge.pluginStateDir,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    bridgeChild = child;
    child.stdout?.on('data', chunk => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (BRIDGE_PORT_CONFLICT.test(trimmed)) bridgeReason = 'bridge_port_conflict';
        if (!trimmed.startsWith('{')) continue;
        try {
          const event = JSON.parse(trimmed);
          if (event && (event.event === 'ready' || event.ready === true)) {
            bridgeReady = true;
            bridgeReason = '';
          }
          if (event && typeof event.event === 'string' && /conflict|in_use/i.test(event.event)) {
            bridgeReason = 'bridge_port_conflict';
          }
        } catch { /* non-JSON bridge output */ }
      }
    });
    child.once('exit', () => {
      if (stopping === null && daemonAlive() && bridgeRestarts < BRIDGE_RESTART_LIMIT) {
        bridgeRestarts += 1;
        const delay = Math.min(1000 * bridgeRestarts, BRIDGE_RESTART_BACKOFF_MAX_MS);
        setTimeout(spawnBridge, delay).unref?.();
      }
    });
  };
  spawnBridge();
  if (bootstrap.bridge) {
    const deadline = Date.now() + bootstrap.bridge.readyTimeoutMs;
    while (!bridgeReady && Date.now() < deadline) {
      if (bridgeReason === 'bridge_port_conflict') break;
      await sleep(POLL_INTERVAL_MS);
    }
  }
  const bridgeAck = () => ({
    pid: bridgeChild?.pid || 0,
    ready: bridgeReady,
    ...(bridgeReason ? { reason: bridgeReason } : {}),
    restarts: bridgeRestarts,
  });

  await writeAck(instanceDir, bootstrap, {
    ...ackBase(),
    hostVerified: true,
    bridge: bridgeAck(),
  });
  await writeState(instanceDir, {
    state: 'running',
    workerPid: process.pid,
    daemonPid,
    watcherPid: process.pid,
    bridgePid: bridgeChild?.pid || 0,
  });
  seenRequests.add(bootstrap.requestId);

  // Teardown order: release the workspace directory first, then the
  // authenticated daemon stop, and only the held handle kills the process
  // object after the stop deadline.
  const releaseWorkspace = async () => {
    if (!bootstrap.release) return;
    const args = ['run', bootstrap.release.module, '--release-disconnected',
      bootstrap.release.daemonStateDir];
    if (bootstrap.release.connectionFile) args.push(bootstrap.release.connectionFile);
    args.push(String(daemonPid));
    try {
      const child = spawn(bootstrap.release.execPath, args, { windowsHide: true, stdio: 'ignore' });
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* best effort */ }
          resolve();
        }, bootstrap.release.timeoutMs);
        child.once('error', () => { clearTimeout(timer); resolve(); });
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    } catch { /* release is best effort on teardown */ }
  };

  const teardown = async reason => {
    await writeState(instanceDir, { state: 'stopping', reason, daemonPid });
    if (bridgeChild && bridgeChild.exitCode === null) {
      try { bridgeChild.kill(); } catch { /* best effort */ }
    }
    await releaseWorkspace();
    if (daemonAlive()) {
      await requestDaemonStop(endpointFile, daemonPid).catch(() => {});
      const deadline = Date.now() + (stopping?.graceMs ?? DEFAULT_STOP_GRACE_MS);
      while (daemonAlive() && Date.now() < deadline) await sleep(POLL_INTERVAL_MS);
      if (daemonAlive()) {
        killDaemon();
        const killDeadline = Date.now() + 10000;
        while (daemonAlive() && Date.now() < killDeadline) await sleep(POLL_INTERVAL_MS);
      }
    }
    daemonHandle?.close();
    for (const handle of hostHandles.values()) handle?.close?.();
    await writeState(instanceDir, { state: 'exited', reason, daemonPid });
    await fs.rm(instanceDir, { recursive: true, force: true }).catch(() => {});
    process.exit(0);
  };

  for (;;) {
    if (!daemonAlive()) {
      await teardown(stopping !== null ? 'daemon_stopped' : 'daemon_exited');
    }
    const dirInfo = await lstatOrNull(instanceDir);
    if (!dirInfo || !dirInfo.isDirectory()) await teardown('abandoned');

    for (const request of await listRequests(instanceDir, REQUEST_FILE)) {
      if (seenRequests.has(request.requestId)) continue;
      seenRequests.add(request.requestId);
      if (request.expiresAt <= Date.now()) {
        await writeAck(instanceDir, request, { ...ackBase(), rejected: 'request_expired' });
      } else if (request.kind === 'adopt') {
        const hostOk = stopping === null && daemonAlive()
          && request.daemonPid === daemonPid && trackHost(request);
        if (hostOk) hostDeadAt.delete(request.hostPid);
        await writeAck(instanceDir, request, {
          ...ackBase(),
          hostVerified: hostOk,
          adopted: hostOk,
          bridge: bridgeAck(),
        });
      } else {
        await writeAck(instanceDir, request, { ...ackBase(), rejected: 'instance_busy' });
      }
    }

    for (const name of await fs.readdir(instanceDir).catch(() => [])) {
      if (!STOP_FILE.test(name) || seenStops.has(name)) continue;
      seenStops.add(name);
      const stop = validStopRequest(await readJSON(path.join(instanceDir, name)));
      if (!stop || stop.instanceId !== bootstrap.instanceId
          || stop.generation !== bootstrap.generation) continue;
      stopping = {
        requestId: stop.requestId,
        deadline: Date.now() + stop.graceMs,
        graceMs: stop.graceMs,
      };
      await writeAck(instanceDir, {
        requestId: stop.requestId,
        instanceId: bootstrap.instanceId,
        generation: bootstrap.generation,
      }, { ...ackBase(), stopAccepted: true });
    }

    if (stopping !== null) {
      // Teardown owns the release -> authenticated stop -> held-handle kill
      // order; the deadline only decides when that sequence begins.
      if (!daemonAlive() || Date.now() >= stopping.deadline) {
        await teardown('daemon_stopped');
      }
    }

    // A live host handle keeps the instance adoptable. Once every tracked
    // host has exited and the expiry deadline passes with no fresh adoption,
    // the worker expires the record through the supervisor lease path.
    if (stopping === null && daemonAlive() && Date.now() - startedAt > ORPHAN_GRACE_MS) {
      let liveHosts = 0;
      for (const [pid, handle] of hostHandles) {
        if (handle.hasExited()) {
          handle.close();
          hostHandles.delete(pid);
          hostDeadAt.set(pid, Date.now());
        } else {
          liveHosts += 1;
        }
      }
      if (liveHosts === 0 && hostDeadAt.size > 0) {
        const lastDeath = Math.max(...hostDeadAt.values());
        if (Date.now() - lastDeath > HOST_EXPIRY_GRACE_MS) {
          const saved = await readJSON(path.join(bootstrap.stateDir, 'native-menu-supervisor.json'));
          const target = handoffExpiryTarget(saved, {
            instanceId: bootstrap.instanceId,
            generation: bootstrap.generation,
            deadHosts: hostDeadAt,
            bootstrap,
          });
          if (!target) {
            await sleep(POLL_INTERVAL_MS);
            continue;
          }
          const expired = await expireBundledInstance({
            supervisorModule: bootstrap.supervisorModule,
            stateDir: bootstrap.stateDir,
            instanceId: bootstrap.instanceId,
            generation: bootstrap.generation,
            ...target,
          });
          if (expired?.expired !== true) {
            await sleep(1000);
          } else {
            await teardown('lease_expired');
          }
        }
      }
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

const argv = process.argv.slice(2);
const flag = argv.indexOf('--handoff-worker');
if (flag >= 0 && text(argv[flag + 1]) && path.isAbsolute(argv[flag + 1])) {
  await run(argv[flag + 1]).catch(() => process.exit(1));
}
