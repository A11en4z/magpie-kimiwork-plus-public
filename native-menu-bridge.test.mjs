// These exercise the stable loopback bridge against real listeners on
// loopback: a fake host answers the nonce challenge, no host leaves requests
// at 503, and a foreign port occupant is never handed the key.
// All ports, keys and payloads are synthetic.
import { test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_HOST_SERVICE,
  BRIDGE_RECORD_FILE,
  BRIDGE_SERVICE,
  TARGET_RECORD_FILE,
  createNativeMenuBridge,
  nativeMenuBridgeProof,
  publishNativeMenuBridgeTarget,
  unpublishNativeMenuBridgeTarget,
} from './native-menu-bridge.mjs';

const MODULE = fileURLToPath(new URL('./native-menu-bridge.mjs', import.meta.url));
const KEY = 'a'.repeat(64);
const OTHER_KEY = 'b'.repeat(64);
const bearer = { Authorization: 'Bearer ' + KEY };

function stateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-bridge-'));
  fs.writeFileSync(path.join(dir, 'native-menu-key'), KEY + '\n', { mode: 0o600 });
  return dir;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

// A stand-in for the adapter's host listener: it answers the nonce challenge
// and records every forwarded request for single-dispatch assertions.
function startHost({
  ready = true,
  pid = process.pid,
  validProof = true,
  service = BRIDGE_HOST_SERVICE,
  onRequest = null,
} = {}) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/v1/bridge/verify') {
      requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    }
    if (url.pathname === '/v1/bridge/verify' && req.method === 'GET') {
      const nonce = url.searchParams.get('nonce') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        service,
        nonce,
        proof: validProof ? nativeMenuBridgeProof(KEY, 'verify', nonce) : '0'.repeat(64),
        ready,
        pid,
      }));
      return;
    }
    if (onRequest) { onRequest(req, res); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return listen(server).then(port => ({
    port,
    requests,
    sockets,
    endpoint: `http://127.0.0.1:${port}/v1`,
    stop: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  }));
}

async function requestRaw(endpoint, pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    // endpoint already carries the /v1 base the daemon is configured with.
    const req = http.request(new URL(pathname, endpoint), { method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.once('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const body = (res) => JSON.parse(res.body || '{}');

test('the host connection deadline does not limit time to the first response byte', async () => {
  const dir = stateDir();
  const host = await startHost({ onRequest(_req, res) {
    setTimeout(() => res.end('delayed response'), 300);
  } });
  const bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20, upstreamConnectMs: 150 });
  try {
    const endpoint = await publishNativeMenuBridgeTarget(dir, { endpoint: host.endpoint, apiKey: KEY });
    const result = await requestRaw(endpoint, '/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: '{}',
    });
    expect(result.status).toBe(200);
    expect(result.body).toBe('delayed response');
    expect(host.requests.length).toBe(1);
  } finally {
    await bridge.close();
    await host.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bridge keeps its first port across worker runs', async () => {
  const dir = stateDir();
  try {
    const first = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    const record = JSON.parse(fs.readFileSync(path.join(dir, BRIDGE_RECORD_FILE), 'utf8'));
    expect(record.port).toBe(first.port);
    await first.close();
    const second = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    expect(second.port).toBe(first.port);
    expect(second.endpoint).toBe(first.endpoint);
    const updated = JSON.parse(fs.readFileSync(path.join(dir, BRIDGE_RECORD_FILE), 'utf8'));
    expect(updated.pid).toBe(process.pid);
    expect(updated.createdAt).toBe(record.createdAt);
    await second.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a second worker reports already_running on a live peer port', async () => {
  const dir = stateDir();
  try {
    const first = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    const second = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    expect(second.state).toBe('already_running');
    expect(second.port).toBe(first.port);
    await second.close();
    await first.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a foreign listener on the recorded port is refused, never replaced', async () => {
  const dir = stateDir();
  const foreign = http.createServer((req, res) => res.end('foreign'));
  try {
    const port = await listen(foreign);
    fs.writeFileSync(path.join(dir, BRIDGE_RECORD_FILE), JSON.stringify({
      schemaVersion: 1, service: BRIDGE_SERVICE, port, pid: 999999, createdAt: Date.now(),
    }));
    await expect(createNativeMenuBridge({ stateDir: dir, pollMs: 20 }))
      .rejects.toThrow('native_menu_bridge_port_blocked');
  } finally {
    foreign.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale bridge answering with a different key blocks the port', async () => {
  const dir = stateDir();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-bridge-other-'));
  fs.writeFileSync(path.join(other, 'native-menu-key'), OTHER_KEY + '\n', { mode: 0o600 });
  let first;
  try {
    first = await createNativeMenuBridge({ stateDir: other, pollMs: 20 });
    fs.writeFileSync(path.join(dir, BRIDGE_RECORD_FILE), JSON.stringify({
      schemaVersion: 1, service: BRIDGE_SERVICE, port: first.port, pid: 999999, createdAt: Date.now(),
    }));
    await expect(createNativeMenuBridge({ stateDir: dir, pollMs: 20 }))
      .rejects.toThrow('native_menu_bridge_port_blocked');
  } finally {
    await first?.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an invalid selection record stops the worker', async () => {
  const dir = stateDir();
  try {
    fs.writeFileSync(path.join(dir, BRIDGE_RECORD_FILE), '{"port":"nope"}');
    await expect(createNativeMenuBridge({ stateDir: dir, pollMs: 20 }))
      .rejects.toThrow('native_menu_bridge_record_invalid');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('authenticated requests with no published target end at a recognizable 503', async () => {
  const dir = stateDir();
  let bridge;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20, missingTargetWaitMs: 300 });
    const unauthorized = await requestRaw(bridge.endpoint, '/v1/models');
    expect(unauthorized.status).toBe(401);
    const started = Date.now();
    const response = await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer });
    expect(response.status).toBe(503);
    expect(body(response).error.code).toBe('native_menu_not_ready');
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    const other = await requestRaw(bridge.endpoint, '/other', { headers: bearer });
    expect(other.status).toBe(404);
  } finally {
    await bridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publish returns the stable endpoint and dispatch happens exactly once', async () => {
  const dir = stateDir();
  let bridge, host;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    host = await startHost();
    const endpoint = await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: host.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    expect(endpoint).toBe(bridge.endpoint);
    const listed = await requestRaw(endpoint, '/v1/models?tag=x', { headers: bearer });
    expect(listed.status).toBe(200);
    const asked = host.requests.filter(r => r.url === '/v1/models?tag=x');
    expect(asked.length).toBe(1);
    const completions = await requestRaw(endpoint, '/v1/chat/completions', {
      method: 'POST',
      headers: { ...bearer, 'Content-Type': 'application/json' },
      body: '{"model":"provider/main"}',
    });
    expect(completions.status).toBe(200);
    expect(host.requests.filter(r => r.url === '/v1/chat/completions').length).toBe(1);
  } finally {
    await bridge?.close();
    await host?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hop-by-hop headers are stripped, the client key and content-type pass', async () => {
  const dir = stateDir();
  let bridge, host;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    host = await startHost();
    await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: host.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    await requestRaw(bridge.endpoint, '/v1/chat/completions', {
      method: 'POST',
      headers: {
        ...bearer,
        'Content-Type': 'application/json',
        Connection: 'keep-alive, x-hop-drop',
        'x-hop-drop': 'drop-me',
        TE: 'trailers',
        'Keep-Alive': 'timeout=5',
      },
      body: '{}',
    });
    const seen = host.requests.find(r => r.url === '/v1/chat/completions');
    expect(seen.headers['x-hop-drop']).toBe(undefined);
    expect(seen.headers['keep-alive']).toBe(undefined);
    expect(seen.headers['te']).toBe(undefined);
    expect(seen.headers['authorization']).toBe('Bearer ' + KEY);
    expect(seen.headers['content-type']).toBe('application/json');
  } finally {
    await bridge?.close();
    await host?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fake listener without a valid proof is refused at publish', async () => {
  const dir = stateDir();
  let bridge, fake;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    fake = await startHost({ validProof: false });
    await expect(publishNativeMenuBridgeTarget(
      dir,
      { endpoint: fake.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 3000 },
    )).rejects.toThrow('native_menu_bridge_target_refused');
    const response = await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer });
    expect(response.status).toBe(503);
    expect(body(response).error.reason).toBe('target_refused');
    expect(fake.requests.length).toBe(0);
  } finally {
    await bridge?.close();
    await fake?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a host answering for a different pid is refused', async () => {
  const dir = stateDir();
  let bridge, host;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    host = await startHost({ pid: process.pid });
    await expect(publishNativeMenuBridgeTarget(
      dir,
      { endpoint: host.endpoint, apiKey: KEY, pid: process.ppid },
      { waitForWorkerMs: 3000 },
    )).rejects.toThrow('native_menu_bridge_target_refused');
  } finally {
    await bridge?.close();
    await host?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an absent listener keeps publish at target_unavailable and requests at 503', async () => {
  const dir = stateDir();
  let bridge, host;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    host = await startHost();
    const deadPort = host.port;
    await host.stop();
    await expect(publishNativeMenuBridgeTarget(
      dir,
      { endpoint: `http://127.0.0.1:${deadPort}/v1`, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 1500, pollMs: 50 },
    )).rejects.toThrow('native_menu_bridge_target_unavailable');
    const response = await requestRaw(bridge.endpoint, '/v1/models',
      { headers: bearer });
    expect(response.status).toBe(503);
  } finally {
    await bridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publish without a running worker reports unavailable', async () => {
  const dir = stateDir();
  try {
    await expect(publishNativeMenuBridgeTarget(
      dir,
      { endpoint: 'http://127.0.0.1:39991/v1', apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 400, pollMs: 50 },
    )).rejects.toThrow('native_menu_bridge_unavailable');
    // The target record still landed for the worker's next run.
    const record = JSON.parse(fs.readFileSync(path.join(dir, TARGET_RECORD_FILE), 'utf8'));
    expect(record.endpoint).toBe('http://127.0.0.1:39991/v1');
    expect(record.pid).toBe(process.pid);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unpublish and republish transition the same worker', async () => {
  const dir = stateDir();
  let bridge, first, second;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 30, missingTargetWaitMs: 250 });
    first = await startHost();
    await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: first.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    expect((await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer })).status).toBe(200);
    expect((await unpublishNativeMenuBridgeTarget(dir)).removed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer })).status).toBe(503);
    second = await startHost();
    const endpoint = await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: second.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    expect(endpoint).toBe(bridge.endpoint);
    expect((await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer })).status).toBe(200);
    expect(second.requests.length).toBe(1);
  } finally {
    await bridge?.close();
    await first?.stop();
    await second?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a dead pinned pid ends dispatch before any credential is sent', async () => {
  const dir = stateDir();
  let alive = true;
  let bridge, host;
  try {
    bridge = await createNativeMenuBridge({
      stateDir: dir,
      pollMs: 20,
      isAlive: pid => pid === process.pid ? alive : false,
    });
    host = await startHost();
    await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: host.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    expect((await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer })).status).toBe(200);
    alive = false;
    const response = await requestRaw(bridge.endpoint, '/v1/models', { headers: bearer });
    expect(response.status).toBe(503);
    expect(host.requests.length).toBe(1);
  } finally {
    await bridge?.close();
    await host?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('streaming responses pass through and client cancellation reaches upstream', async () => {
  const dir = stateDir();
  let bridge, host;
  let upstreamClosed;
  let upstreamSocket = null;
  const closed = new Promise(resolve => { upstreamClosed = resolve; });
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    host = await startHost({
      onRequest(req, res) {
        if (req.url === '/v1/chat/completions') {
          upstreamSocket = req.socket;
          req.once('close', upstreamClosed);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: one\n\n');
          const timer = setInterval(() => res.write('data: tick\n\n'), 20);
          req.once('close', () => clearInterval(timer));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      },
    });
    await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: host.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    const response = await fetch(new URL('/v1/chat/completions', bridge.endpoint), {
      method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(response.status).toBe(200);
    const reader = response.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('data: one');
    await reader.cancel();
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))]);
    expect(upstreamSocket.destroyed).toBe(true);
  } finally {
    await bridge?.close();
    await host?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a full streamed body arrives intact through the bridge', async () => {
  const dir = stateDir();
  let bridge, host;
  try {
    bridge = await createNativeMenuBridge({ stateDir: dir, pollMs: 20 });
    host = await startHost({
      onRequest(req, res) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let sent = 0;
        const timer = setInterval(() => {
          sent += 1;
          res.write(`data: chunk-${sent}\n\n`);
          if (sent === 25) {
            clearInterval(timer);
            res.end('data: [DONE]\n\n');
          }
        }, 5);
      },
    });
    await publishNativeMenuBridgeTarget(
      dir,
      { endpoint: host.endpoint, apiKey: KEY, pid: process.pid },
      { waitForWorkerMs: 4000 },
    );
    const response = await fetch(new URL('/v1/chat/completions', bridge.endpoint), {
      method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: '{}',
    });
    const text = await response.text();
    for (let index = 1; index <= 25; index += 1) {
      expect(text).toContain(`chunk-${index}`);
    }
    expect(text).toContain('[DONE]');
  } finally {
    await bridge?.close();
    await host?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publish input validation refuses mismatched keys and bad endpoints', async () => {
  const dir = stateDir();
  try {
    await expect(publishNativeMenuBridgeTarget(dir, {
      endpoint: 'http://127.0.0.1:39991/v1', apiKey: OTHER_KEY, pid: process.pid,
    })).rejects.toThrow('native_menu_bridge_key_mismatch');
    await expect(publishNativeMenuBridgeTarget(dir, {
      endpoint: 'http://localhost:39991/v1', apiKey: KEY, pid: process.pid,
    })).rejects.toThrow('native_menu_bridge_target_invalid');
    await expect(publishNativeMenuBridgeTarget(dir, {
      endpoint: 'http://192.168.1.1:80/v1', apiKey: KEY, pid: process.pid,
    })).rejects.toThrow('native_menu_bridge_target_invalid');
    await expect(publishNativeMenuBridgeTarget(dir, {
      endpoint: 'http://127.0.0.1:39991/v1', apiKey: KEY, pid: -1,
    })).rejects.toThrow('native_menu_bridge_target_invalid');
    await expect(unpublishNativeMenuBridgeTarget(dir)).resolves.toEqual({ removed: false });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the worker CLI runs standalone and reports port blockers', async () => {
  const dir = stateDir();
  const run = () => new Promise(resolve => {
    const child = spawn(process.execPath, [MODULE, '--bridge-worker', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => resolve({ code, stdout, stderr, child }));
  });
  const keep = () => {
    const child = spawn(process.execPath, [MODULE, '--bridge-worker', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise(resolve => {
      let stdout = '';
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.includes('\n')) resolve({ child, first: JSON.parse(stdout.trim().split('\n')[0]) });
      });
    });
  };
  let worker;
  let squatter;
  try {
    worker = await keep();
    expect(worker.first.event).toBe('ready');
    expect(worker.first.state).toBe('native_menu_bridge_ready');
    const duplicate = await run();
    expect(duplicate.code).toBe(0);
    const announcement = JSON.parse(duplicate.stdout.trim());
    expect(announcement.ready).toBe(true);
    expect(announcement.state).toBe('native_menu_bridge_already_running');
    const port = JSON.parse(fs.readFileSync(path.join(dir, BRIDGE_RECORD_FILE), 'utf8')).port;
    worker.child.kill();
    await new Promise(resolve => setTimeout(resolve, 300));
    // A foreign listener now holds the recorded port. The next worker must
    // refuse it instead of replacing the occupant or handing it the key.
    squatter = http.createServer((req, res) => res.end('foreign'));
    await new Promise(resolve => squatter.listen(port, '127.0.0.1', resolve));
    const again = await run();
    expect(again.code).toBe(1);
    expect(again.stdout).toContain('port_in_use');
    expect(again.stdout).toContain('native_menu_bridge_port_blocked');
  } finally {
    worker?.child.kill();
    squatter?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
