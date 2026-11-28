import { test, expect } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNativeMenuLegacyGuard,
  NATIVE_MENU_LEGACY_ERROR,
} from './native-menu-legacy.mjs';
import {
  NATIVE_MENU_ENDPOINT_FILE,
  NATIVE_MENU_OWNERSHIP_FILE,
} from './native-menu-companion.mjs';

const KEY = 'a'.repeat(64);
const FINGERPRINT = 'b'.repeat(64);
const ENDPOINT = {
  url: 'http://127.0.0.1:45123',
  key: KEY,
  pid: 4321,
  version: '1.1.17',
  buildId: '1.1.17-test',
};
const OWNERSHIP = {
  schemaVersion: 1,
  connectionId: 'magpie-native-menu',
  connectionFingerprint: FINGERPRINT,
  models: [{
    id: 'kimi-magpie-0123456789abcdef01234567',
    fingerprint: FINGERPRINT,
  }],
};

async function fixture(run, {
  ownership = null,
  endpoint = null,
  platform = 'win32',
  localAppData = null,
  status = null,
  release = async () => ({ released: true, autoTakeover: false }),
  processFound = true,
  processPath = null,
  scannedProcess = null,
  processScanKnown = true,
  endpointReachable = false,
  installationPresent = true,
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-kimi-legacy-'));
  const appData = path.join(root, 'Roaming');
  const local = localAppData || path.join(root, 'Local');
  const stateDir = path.join(appData, 'kimi-work-plus');
  const installRoot = path.join(local, 'Programs', 'Kimi Work+');
  await fs.mkdir(stateDir, { recursive: true });
  if (installationPresent) {
    await fs.mkdir(installRoot, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(installRoot, 'gateway-daemon.exe'), 'synthetic daemon'),
      fs.writeFile(path.join(installRoot, 'KimiWorkPlus.exe'), 'synthetic app'),
    ]);
  }
  if (ownership !== undefined && ownership !== null) {
    await fs.writeFile(
      path.join(stateDir, NATIVE_MENU_OWNERSHIP_FILE),
      JSON.stringify(ownership),
    );
  }
  if (endpoint !== undefined && endpoint !== null) {
    await fs.writeFile(
      path.join(stateDir, NATIVE_MENU_ENDPOINT_FILE),
      JSON.stringify(endpoint),
    );
  }

  const calls = [];
  const files = {
    ownershipFile: path.join(stateDir, NATIVE_MENU_OWNERSHIP_FILE),
    endpointFile: path.join(stateDir, NATIVE_MENU_ENDPOINT_FILE),
  };
  const companion = {
    async readStatus() {
      calls.push('read-status');
      if (status instanceof Error) throw status;
      return {
        endpoint: ENDPOINT,
        autoTakeover: false,
        sync: 'idle',
        guards: { endpointTrusted: true, authVerified: true },
        ...status,
        ownership: status?.ownership || {
          state: ownership === null ? 'missing' : 'present',
        },
      };
    },
    async release() {
      calls.push('release');
      return typeof release === 'function' ? release(calls, files) : release;
    },
  };
  const env = {
    APPDATA: appData,
    LOCALAPPDATA: local,
    ProgramFiles: path.join(root, 'ProgramFiles'),
    'ProgramFiles(x86)': path.join(root, 'ProgramFilesX86'),
  };
  const guard = createNativeMenuLegacyGuard({
    env,
    platform,
    companion,
    timeoutMs: 100,
    inspectProcess: async pid => ({
      known: true,
      found: processFound && pid === ENDPOINT.pid,
      path: processPath || path.join(installRoot, 'gateway-daemon.exe'),
      commandLine: '',
    }),
    findLegacyProcesses: async () => ({
      known: processScanKnown,
      processes: scannedProcess ? [scannedProcess] : [],
    }),
    probeEndpoint: async () => endpointReachable,
  });
  try {
    await run({
      guard,
      calls,
      stateDir,
      appData,
      local,
      installRoot,
      ownershipFile: path.join(stateDir, NATIVE_MENU_OWNERSHIP_FILE),
      endpointFile: path.join(stateDir, NATIVE_MENU_ENDPOINT_FILE),
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('fresh state needs no legacy daemon or companion work', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-kimi-legacy-empty-'));
  const calls = [];
  try {
    const guard = createNativeMenuLegacyGuard({
      env: { APPDATA: path.join(root, 'Roaming') },
      companion: {
        async release() { calls.push('release'); },
        async readStatus() { calls.push('read-status'); },
      },
      inspectProcess: async () => { throw new Error('must not inspect'); },
      findLegacyProcesses: async () => { throw new Error('must not scan'); },
      probeEndpoint: async () => { throw new Error('must not probe'); },
      inspectInstallation: async () => { throw new Error('must not inspect install'); },
    });
    const result = await guard.prepare();
    expect(result.allowed).toBe(true);
    expect(result.state).toBe('absent');
    expect(calls).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a verified owned live daemon is released once and leaves activation unblocked', async () => {
  await fixture(async ({ guard, calls, ownershipFile }) => {
    const [first, second] = await Promise.all([guard.prepare(), guard.prepare()]);
    expect(first.allowed).toBe(true);
    expect(second).toBe(first);
    expect(first.state).toBe('released');
    expect(first.released).toBe(true);
    expect(first.autoTakeover).toBe(false);
    expect(calls).toEqual(['read-status', 'release']);
    expect(await fs.readFile(ownershipFile, 'utf8')).toContain('magpie-native-menu');
  }, { ownership: OWNERSHIP, endpoint: ENDPOINT });
});

test('activation rejects a live foreign auto takeover without an ownership manifest', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE,
    });
    expect(calls).toEqual(['read-status']);
  }, {
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: true,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
    },
  });
});

test('cleanupOnly preserves a live foreign takeover without trying to release it', async () => {
  await fixture(async ({ guard, calls }) => {
    const result = await guard.prepare({ cleanupOnly: true });
    expect(result.allowed).toBe(true);
    expect(result.state).toBe('live_preserved');
    expect(result.autoTakeover).toBe(true);
    expect(result.caveats).toContain('legacy_foreign_takeover_preserved');
    expect(calls).toEqual(['read-status']);
  }, {
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: true,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
    },
  });
});

test('cleanupOnly releases positively owned rows even when a foreign takeover remains live', async () => {
  await fixture(async ({ guard, calls }) => {
    const result = await guard.prepare({ cleanupOnly: true });
    expect(result.allowed).toBe(true);
    expect(result.state).toBe('released');
    expect(result.released).toBe(true);
    expect(result.autoTakeover).toBe(true);
    expect(result.caveats).toContain('legacy_foreign_takeover_preserved');
    expect(calls).toEqual(['read-status', 'release']);
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: true,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
    },
    release: async () => ({ released: true, autoTakeover: true }),
  });
});

test('activation reports an active takeover after the owned release', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE,
    });
    expect(calls).toEqual(['read-status', 'release']);
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: true,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
    },
    release: async () => ({ released: true, autoTakeover: true }),
  });
});

test('an endpoint that appears live but cannot be authenticated blocks before release', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED,
    });
    expect(calls).toEqual(['read-status']);
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    status: new Error('synthetic auth failure'),
  });
});

test('a live daemon outside the verified official or preview installation is not released', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED,
    });
    expect(calls).toEqual([]);
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    processFound: true,
    processPath: path.join(os.tmpdir(), 'foreign-install', 'gateway-daemon.exe'),
  });
});

test('invalid ownership cannot authorize release from a live daemon', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.OWNERSHIP_UNVERIFIED,
    });
    expect(calls).toEqual(['read-status']);
  }, {
    ownership: { schemaVersion: 2, connectionId: 'foreign-owner' },
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: false,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
      ownership: { state: 'invalid' },
    },
  });
});

test('companion ownership evidence is authoritative instead of a duplicate local schema', async () => {
  await fixture(async ({ guard, calls }) => {
    const result = await guard.prepare();
    expect(result.state).toBe('released');
    expect(calls).toEqual(['read-status', 'release']);
  }, {
    ownership: { schemaVersion: 999, opaque: 'owned-by-the-companion' },
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: false,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
      ownership: { state: 'present' },
    },
  });
});

test('a companion ownership claim without its physical file cannot authorize release', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.OWNERSHIP_UNVERIFIED,
    });
    expect(calls).toEqual(['read-status']);
  }, {
    ownership: null,
    endpoint: ENDPOINT,
    status: {
      endpoint: ENDPOINT,
      autoTakeover: false,
      sync: 'idle',
      guards: { endpointTrusted: true, authVerified: true },
      ownership: { state: 'present' },
    },
  });
});

test('stale legacy state is preserved when the old installation is gone and the daemon is not live', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-kimi-legacy-stale-'));
  const appData = path.join(root, 'Roaming');
  const stateDir = path.join(appData, 'kimi-work-plus');
  await fs.mkdir(stateDir, { recursive: true });
  const ownershipFile = path.join(stateDir, NATIVE_MENU_OWNERSHIP_FILE);
  const endpointFile = path.join(stateDir, NATIVE_MENU_ENDPOINT_FILE);
  await fs.writeFile(ownershipFile, JSON.stringify(OWNERSHIP));
  await fs.writeFile(endpointFile, JSON.stringify(ENDPOINT));
  const beforeOwnership = await fs.readFile(ownershipFile, 'utf8');
  const beforeEndpoint = await fs.readFile(endpointFile, 'utf8');
  const calls = [];
  try {
    const guard = createNativeMenuLegacyGuard({
      env: { APPDATA: appData, LOCALAPPDATA: path.join(root, 'Local') },
      companion: {
        async readStatus() { calls.push('read-status'); throw new Error('not live'); },
        async release() { calls.push('release'); return { released: true }; },
      },
      timeoutMs: 100,
      inspectProcess: async () => ({ known: true, found: false }),
      findLegacyProcesses: async () => ({ known: true, processes: [] }),
      probeEndpoint: async () => false,
    });
    const result = await guard.prepare();
    expect(result.allowed).toBe(true);
    expect(result.state).toBe('stale_preserved');
    expect(result.released).toBe(false);
    expect(result.caveats).toContain('legacy_state_preserved');
    expect(result.caveats).toContain('legacy_installation_missing');
    expect(calls).toEqual([]);
    expect(await fs.readFile(ownershipFile, 'utf8')).toBe(beforeOwnership);
    expect(await fs.readFile(endpointFile, 'utf8')).toBe(beforeEndpoint);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a removed installation does not substitute for positive liveness evidence', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED,
    });
    expect(calls).toEqual([]);
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    installationPresent: false,
    processFound: false,
    processScanKnown: false,
  });
});

test('a live legacy process with a missing or unverified endpoint blocks activation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-kimi-legacy-process-'));
  const appData = path.join(root, 'Roaming');
  const stateDir = path.join(appData, 'kimi-work-plus');
  await fs.mkdir(stateDir, { recursive: true });
  try {
    const guard = createNativeMenuLegacyGuard({
      env: { APPDATA: appData, LOCALAPPDATA: path.join(root, 'Local') },
      companion: {
        async readStatus() { throw new Error('no verified endpoint'); },
        async release() { throw new Error('must not release'); },
      },
      timeoutMs: 100,
      inspectProcess: async () => ({ known: true, found: false }),
      findLegacyProcesses: async () => ({
        known: true,
        processes: [{
          pid: 9876,
          path: path.join(root, 'old', 'gateway-daemon.exe'),
          commandLine: `"gateway-daemon.exe" --state-dir "${stateDir}"`,
        }],
      }),
      probeEndpoint: async () => false,
    });
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED,
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('official preview installation directories are discovered without an explicit root', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-kimi-legacy-preview-'));
  const appData = path.join(root, 'Roaming');
  const local = path.join(root, 'Local');
  const stateDir = path.join(appData, 'kimi-work-plus');
  const previewRoot = path.join(local, 'Programs', 'Kimi Work+ Preview');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(previewRoot, { recursive: true });
  await fs.writeFile(path.join(stateDir, NATIVE_MENU_ENDPOINT_FILE), JSON.stringify(ENDPOINT));
  await Promise.all([
    fs.writeFile(path.join(previewRoot, 'gateway-daemon.exe'), 'preview daemon'),
    fs.writeFile(path.join(previewRoot, 'KimiWorkPlus.exe'), 'preview app'),
  ]);
  try {
    const guard = createNativeMenuLegacyGuard({
      env: { APPDATA: appData, LOCALAPPDATA: local },
      companion: {
        async readStatus() {
          return {
            endpoint: ENDPOINT,
            autoTakeover: false,
            sync: 'idle',
            guards: { endpointTrusted: true, authVerified: true },
            ownership: { state: 'missing' },
          };
        },
        async release() { throw new Error('ownership is absent'); },
      },
      timeoutMs: 100,
      inspectProcess: async () => ({
        known: true,
        found: true,
        path: path.join(previewRoot, 'gateway-daemon.exe'),
      }),
      findLegacyProcesses: async () => ({ known: true, processes: [] }),
      probeEndpoint: async () => true,
    });
    const result = await guard.prepare();
    expect(result.allowed).toBe(true);
    expect(result.state).toBe('live_preserved');
    expect(result.daemon.installationVerified).toBe(true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('release failures use fixed safe codes', async () => {
  await fixture(async ({ guard }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.RELEASE_PENDING,
    });
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    release: async () => ({ released: false, reason: 'synthetic-private-detail' }),
  });
});

test('release exceptions are reduced to one safe code without a cause', async () => {
  await fixture(async ({ guard }) => {
    const failure = await guard.prepare().catch(error => error);
    expect(failure.code).toBe(NATIVE_MENU_LEGACY_ERROR.RELEASE_FAILED);
    expect(failure.message).toBe(NATIVE_MENU_LEGACY_ERROR.RELEASE_FAILED);
    expect(failure.cause).toBeUndefined();
  }, {
    ownership: OWNERSHIP,
    endpoint: ENDPOINT,
    release: async () => {
      throw new Error('synthetic-private-release-detail');
    },
  });
});

test('uncertain liveness blocks activation when a legacy installation still exists', async () => {
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED,
    });
    expect(calls).toEqual([]);
  }, {
    ownership: OWNERSHIP,
    endpoint: null,
    processFound: false,
    processScanKnown: false,
  });
});

test('a successful prepare is rechecked and cannot cache away a newly active takeover', async () => {
  const mutableStatus = {
    endpoint: ENDPOINT,
    autoTakeover: false,
    sync: 'idle',
    guards: { endpointTrusted: true, authVerified: true },
    ownership: { state: 'missing' },
  };
  await fixture(async ({ guard, calls }) => {
    const first = await guard.prepare();
    expect(first.allowed).toBe(true);
    expect(first.state).toBe('live_preserved');

    mutableStatus.autoTakeover = true;
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE,
    });
    expect(calls).toEqual(['read-status', 'read-status']);
  }, {
    endpoint: ENDPOINT,
    status: mutableStatus,
  });
});

test('baseline-enabled takeover is blocked after owned rows are released', async () => {
  const productionShape = {
    schemaVersion: 2,
    connectionId: 'magpie-native-menu',
    manifest: OWNERSHIP,
    pending: null,
    takeover: { managed: true, baselineEnabled: true },
  };
  const productionStatus = {
    endpoint: ENDPOINT,
    autoTakeover: true,
    sync: 'idle',
    guards: { endpointTrusted: true, authVerified: true },
    ownership: { state: 'present' },
  };
  await fixture(async ({ guard, calls }) => {
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE,
    });
    await expect(guard.prepare()).rejects.toMatchObject({
      code: NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE,
    });
    expect(calls).toEqual(['read-status', 'release', 'read-status']);
  }, {
    ownership: productionShape,
    endpoint: ENDPOINT,
    status: productionStatus,
    release: async (calls, files) => {
      await fs.rm(files.ownershipFile, { force: true });
      productionStatus.ownership.state = 'missing';
      return { released: true, autoTakeover: true };
    },
  });
});
