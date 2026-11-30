// The bundled gateway daemon needs one loopback endpoint that survives the
// shared plugin host. This worker keeps the first port it ever claimed for the
// plugin state directory and relays each authenticated request to whichever
// host listener proves its identity for the current publish record. The API
// key is never sent to an unverified port: the host answers a nonce with an
// HMAC proof, and only then does the bridge forward client credentials.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processExists } from './proc.mjs';

export const BRIDGE_RECORD_FILE = 'native-menu-bridge.json';
export const TARGET_RECORD_FILE = 'native-menu-target.json';
export const API_KEY_FILE = 'native-menu-key';
export const BRIDGE_SERVICE = 'kimi-native-menu-bridge';
export const BRIDGE_HOST_SERVICE = 'kimi-native-menu-host';
export const BRIDGE_HEALTH_PATH = '/bridge/health';
// The host listener answers GET {base}/bridge/verify?nonce=<hex> with
// {service: BRIDGE_HOST_SERVICE, nonce, proof, ready, pid} where
// proof = nativeMenuBridgeProof(apiKey, 'verify', nonce). The publisher pins
// its own pid so a replaced listener can never receive the key: dispatch only
// happens while that exact process stays alive.
export const BRIDGE_VERIFY_PATH = '/v1/bridge/verify';

const MAX_RECORD_BYTES = 16 * 1024;
const MAX_VERIFY_BYTES = 64 * 1024;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
]);
const DEFAULT_POLL_MS = 250;
const DEFAULT_VERIFY_TIMEOUT_MS = 4000;
const DEFAULT_MISSING_TARGET_WAIT_MS = 2000;
const DEFAULT_UPSTREAM_CONNECT_MS = 10000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300000;
const DEFAULT_PUBLISH_WAIT_MS = 9000;
const BRIDGE_KEY_USAGE = 'kimi-native-menu-bridge';

const fail = code => Object.assign(new Error(code), { code });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The host computes the same digest from its own copy of the key. Proofs are
// scoped so a health signature cannot be replayed as a verify signature.
export function nativeMenuBridgeProof(apiKey, scope, nonce) {
  return createHmac('sha256', apiKey).update(`${BRIDGE_KEY_USAGE}:${scope}:${nonce}`).digest('hex');
}

function sameProof(actual, expected) {
  const left = Buffer.from(typeof actual === 'string' ? actual : '');
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authenticated(actual, key) {
  if (!key || typeof key !== 'string') return false;
  const left = Buffer.from(actual || '');
  const right = Buffer.from('Bearer ' + key);
  return left.length === right.length && timingSafeEqual(left, right);
}

function validPort(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 65535;
}

// Endpoints stay inside the loopback /v1 surface the companion already pins.
function normalizeEndpoint(value, code = 'native_menu_bridge_endpoint_invalid') {
  const raw = typeof value === 'string' ? value.trim() : '';
  let parsed;
  try { parsed = new URL(raw); }
  catch { throw fail(code); }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !validPort(Number(parsed.port))
      || parsed.username || parsed.password || parsed.search || parsed.hash
      || parsed.pathname !== '/v1' && parsed.pathname !== '/v1/') {
    throw fail(code);
  }
  return `http://127.0.0.1:${parsed.port}/v1`;
}

async function readApiKey(file) {
  let before;
  try { before = await fs.lstat(file); }
  catch (error) {
    if (error?.code === 'ENOENT') throw fail('native_menu_key_missing');
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) throw fail('native_menu_key_invalid');
  const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 64 || stat.size > 65
        || before.dev !== stat.dev || before.ino !== stat.ino) {
      throw fail('native_menu_key_invalid');
    }
    const value = await handle.readFile('utf8');
    const normalized = value.endsWith('\n') ? value.slice(0, -1) : value;
    if (!/^[a-f0-9]{64}$/i.test(normalized)) throw fail('native_menu_key_invalid');
    return normalized.toLowerCase();
  } finally {
    await handle.close();
  }
}

async function readSecureJSON(file, maxBytes = MAX_RECORD_BYTES) {
  let info;
  try { info = await fs.lstat(file); }
  catch (error) {
    if (error?.code === 'ENOENT') return { missing: true, value: null };
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw fail('native_menu_bridge_file_invalid');
  }
  const raw = await fs.readFile(file, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw fail('native_menu_bridge_file_invalid');
  try { return { missing: false, value: JSON.parse(raw) }; }
  catch { throw fail('native_menu_bridge_file_invalid'); }
}

async function atomicJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8', flag: 'wx', mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

function validBridgeRecord(value) {
  if (!isObject(value) || value.schemaVersion !== 1 || value.service !== BRIDGE_SERVICE
      || !validPort(value.port) || !Number.isSafeInteger(value.pid) || value.pid <= 0
      || !Number.isSafeInteger(value.createdAt) || value.createdAt <= 0) {
    throw fail('native_menu_bridge_record_invalid');
  }
  return { port: value.port, pid: value.pid, createdAt: value.createdAt };
}

function validTargetRecord(value) {
  if (!isObject(value) || value.schemaVersion !== 1 || value.service !== BRIDGE_HOST_SERVICE
      || !Number.isSafeInteger(value.updatedAt) || value.updatedAt <= 0) {
    return null;
  }
  let endpoint;
  try { endpoint = normalizeEndpoint(value.endpoint); }
  catch { return null; }
  // Without a pinned pid a squatter could replace the verified listener while
  // its victim keeps running; every published target must name its host.
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0) return null;
  return { endpoint, pid: value.pid, updatedAt: value.updatedAt };
}

async function readBoundedJSON(response, limit) {
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await Promise.resolve(response.body?.cancel?.()).catch(() => {});
    throw fail('native_menu_bridge_response_invalid');
  }
  const raw = await response.text();
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > limit) {
    throw fail('native_menu_bridge_response_invalid');
  }
  try { return raw.trim() ? JSON.parse(raw) : {}; }
  catch { throw fail('native_menu_bridge_response_invalid'); }
}

function requestError(error, aborted, code) {
  if (aborted) return fail('native_menu_bridge_request_timeout');
  return typeof error?.code === 'string' && error.code === 'native_menu_bridge_response_invalid'
    ? error : fail(code);
}

// One bounded loopback JSON GET with no credentials on the wire.
async function probeJSON(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
      proxy: '',
    });
    const payload = await readBoundedJSON(response, MAX_VERIFY_BYTES);
    return { status: response.status, payload };
  } catch (error) {
    throw requestError(error, controller.signal.aborted, 'native_menu_bridge_unreachable');
  } finally {
    clearTimeout(timer);
  }
}

// A port occupant that echoes a valid proof for our key is a live peer of this
// worker. Anything else answering HTTP on the recorded port is foreign.
async function probeBridgePort(fetchImpl, port, apiKey, timeoutMs) {
  const base = `http://127.0.0.1:${port}`;
  let health;
  try { health = await probeJSON(fetchImpl, `${base}${BRIDGE_HEALTH_PATH}`, timeoutMs); }
  catch (error) {
    if (error?.code === 'native_menu_bridge_unreachable'
        || error?.code === 'native_menu_bridge_request_timeout') return { occupant: 'free' };
    return { occupant: 'foreign' };
  }
  if (health.status < 200 || health.status >= 300
      || health.payload?.service !== BRIDGE_SERVICE) {
    return { occupant: 'foreign' };
  }
  const nonce = randomBytes(16).toString('hex');
  const proof = nativeMenuBridgeProof(apiKey, 'health', nonce);
  let detailed;
  try {
    detailed = await probeJSON(
      fetchImpl,
      `${base}${BRIDGE_HEALTH_PATH}?nonce=${nonce}&proof=${proof}`,
      timeoutMs,
    );
  } catch { return { occupant: 'foreign' }; }
  if (detailed.status === 401) return { occupant: 'stale' };
  if (detailed.status < 200 || detailed.status >= 300
      || detailed.payload?.service !== BRIDGE_SERVICE
      || detailed.payload?.nonce !== nonce
      || !sameProof(detailed.payload?.proof, nativeMenuBridgeProof(apiKey, 'health-ack', nonce))
      || !Number.isSafeInteger(detailed.payload?.pid) || detailed.payload.pid <= 0) {
    return { occupant: 'foreign' };
  }
  return { occupant: 'peer', pid: detailed.payload.pid };
}

// The host proves it holds the key instead of receiving it. pid pins the
// listener to the publisher when the publisher chose to assert one.
async function verifyTargetHost(fetchImpl, record, apiKey, timeoutMs, isAlive) {
  const nonce = randomBytes(16).toString('hex');
  let result;
  try {
    result = await probeJSON(fetchImpl, `${record.endpoint}/bridge/verify?nonce=${nonce}`, timeoutMs);
  } catch (error) {
    return {
      state: error?.code === 'native_menu_bridge_response_invalid' ? 'refused' : 'unreachable',
      reason: error?.code,
    };
  }
  if (result.status === 401 || result.status === 403) return { state: 'refused', reason: 'auth' };
  if (result.status < 200 || result.status >= 300) return { state: 'unreachable', reason: 'status' };
  const payload = result.payload;
  if (payload?.service !== BRIDGE_HOST_SERVICE || payload.nonce !== nonce
      || !sameProof(payload?.proof, nativeMenuBridgeProof(apiKey, 'verify', nonce))
      || !Number.isSafeInteger(payload?.pid) || payload.pid <= 0) {
    return { state: 'refused', reason: 'identity' };
  }
      if (payload.pid !== record.pid) return { state: 'refused', reason: 'pid' };
  if (!isAlive(payload.pid)) return { state: 'refused', reason: 'pid_dead' };
  if (payload.ready !== true) return { state: 'waiting', pid: payload.pid };
  return { state: 'ready', pid: payload.pid };
}

function filterRequestHeaders(input) {
  const stripped = new Set();
  for (const value of String(input.connection || '').split(',')) {
    const name = value.trim().toLowerCase();
    if (name) stripped.add(name);
  }
  const headers = {};
  for (const [name, value] of Object.entries(input)) {
    const lowered = name.toLowerCase();
    if (HOP_BY_HOP.has(lowered) || stripped.has(lowered)) continue;
    if (value === undefined) continue;
    headers[name] = value;
  }
  return headers;
}

function filterResponseHeaders(input) {
  const headers = {};
  for (const [name, value] of Object.entries(input)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    if (value === undefined) continue;
    headers[name] = value;
  }
  headers['Cache-Control'] = 'no-store';
  headers['X-Accel-Buffering'] = 'no';
  return headers;
}

export async function createNativeMenuBridge({
  stateDir,
  fetchImpl = globalThis.fetch,
  isAlive = processExists,
  pollMs = DEFAULT_POLL_MS,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  missingTargetWaitMs = DEFAULT_MISSING_TARGET_WAIT_MS,
  upstreamConnectMs = DEFAULT_UPSTREAM_CONNECT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw fail('native_menu_bridge_state_dir_invalid');
  const recordFile = path.join(stateDir, BRIDGE_RECORD_FILE);
  const targetFile = path.join(stateDir, TARGET_RECORD_FILE);
  const keyFile = path.join(stateDir, API_KEY_FILE);
  let apiKeyValue = await readApiKey(keyFile);
  let keyStamp = null;

  async function apiKey() {
    let info;
    try { info = await fs.lstat(keyFile); }
    catch { info = null; }
    const stamp = info && `${info.mtimeMs}:${info.size}`;
    if (stamp !== keyStamp) {
      apiKeyValue = await readApiKey(keyFile);
      keyStamp = stamp;
    }
    return apiKeyValue;
  }

  // Readiness lives in the host, not in the record: the adapter can hold its
  // selection across disabled/empty transients without rewriting the file.
  // Every refresh therefore challenges the listener again; dispatch never
  // trusts a previously verified identity.
  let targetStamp = '';
  let targetView = { state: 'absent' };
  let verifying = null;

  async function refreshTarget(timeoutMs = verifyTimeoutMs) {
    if (verifying) return verifying;
    verifying = (async () => {
      let loaded;
      try { loaded = await readSecureJSON(targetFile); }
      catch { loaded = { missing: true, value: null }; }
      if (loaded.missing) {
        targetStamp = '';
        targetView = { state: 'absent' };
        return targetView;
      }
      const record = validTargetRecord(loaded.value);
      if (!record) {
        targetStamp = '';
        targetView = { state: 'absent' };
        return targetView;
      }
      targetStamp = JSON.stringify(loaded.value);
      const result = await verifyTargetHost(fetchImpl, record, await apiKey(), timeoutMs, isAlive);
      targetView = { ...result, endpoint: record.endpoint, pid: result.pid };
      return targetView;
    })().finally(() => { verifying = null; });
    return verifying;
  }

  function invalidTarget() {
    targetStamp = '';
    targetView = { state: 'absent' };
  }

  // Port selection is retained, never renegotiated: a missing record starts a
  // fresh claim, an existing record binds the same port again, and an occupied
  // port is only acceptable when a live peer of this worker answers there.
  async function claimPort() {
    const loaded = await readSecureJSON(recordFile).catch(error => {
      if (error?.code === 'native_menu_bridge_file_invalid') {
        throw fail('native_menu_bridge_record_invalid');
      }
      throw error;
    });
    let record = null;
    if (!loaded.missing) record = validBridgeRecord(loaded.value);
    if (record) {
      const occupant = await probeBridgePort(fetchImpl, record.port, apiKeyValue, verifyTimeoutMs);
      // A proofed peer already serves the stable port; this run is redundant.
      if (occupant.occupant === 'peer') return { port: record.port, alreadyRunning: true };
      if (occupant.occupant !== 'free') throw fail('native_menu_bridge_port_blocked');
      const server = await bind(record.port);
      await atomicJSON(recordFile, {
        schemaVersion: 1, service: BRIDGE_SERVICE, port: record.port,
        pid: process.pid, createdAt: record.createdAt, updatedAt: now(),
      });
      return { port: record.port, server };
    }
    const server = await bind(0);
    const port = server.address().port;
    await atomicJSON(recordFile, {
      schemaVersion: 1, service: BRIDGE_SERVICE, port,
      pid: process.pid, createdAt: now(), updatedAt: now(),
    });
    return { port, server };
  }

  function listen(server, port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(server);
      });
    });
  }

  async function bind(port) {
    const candidate = http.createServer((req, res) => { void route(req, res); });
    candidate.requestTimeout = requestTimeoutMs;
    candidate.headersTimeout = 15000;
    try { await listen(candidate, port); }
    catch (error) {
      if (error?.code === 'EADDRINUSE' || error?.code === 'EACCES') {
        throw fail('native_menu_bridge_port_blocked');
      }
      throw error;
    }
    return candidate;
  }

  function healthPayload(detailed) {
    const base = { service: BRIDGE_SERVICE, state: 'ready', pid: process.pid };
    if (!detailed) return base;
    return { ...base, target: { state: targetView.state, endpoint: targetView.endpoint || '', pid: targetView.pid || 0 } };
  }

  async function health(req, res, url) {
    const nonce = url.searchParams.get('nonce');
    const proof = url.searchParams.get('proof');
    if (nonce === null && proof === null) {
      return respond(res, 200, healthPayload(false));
    }
    const key = await apiKey();
    if (!nonce || !/^[a-f0-9]{32}$/i.test(nonce) || typeof proof !== 'string'
        || !sameProof(proof, nativeMenuBridgeProof(key, 'health', nonce))) {
      return respond(res, 401, { error: { type: 'kimi_adapter_error', code: 'unauthorized', message: 'unauthorized' } });
    }
    respond(res, 200, {
      ...healthPayload(true),
      nonce,
      proof: nativeMenuBridgeProof(key, 'health-ack', nonce),
    });
  }

  function respond(res, status, payload) {
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    }
    res.end(JSON.stringify(payload));
  }

  function error(res, status, code, reason) {
    respond(res, status, {
      error: {
        type: 'kimi_adapter_error', code, message: code,
        ...(reason ? { reason } : {}),
      },
    });
  }

  // Dispatch-time freshness: challenge the host, then wait briefly for a
  // ready answer before giving the caller the recognizable 503.
  async function readyTarget() {
    const deadline = now() + missingTargetWaitMs;
    for (;;) {
      const view = await refreshTarget(Math.min(verifyTimeoutMs, Math.max(500, deadline - now())));
      if (view.state === 'ready') return view;
      if (now() >= deadline) return null;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - now()))));
    }
  }

  async function forward(req, res) {
    const key = await apiKey();
    if (!authenticated(req.headers.authorization, key)) { error(res, 401, 'unauthorized'); return; }
    if (req.headers.origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'none')) {
      error(res, 403, 'browser_request_refused'); return;
    }
    const target = await readyTarget();
    if (!target || res.writableEnded || res.destroyed) {
      if (!res.destroyed && !res.writableEnded) {
        error(res, 503, 'native_menu_not_ready',
          targetView.state === 'refused' ? 'target_refused' : 'no_ready_target');
      }
      return;
    }
    // The verified identity is the pinned process, not the port. If it died
    // between challenge and dispatch nothing receives the key.
    if (!isAlive(target.pid)) {
      invalidTarget();
      error(res, 503, 'native_menu_not_ready', 'target_pid_dead');
      return;
    }
    // Dispatch once against the verified listener. There is no replay: when
    // the upstream connection fails the request ends and the next caller
    // re-verifies instead of reusing a dead identity.
    const upstream = http.request(target.endpoint + req.url.slice(3), {
      method: req.method,
      headers: filterRequestHeaders(req.headers),
      agent,
    });
    let settled = false;
    const connectionTimer = setTimeout(() => {
      upstream.destroy(fail('native_menu_bridge_upstream_timeout'));
    }, upstreamConnectMs);
    const connected = () => clearTimeout(connectionTimer);
    upstream.once('socket', socket => {
      if (socket.connecting) socket.once('connect', connected);
      else connected();
    });
    upstream.once('close', connected);
    const abandon = () => { if (!upstream.destroyed) upstream.destroy(); };
    // Only 'aborted' on the incoming request means the client went away; its
    // 'close' already fires when a bodyless request finishes being read.
    req.once('aborted', abandon);
    res.once('close', () => { if (!res.writableEnded) abandon(); });
    upstream.once('response', response => {
      connected();
      settled = true;
      res.writeHead(response.statusCode, filterResponseHeaders(response.headers));
      res.flushHeaders();
      res.once('close', () => { if (!res.writableEnded && !response.destroyed) response.destroy(); });
      response.once('error', () => { if (!res.destroyed) res.destroy(); });
      response.pipe(res);
    });
    upstream.once('error', () => {
      invalidTarget();
      if (settled || res.destroyed || res.writableEnded) {
        if (!res.destroyed && !res.writableEnded) res.destroy();
        return;
      }
      error(res, 502, 'upstream_connection_failed');
    });
    req.once('error', abandon);
    req.pipe(upstream);
  }

  async function route(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch { error(res, 404, 'not_found'); return; }
    if (url.pathname === BRIDGE_HEALTH_PATH && req.method === 'GET') {
      try { await health(req, res, url); }
      catch { if (!res.headersSent) error(res, 503, 'native_menu_not_ready'); }
      return;
    }
    if (!url.pathname.startsWith('/v1/')) { error(res, 404, 'not_found'); return; }
    if (!['GET', 'POST', 'DELETE', 'PUT', 'PATCH'].includes(req.method)) {
      error(res, 404, 'not_found'); return;
    }
    try { await forward(req, res); }
    catch { if (!res.headersSent && !res.destroyed) error(res, 503, 'native_menu_not_ready'); }
  }

  const agent = new http.Agent({ keepAlive: true });
  const claimed = await claimPort();
  const endpoint = `http://127.0.0.1:${claimed.port}/v1`;
  if (claimed.alreadyRunning) {
    agent.destroy();
    return { state: 'already_running', endpoint, port: claimed.port, async close() {} };
  }
  const server = claimed.server;
  const poll = setInterval(() => { void refreshTarget().catch(() => {}); }, pollMs);
  poll.unref?.();
  void refreshTarget().catch(() => {});
  let closed = false;
  return {
    state: 'ready',
    endpoint,
    port: claimed.port,
    target: () => ({ ...targetView }),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      agent.destroy();
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// The publisher writes the target record for the worker to pick up, then
// watches the worker's proof-gated health until the host is verified.
export async function publishNativeMenuBridgeTarget(stateDir, {
  endpoint,
  apiKey,
  pid = process.pid,
} = {}, {
  fetchImpl = globalThis.fetch,
  waitForWorkerMs = DEFAULT_PUBLISH_WAIT_MS,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  pollMs = 100,
  now = () => Date.now(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw fail('native_menu_bridge_state_dir_invalid');
  const normalized = normalizeEndpoint(endpoint, 'native_menu_bridge_target_invalid');
  // The pid pin is what keeps the client key out of a process that replaced
  // the verified listener; publishing without one is not supported.
  if (!Number.isSafeInteger(pid) || pid <= 0) throw fail('native_menu_bridge_target_invalid');
  const keyFile = path.join(stateDir, API_KEY_FILE);
  const key = await readApiKey(keyFile);
  if (typeof apiKey !== 'string' || apiKey !== key) throw fail('native_menu_bridge_key_mismatch');
  const recordFile = path.join(stateDir, BRIDGE_RECORD_FILE);
  const targetFile = path.join(stateDir, TARGET_RECORD_FILE);
  const targetRecord = {
    schemaVersion: 1,
    service: BRIDGE_HOST_SERVICE,
    endpoint: normalized,
    pid,
    updatedAt: now(),
  };
  await atomicJSON(targetFile, targetRecord);

  const deadline = now() + waitForWorkerMs;
  let bridgeSeen = false;
  for (;;) {
    let port = null;
    let loaded;
    try { loaded = await readSecureJSON(recordFile); }
    catch { throw fail('native_menu_bridge_record_invalid'); }
    if (!loaded.missing) port = validBridgeRecord(loaded.value).port;
    if (port !== null) {
      const base = `http://127.0.0.1:${port}`;
      const nonce = randomBytes(16).toString('hex');
      let health = null;
      let healthError = null;
      try {
        health = await probeJSON(
          fetchImpl,
          `${base}${BRIDGE_HEALTH_PATH}?nonce=${nonce}&proof=${nativeMenuBridgeProof(key, 'health', nonce)}`,
          verifyTimeoutMs,
        );
      } catch (error) { healthError = error; }
      if (health === null) {
        // A reachable non-bridge answer on the recorded port is a foreign
        // occupant; silence means the worker has not bound yet.
        if (healthError?.code === 'native_menu_bridge_response_invalid') {
          throw fail('native_menu_bridge_port_blocked');
        }
      } else if (health.status === 401) {
        // A bridge answers the health route but rejects our key: a stale peer
        // from another state or a squatting copy.
        throw fail('native_menu_bridge_port_blocked');
      } else if (health.status !== 200 || health.payload?.service !== BRIDGE_SERVICE) {
        throw fail('native_menu_bridge_port_blocked');
      } else {
        bridgeSeen = true;
        const ack = health.payload;
        if (ack.nonce !== nonce
            || !sameProof(ack.proof, nativeMenuBridgeProof(key, 'health-ack', nonce))) {
          throw fail('native_menu_bridge_port_blocked');
        }
        const target = ack.target || {};
        if (target.state === 'ready' && target.endpoint === normalized) {
          return `http://127.0.0.1:${port}/v1`;
        }
        if (target.state === 'refused') throw fail('native_menu_bridge_target_refused');
      }
    }
    if (now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw fail(bridgeSeen ? 'native_menu_bridge_target_unavailable' : 'native_menu_bridge_unavailable');
}

export async function unpublishNativeMenuBridgeTarget(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) throw fail('native_menu_bridge_state_dir_invalid');
  const targetFile = path.join(stateDir, TARGET_RECORD_FILE);
  try {
    await fs.unlink(targetFile);
    return { removed: true };
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false };
    throw error;
  }
}

const isMain = import.meta.main === true
  || (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));

if (isMain && process.argv[2] === '--bridge-worker') {
  const stateDir = process.argv[3];
  if (!stateDir) {
    process.stdout.write('{"event":"failed","code":"native_menu_bridge_state_dir_invalid"}\n');
    process.exitCode = 1;
  } else {
    try {
      const bridge = await createNativeMenuBridge({ stateDir });
      process.stdout.write(`${JSON.stringify({
        event: 'ready', ready: true,
        state: bridge.state === 'already_running'
          ? 'native_menu_bridge_already_running' : 'native_menu_bridge_ready',
        endpoint: bridge.endpoint, pid: process.pid,
      })}\n`);
      if (bridge.state === 'already_running') await bridge.close();
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'native_menu_bridge_failed';
      // The supervisor greps for a recognizable port-conflict wording.
      const event = code === 'native_menu_bridge_port_blocked' ? 'port_in_use' : 'failed';
      process.stdout.write(`${JSON.stringify({ event, code })}\n`);
      process.exitCode = 1;
    }
  }
}
