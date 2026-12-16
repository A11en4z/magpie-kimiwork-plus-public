import { test, expect } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativeMenuController } from './native-menu-controller.mjs';

const model = 'provider/model';

test('native menu follows the live Magpie catalog without a second model selection', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-visible-menu-'));
  const group = 'group/routed';
  let visible = [model, group];
  let published = [];
  let bridgeModels = [];
  const controller = await createNativeMenuController({
    stateDir,
    followVisible: true,
    companion: {
      async assertCanOwn() {},
      async sync({ models }) {
        published = models.map(row => row.upstreamModelId);
        return { readiness: 'ready', sync: 'synced' };
      },
      async release() {
        published = [];
        return { released: true };
      },
    },
  });
  const adapter = {
    locked: true,
    readNativeMenuConnection: () => ({ enabled: true }),
    readNativeMenuCatalog: async () => ({ data: visible.map(id => ({ id, context_window: 64000 })) }),
    async applyNativeMenu({ modelIds }) {
      bridgeModels = modelIds;
      return { ready: true, endpoint: 'http://127.0.0.1:3457/v1', modelIds };
    },
    setNativeMenuMode() {},
  };
  async function waitForState(state, modelIds) {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      if (controller.read().status.state === state
          && JSON.stringify(published) === JSON.stringify(modelIds)) return;
      await Bun.sleep(50);
    }
    expect(controller.read().status.state).toBe(state);
    expect(published).toEqual(modelIds);
  }
  try {
    expect(controller.initialNativeMode).toBe(true);
    controller.attach(adapter);
    await waitForState('ready', [model, group]);
    expect(controller.read().requested).toEqual({ mode: 'native', modelIds: [], followVisible: true });

    visible = [group, 'other/added'];
    await waitForState('ready', visible);
    expect(bridgeModels).toEqual(visible);

    visible = [];
    await waitForState('native_menu_catalog_empty', visible);
    expect(bridgeModels).toEqual([]);
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}, 20000);

test('handoff adopts the running workspace before reading a transient Magpie connection', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-menu-handoff-'));
  const calls = [];
  let enabled = false;
  let visible = [];
  let clock = 1000;
  const controller = await createNativeMenuController({
    stateDir, followVisible: true, handoff: true, reconcileIntervalMs: 20, now: () => clock,
    supervisor: {
      async ensureStarted(options) {
        calls.push(options?.adoptOnly ? 'adopt' : 'start');
        return { state: 'native_menu_supervisor_ready', resumed: true };
      },
      async retryBundledNativeSync() { calls.push('restart-kimi'); },
      async beginBundledStop() { calls.push('mark-stop'); return { marked: true }; },
      async stopBundled() { calls.push('stop'); return { stopped: true }; },
    },
    companion: {
      async assertCanOwn() {},
      async sync() {
        calls.push('sync');
        return { readiness: 'pending', sync: 'deferred_offline', syncReason: 'kimi_not_running' };
      },
      async release() { calls.push('release'); return { released: true }; },
    },
  });
  const adapter = {
    locked: true,
    readNativeMenuConnection: () => { calls.push('connection'); return { enabled }; },
    readNativeMenuCatalog: async () => ({ data: visible.map(id => ({ id, context_window: 64000 })) }),
    async applyNativeMenu({ modelIds }) {
      calls.push('bridge');
      return { ready: true, endpoint: 'http://127.0.0.1:3457/v1', modelIds };
    },
    setNativeMenuMode() {},
  };
  try {
    controller.attach(adapter);
    await Bun.sleep(40);
    expect(calls.slice(0, 2)).toEqual(['adopt', 'connection']);
    expect(controller.prepareShutdown()).toBe(false);
    expect(await fs.readdir(stateDir)).toEqual([]);
    enabled = true;
    await Bun.sleep(40);
    expect(calls.every(call => call === 'adopt' || call === 'connection')).toBe(true);
    visible = [model];
    const deadline = Date.now() + 2000;
    while (!calls.includes('sync') && Date.now() < deadline) await Bun.sleep(10);
    expect(calls).toContain('sync');
    expect(calls).not.toContain('release');
    expect(calls).not.toContain('restart-kimi');
    expect(controller.read().status.state).toBe('native_menu_sync_pending');

    visible = [];
    await Bun.sleep(40);
    expect(calls).not.toContain('mark-stop');
    clock += 20000;
    const stopDeadline = Date.now() + 2000;
    while (!calls.includes('stop') && Date.now() < stopDeadline) await Bun.sleep(10);
    expect(calls.filter(call => ['mark-stop', 'release', 'stop'].includes(call)))
      .toEqual(['mark-stop', 'release', 'stop']);
    expect(controller.read().status.state).toBe('native_menu_catalog_empty');
    calls.length = 0;
    visible = [model];
    const resumeDeadline = Date.now() + 2000;
    while (!calls.includes('sync') && Date.now() < resumeDeadline) await Bun.sleep(10);
    expect(calls).toContain('sync');
    expect(calls).not.toContain('release');
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}, 15000);

async function fixture(run, { existing, secondaryModel = '', preflightError, contextWindow = 64000,
  startupError, legacyGuard } = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-native-menu-'));
  const config = path.join(stateDir, 'native-menu.json');
  if (existing) await fs.writeFile(config, JSON.stringify(existing));
  const calls = [];
  const apiKeys = [];
  const companion = {
    async assertCanOwn() {
      if (preflightError) throw new Error(preflightError);
    },
    async sync({ baseURL, apiKey, models }) {
      expect(baseURL).toBe('http://127.0.0.1:3457/v1');
      expect(apiKey).toMatch(/^[a-f0-9]{64}$/);
      apiKeys.push(apiKey);
      expect(models.map(row => row.upstreamModelId)).toEqual([model]);
      calls.push('sync');
      return { state: 'ready', readiness: 'ready', sync: 'synced' };
    },
    async release() {
      calls.push('release');
      return { released: true };
    },
    async resumeManagedWorkspace() {
      calls.push('resume');
      return { state: 'ready', readiness: 'ready', sync: 'synced' };
    },
  };
  const supervisor = {
    async ensureStarted() {
      if (startupError) throw new Error(startupError);
      calls.push('start-companion');
      return { state: 'native_menu_supervisor_ready' };
    },
  };
  const adapter = {
    locked: true,
    readNativeMenuConnection() { return { enabled: true, hasSecondary: Boolean(secondaryModel) }; },
    async saveSettings(patch) {
      calls.push('save-settings');
      return patch;
    },
    async readNativeMenuCatalog() {
      return { data: [{ id: model, context_window: contextWindow, tool_call: true }] };
    },
    async applyNativeMenu(configuration) {
      expect(configuration.modelIds).toEqual([model]);
      calls.push('bridge');
      return {
        ready: true,
        endpoint: 'http://127.0.0.1:3457/v1',
        modelIds: [...configuration.modelIds],
      };
    },
    setNativeMenuMode(value) { calls.push(value ? 'native' : 'fixed'); },
  };
  const controller = await createNativeMenuController({ stateDir, companion, supervisor, legacyGuard });
  try {
    await run({ controller, adapter, companion, calls, apiKeys, config, stateDir, supervisor });
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

test('reuses the same private gateway key after the Magpie plugin host restarts', async () => {
  await fixture(async ({ controller, adapter, companion, apiKeys, stateDir, supervisor }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    await controller.stop();

    const restarted = await createNativeMenuController({ stateDir, companion, supervisor });
    try {
      restarted.attach(adapter);
      await restarted.save({ mode: 'native', modelIds: [model] });
      expect(new Set(apiKeys).size).toBe(1);
      const keyFile = path.join(stateDir, 'native-menu-key');
      const stored = await fs.readFile(keyFile, 'utf8');
      expect(stored.trim()).toBe(apiKeys[0]);
      expect(stored).not.toContain('gateway');
    } finally {
      await restarted.stop();
    }
  });
});
test('a failed gateway-key read is retried after the damaged file is replaced', async () => {
  await fixture(async ({ controller, adapter, stateDir }) => {
    const keyFile = path.join(stateDir, 'native-menu-key');
    await fs.writeFile(keyFile, 'invalid', { mode: 0o600 });
    controller.attach(adapter);

    const failed = await controller.save({ mode: 'native', modelIds: [model] });
    expect(failed.status.state).toBe('native_menu_key_invalid');

    await fs.writeFile(keyFile, `${'a'.repeat(64)}\n`, { mode: 0o600 });
    const recovered = await controller.save({ mode: 'native', modelIds: [model] });
    expect(recovered.status.state).toBe('ready');
  });
});

test('native menu starts only after validation and releases the companion before returning to fixed mode', async () => {
  await fixture(async ({ controller, adapter, calls, config }) => {
    expect(controller.initialNativeMode).toBe(false);
    controller.attach(adapter);
    const view = await controller.save({ mode: 'native', modelIds: [model] });
    expect(view.requested.mode).toBe('native');
    expect(view.status.state).toBe('ready');
    expect(calls).toEqual(['start-companion', 'native', 'start-companion', 'bridge', 'sync']);
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual({ mode: 'native', modelIds: [model], managed: true });
    await controller.save({ mode: 'fixed' });
    expect(calls).toEqual(['start-companion', 'native', 'start-companion', 'bridge', 'sync', 'release', 'fixed']);
    expect(controller.read().requested.mode).toBe('fixed');
  });
});

test('foreign workspace leaves the fixed mode and stored preference alone', async () => {
  await fixture(async ({ controller, adapter, calls, config }) => {
    controller.attach(adapter);
    await expect(controller.save({ mode: 'native', modelIds: [model] })).rejects.toThrow('native_menu_foreign_workspace');
    await expect(fs.stat(config)).rejects.toThrow();
    expect(calls).toEqual(['start-companion']);
  }, { preflightError: 'native_menu_foreign_workspace' });
});

test('a configured secondary model remains available to the signed role router', async () => {
  await fixture(async ({ controller, adapter, calls }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    expect(calls).toContain('native');
    expect(calls).toContain('sync');
  }, { secondaryModel: 'group/fallback' });
});

test('a model with no published context window leaves the fixed mode untouched', async () => {
  await fixture(async ({ controller, adapter, calls, config }) => {
    controller.attach(adapter);
    await expect(controller.save({ mode: 'native', modelIds: [model] }))
      .rejects.toThrow('native_menu_model_context_required');
    expect(calls).toEqual([]);
    await expect(fs.stat(config)).rejects.toThrow();
  }, { contextWindow: null });
});

test('persists the request to exit native mode until companion cleanup succeeds', async () => {
  await fixture(async ({ controller, adapter, companion, calls, config, supervisor }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    companion.release = async () => ({ released: false, state: 'native_menu_release_pending' });
    const view = await controller.save({ mode: 'fixed' });
    expect(view.requested.mode).toBe('native');
    expect(view.status.state).toBe('native_menu_release_pending');
    expect(calls).not.toContain('fixed');
    expect(JSON.parse(await fs.readFile(config, 'utf8')).releasePending).toBe(true);
    await controller.stop();
    companion.release = async () => ({ released: true });
      const reloaded = await createNativeMenuController({ stateDir: path.dirname(config), companion, supervisor });
    try {
      expect(reloaded.initialNativeMode).toBe(true);
      reloaded.attach(adapter);
      await reloaded.save({ mode: 'fixed' });
      expect(reloaded.read().requested.mode).toBe('fixed');
      expect(JSON.parse(await fs.readFile(config, 'utf8')).releasePending).toBeUndefined();
    } finally {
      await reloaded.stop();
    }
  });
});

test('serializes secondary-role changes with native menu reconciliation', async () => {
  await fixture(async ({ controller, adapter, calls }) => {
    controller.attach(adapter);
    const enable = controller.save({ mode: 'native', modelIds: [model] });
    const bindSecondary = controller.saveSettings({ secondaryModel: 'group/secondary' });
    await enable;
    await expect(bindSecondary).resolves.toEqual({ secondaryModel: 'group/secondary' });
    expect(calls).toContain('save-settings');
    await controller.save({ mode: 'fixed' });
    await expect(controller.saveSettings({ secondaryModel: 'group/secondary' }))
      .resolves.toEqual({ secondaryModel: 'group/secondary' });
  });
});

test('a daemon that cannot start never changes the fixed-mode preference', async () => {
  await fixture(async ({ controller, adapter, calls, config }) => {
    controller.attach(adapter);
    await expect(controller.save({ mode: 'native', modelIds: [model] }))
      .rejects.toThrow('native_menu_companion_start_failed');
    expect(calls).toEqual([]);
    await expect(fs.stat(config)).rejects.toThrow();
  }, { startupError: 'native_menu_companion_start_failed' });
});

test('a rejected supervisor status never changes the fixed-mode preference', async () => {
  await fixture(async ({ controller, adapter, supervisor, calls, config }) => {
    supervisor.ensureStarted = async () => ({ state: 'native_menu_supervisor_start_failed', reason: 'spawn_failed' });
    controller.attach(adapter);
    await expect(controller.save({ mode: 'native', modelIds: [model] })).rejects.toThrow('spawn_failed');
    expect(calls).toEqual([]);
    await expect(fs.stat(config)).rejects.toThrow();
  });
});

test('ordinary native-mode shutdown releases owned rows and preserves the selection', async () => {
  await fixture(async ({ controller, adapter, calls, config }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    await controller.stop();
    expect(calls.at(-1)).toBe('release');
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual({
      mode: 'native', modelIds: [model], managed: true,
    });
  });
});

test('an incomplete shutdown release leaves a recovery record', async () => {
  await fixture(async ({ controller, adapter, companion, config }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    companion.release = async () => ({ released: false });
    await controller.stop();
    expect(JSON.parse(await fs.readFile(config, 'utf8')).shutdownReleasePending).toBe(true);
  });
});

test('restart safely cancels an interrupted shutdown release before reconciling native mode', async () => {
  await fixture(async ({ controller, adapter, companion, supervisor, calls, config }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    companion.release = async () => ({ released: false });
    await controller.stop();
    calls.length = 0;
    const reloaded = await createNativeMenuController({ stateDir: path.dirname(config), companion, supervisor });
    try {
      reloaded.attach(adapter);
      await reloaded.save({ mode: 'native', modelIds: [model] });
      expect(calls[0]).toBe('start-companion');
      expect(calls).toContain('resume');
      expect(calls).not.toContain('release');
      expect(JSON.parse(await fs.readFile(config, 'utf8')).shutdownReleasePending).toBeUndefined();
    } finally { await reloaded.stop(); }
  });
});

test('restart retains shutdown recovery when the interrupted transaction cannot be settled', async () => {
  await fixture(async ({ controller, adapter, companion, supervisor, calls, config }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    companion.release = async () => ({ released: false });
    await controller.stop();
    calls.length = 0;
    companion.resumeManagedWorkspace = async () => {
      throw Object.assign(new Error('native_menu_foreign_config_changed'), {
        code: 'native_menu_foreign_config_changed',
      });
    };
    const reloaded = await createNativeMenuController({ stateDir: path.dirname(config), companion, supervisor });
    try {
      reloaded.attach(adapter);
      await reloaded.save({ mode: 'native', modelIds: [model] });
      expect(calls).not.toContain('sync');
      expect(reloaded.read().status.state).toBe('native_menu_foreign_config_changed');
      expect(JSON.parse(await fs.readFile(config, 'utf8')).shutdownReleasePending).toBe(true);
    } finally { await reloaded.stop(); }
  });
});

test('a normal host exit records native workspace cleanup before the daemon stops', async () => {
  await fixture(async ({ controller, adapter, config, companion }) => {
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    expect(controller.prepareShutdown()).toBe(true);
    expect(JSON.parse(await fs.readFile(config, 'utf8')).shutdownReleasePending).toBe(true);
    expect(controller.prepareShutdown()).toBe(false);
    companion.release = async () => ({ released: false });
  });
});

test('fixed mode removes only supervisor-owned portable login startup', async () => {
  await fixture(async ({ controller, adapter, supervisor, calls }) => {
    supervisor.removeManagedStartup = async () => { calls.push('remove-startup'); return { removed: true }; };
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    await controller.save({ mode: 'fixed' });
    expect(calls).toContain('remove-startup');
    expect(controller.read().requested.mode).toBe('fixed');
  });
});

test('fixed mode waits for failed owned startup cleanup', async () => {
  await fixture(async ({ controller, adapter, supervisor }) => {
    supervisor.removeManagedStartup = async () => ({ removed: false, reason: 'delete_failed' });
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    const view = await controller.save({ mode: 'fixed' });
    expect(view.requested.mode).toBe('native');
    expect(view.status.state).toBe('native_menu_startup_release_pending');
  });
});

test('legacy takeover is checked before launching the bundled daemon and cleaned up on the way to fixed mode', async () => {
  const checks = [];
  const legacyGuard = { async prepare({ cleanupOnly = false } = {}) { checks.push(cleanupOnly); } };
  await fixture(async ({ controller, adapter, supervisor, calls }) => {
    const start = supervisor.ensureStarted;
    supervisor.ensureStarted = async () => {
      expect(checks).not.toHaveLength(0);
      return start();
    };
    supervisor.stopBundled = async () => { calls.push('stop-bundled'); };
    controller.attach(adapter);
    await controller.save({ mode: 'native', modelIds: [model] });
    expect(checks).toEqual([false, false]);
    await controller.save({ mode: 'fixed' });
    expect(checks.at(-1)).toBe(true);
    expect(calls.slice(-3)).toEqual(['release', 'stop-bundled', 'fixed']);
  }, { legacyGuard });
});

test('missing native preparation runs automatically once per evidence and an explicit save retries it', async () => {
  await fixture(async ({ controller, adapter, companion, supervisor, calls, config, stateDir }) => {
    companion.sync = async () => ({ readiness: 'blocked', sync: 'failed', syncReason: 'native_prepare_required' });
    supervisor.prepareBundledNative = async () => { calls.push('prepare-native'); };
    supervisor.status = () => ({
      installation: { buildId: '1.1.17-test', root: 'C:\\synthetic\\kimwork-plus' },
    });
    controller.attach(adapter);
    let view = await controller.saveSettings({});
    expect(view).toEqual({});
    expect(controller.read().status.state).toBe('native_menu_sync_pending');
    expect(calls.filter(call => call === 'prepare-native')).toHaveLength(1);
    const preparation = JSON.parse(await fs.readFile(
      path.join(stateDir, 'native-menu-preparation.json'),
      'utf8',
    ));
    expect(Object.keys(preparation).sort()).toEqual([
      'evidenceKey',
      'schemaVersion',
      'state',
      'updatedAt',
    ]);
    expect(JSON.stringify(preparation)).not.toContain('synthetic');

    view = await controller.save({});
    expect(controller.read().status.state).toBe('native_menu_preparation_required');
    expect(calls.filter(call => call === 'prepare-native')).toHaveLength(1);

    await controller.stop();
    const restarted = await createNativeMenuController({ stateDir, companion, supervisor });
    try {
      restarted.attach(adapter);
      await restarted.save({});
      expect(restarted.read().status.state).toBe('native_menu_preparation_required');
      expect(calls.filter(call => call === 'prepare-native')).toHaveLength(1);

      const retried = await restarted.save({ mode: 'native', modelIds: [model] });
      expect(retried.status.state).toBe('native_menu_sync_pending');
      expect(calls.filter(call => call === 'prepare-native')).toHaveLength(2);
      expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual({
        mode: 'native',
        modelIds: [model],
        managed: true,
      });
    } finally {
      await restarted.stop();
    }
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test.each([
  ['deferred_offline', 'kimi_not_running'],
  ['synced', 'native_catalog_stale_models'],
])('retries native sync in %s (%s) and throttles it for sixty seconds', async (sync, syncReason) => {
  await fixture(async ({ controller, adapter, companion, supervisor, calls }) => {
    let retries = 0;
    companion.sync = async () => {
      calls.push('sync');
      return {
        readiness: 'pending',
        sync,
        syncReason,
      };
    };
    supervisor.retryBundledNativeSync = async () => {
      retries += 1;
      calls.push('retry-native-sync');
      return { state: 'native_menu_supervisor_auto_sync_dispatched' };
    };
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      controller.attach(adapter);
      await controller.save({ mode: 'native', modelIds: [model] });
      expect(retries).toBe(1);
      await controller.save({ mode: 'native', modelIds: [model] });
      expect(retries).toBe(1);
      clock += 60001;
      await controller.save({ mode: 'native', modelIds: [model] });
      expect(retries).toBe(2);
    } finally {
      Date.now = realNow;
    }
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('a migrated loopback route uses the official repair without opening the settings page', async () => {
  await fixture(async ({ controller, adapter, companion, supervisor, calls }) => {
    const evidenceKey = 'a'.repeat(64);
    let syncCalls = 0;
    companion.sync = async () => {
      syncCalls += 1;
      if (syncCalls === 1) {
        return {
          readiness: 'blocked',
          sync: 'failed',
          syncReason: 'base_url_changed',
        };
      }
      return { state: 'ready', readiness: 'ready', sync: 'synced' };
    };
    supervisor.inspectBundledNativeRouteRepair = async () => {
      calls.push('inspect-route-identity');
      return {
        state: 'native_menu_supervisor_route_repair_eligible',
        evidenceKey,
      };
    };
    supervisor.repairBundledNativeRouteIdentity = async options => {
      expect(options).toEqual({ evidenceKey });
      calls.push('repair-route-identity');
      return { state: 'native_menu_supervisor_route_repaired' };
    };
    controller.attach(adapter);
    await controller.saveSettings({});
    expect(calls.filter(call => call === 'repair-route-identity')).toHaveLength(1);
    expect(controller.read().status.state).toBe('native_menu_sync_pending');
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('a completed route repair journal records the evidence key reported by the supervisor', async () => {
  const evidenceKey = 'a'.repeat(64);
  await fixture(async ({ controller, adapter, companion, stateDir, supervisor }) => {
    companion.sync = async () => ({
      readiness: 'blocked',
      sync: 'failed',
      syncReason: 'base_url_changed',
    });
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repaired',
      action: 'verify',
      verified: true,
      restartRequired: false,
      evidenceKey,
    });
    supervisor.repairBundledNativeRouteIdentity = async () => {
      throw new Error('repair should not run after a verified readback');
    };

    controller.attach(adapter);
    await controller.save({});
    const journal = JSON.parse(await fs.readFile(
      path.join(stateDir, 'native-menu-route-repair.json'),
      'utf8',
    ));
    expect(journal).toMatchObject({
      evidenceKey,
      state: 'repaired',
    });
    expect(Object.keys(journal).sort()).toEqual([
      'evidenceKey',
      'schemaVersion',
      'state',
      'updatedAt',
    ]);
    expect(JSON.stringify(journal)).not.toMatch(/https?:|credential|account|alias/i);
    expect(controller.read().status.routeRepairState).toBe('repaired');
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('a temporarily ineligible route repair does not consume the automatic attempt', async () => {
  await fixture(async ({ controller, adapter, companion, stateDir, supervisor }) => {
    let repairCalls = 0;
    companion.sync = async () => ({
      readiness: 'blocked',
      sync: 'failed',
      syncReason: 'base_url_changed',
    });
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repair_not_eligible',
      action: 'wait',
      verified: false,
      reason: 'native_menu_route_repair_not_eligible',
    });
    supervisor.repairBundledNativeRouteIdentity = async () => {
      repairCalls += 1;
      return { state: 'native_menu_supervisor_route_repaired' };
    };

    controller.attach(adapter);
    await controller.save({});
    expect(repairCalls).toBe(0);
    expect(controller.read().status).toMatchObject({
      state: 'native_menu_sync_pending',
      routeRepairState: 'waiting',
    });
    await expect(fs.stat(path.join(stateDir, 'native-menu-route-repair.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('route repair runs once for the same evidence across ticks and controller restarts', async () => {
  const evidenceKey = 'b'.repeat(64);
  await fixture(async ({ controller, adapter, companion, stateDir, supervisor }) => {
    let repairCalls = 0;
    companion.sync = async () => ({
      readiness: 'blocked',
      sync: 'failed',
      syncReason: 'base_url_changed',
    });
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repair_eligible',
      evidenceKey,
    });
    supervisor.repairBundledNativeRouteIdentity = async ({ evidenceKey: actual }) => {
      expect(actual).toBe(evidenceKey);
      repairCalls += 1;
      return { state: 'native_menu_supervisor_route_repaired' };
    };

    controller.attach(adapter);
    await controller.save({});
    await controller.save({});
    expect(repairCalls).toBe(1);
    expect(controller.read().status.routeRepairState).toBe('repaired');

    await controller.stop();
    const restarted = await createNativeMenuController({
      stateDir,
      companion,
      supervisor,
    });
    try {
      restarted.attach(adapter);
      await restarted.save({});
      expect(repairCalls).toBe(1);
      expect(restarted.read().status).toMatchObject({
        state: 'native_menu_sync_pending',
        routeRepairBlocked: true,
        routeRepairState: 'repaired',
      });
    } finally {
      await restarted.stop();
    }
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('route repair retries the same evidence only after an explicit native save', async () => {
  const evidenceKey = 'c'.repeat(64);
  await fixture(async ({ controller, adapter, companion, supervisor }) => {
    let repairCalls = 0;
    companion.sync = async () => ({
      readiness: 'blocked',
      sync: 'failed',
      syncReason: 'base_url_changed',
    });
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repair_eligible',
      evidenceKey,
    });
    supervisor.repairBundledNativeRouteIdentity = async () => {
      repairCalls += 1;
      if (repairCalls === 1) {
        throw Object.assign(new Error('route_repair_failed'), { code: 'route_repair_failed' });
      }
      return { state: 'native_menu_supervisor_route_repaired' };
    };

    controller.attach(adapter);
    await controller.save({});
    expect(repairCalls).toBe(1);
    expect(controller.read().status).toMatchObject({
      state: 'native_menu_route_repair_failed',
      routeRepairState: 'failed_manual',
    });

    await controller.save({});
    expect(repairCalls).toBe(1);
    await controller.save({ mode: 'native', modelIds: [model] });
    expect(repairCalls).toBe(2);
    expect(controller.read().status.routeRepairState).toBe('repaired');
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('an explicit save consumes its one-shot route-repair authorization', async () => {
  const evidenceKey = 'c'.repeat(64);
  await fixture(async ({ controller, adapter, companion, supervisor }) => {
    let routeBlocked = true;
    let repairCalls = 0;
    companion.sync = async () => routeBlocked
      ? { readiness: 'blocked', sync: 'failed', syncReason: 'base_url_changed' }
      : { state: 'ready', readiness: 'ready', sync: 'synced' };
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repair_eligible',
      evidenceKey,
    });
    supervisor.repairBundledNativeRouteIdentity = async () => {
      repairCalls += 1;
      throw Object.assign(new Error('route_repair_failed'), { code: 'route_repair_failed' });
    };

    controller.attach(adapter);
    await controller.save({});
    expect(repairCalls).toBe(1);

    routeBlocked = false;
    await controller.save({ mode: 'native', modelIds: [model] });
    expect(controller.read().status.state).toBe('ready');

    routeBlocked = true;
    await controller.save({});
    expect(repairCalls).toBe(1);
    expect(controller.read().status).toMatchObject({
      state: 'native_menu_route_repair_failed',
      routeRepairBlocked: true,
      routeRepairState: 'failed_manual',
    });
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('changed route evidence starts a new one-shot repair without an explicit save', async () => {
  const firstEvidence = 'd'.repeat(64);
  const secondEvidence = 'e'.repeat(64);
  await fixture(async ({ controller, adapter, companion, supervisor }) => {
    let evidenceKey = firstEvidence;
    let repairCalls = 0;
    companion.sync = async () => ({
      readiness: 'blocked',
      sync: 'failed',
      syncReason: 'base_url_changed',
    });
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repair_eligible',
      evidenceKey,
    });
    supervisor.repairBundledNativeRouteIdentity = async () => {
      repairCalls += 1;
      return { state: 'native_menu_supervisor_route_repaired' };
    };

    controller.attach(adapter);
    await controller.save({});
    expect(repairCalls).toBe(1);
    evidenceKey = secondEvidence;
    await controller.save({});
    expect(repairCalls).toBe(2);
    await controller.save({});
    expect(repairCalls).toBe(2);
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('an explicit native save can recover an invalid persisted route-repair journal', async () => {
  const evidenceKey = 'f'.repeat(64);
  await fixture(async ({ adapter, companion, stateDir, supervisor }) => {
    const repairFile = path.join(stateDir, 'native-menu-route-repair.json');
    await fs.writeFile(repairFile, '{invalid');
    let repairCalls = 0;
    companion.sync = async () => ({
      readiness: 'blocked',
      sync: 'failed',
      syncReason: 'base_url_changed',
    });
    supervisor.inspectBundledNativeRouteRepair = async () => ({
      state: 'native_menu_supervisor_route_repair_eligible',
      evidenceKey,
    });
    supervisor.repairBundledNativeRouteIdentity = async () => {
      repairCalls += 1;
      return { state: 'native_menu_supervisor_route_repaired' };
    };

    const recovered = await createNativeMenuController({
      stateDir,
      companion,
      supervisor,
    });
    try {
      recovered.attach(adapter);
      await recovered.save({});
      expect(recovered.read().status.state).toBe('native_menu_route_repair_state_invalid');
      expect(repairCalls).toBe(0);

      await recovered.save({ mode: 'native', modelIds: [model] });
      expect(repairCalls).toBe(1);
      expect(recovered.read().status.routeRepairState).toBe('repaired');
    } finally {
      await recovered.stop();
    }
  }, { existing: { mode: 'native', modelIds: [model], managed: true } });
});

test('startup recovery sends only available models, preserves the full selection, and reports missing', async () => {
  const missingModel = 'provider/missing';
  const existing = {
    mode: 'native',
    modelIds: [missingModel, model],
    managed: true,
    shutdownReleasePending: true,
  };
  await fixture(async ({ controller, adapter, companion, calls, config }) => {
    companion.resumeManagedWorkspace = async ({ baseURL, apiKey, models, managed }) => {
      expect(baseURL).toBe('http://127.0.0.1:3457/v1');
      expect(apiKey).toMatch(/^[a-f0-9]{64}$/);
      expect(managed).toBe(true);
      expect(models.map(row => row.upstreamModelId)).toEqual([model]);
      calls.push('resume');
      return { state: 'ready', readiness: 'ready', sync: 'synced' };
    };
    controller.attach(adapter);
    await controller.saveSettings({});

    expect(calls).toContain('start-companion');
    expect(calls).toContain('bridge');
    expect(calls).toContain('resume');
    expect(calls).not.toContain('sync');
    const view = controller.read();
    expect(view.status.state).toBe('native_menu_model_missing');
    expect(view.status.missingModelIds).toEqual([missingModel]);
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual({
      mode: 'native',
      modelIds: [missingModel, model],
      managed: true,
    });
  }, { existing });
});

test('explicit native save with missing models is rejected without changing shutdown recovery', async () => {
  const previous = {
    mode: 'native',
    modelIds: [model],
    managed: true,
    shutdownReleasePending: true,
  };
  await fixture(async ({ controller, adapter, calls, config }) => {
    adapter.readNativeMenuCatalog = async () => ({ data: [] });
    controller.attach(adapter);
    await controller.saveSettings({});
    expect(controller.read().status.state).toBe('native_menu_model_missing');

    adapter.readNativeMenuCatalog = async () => ({
      data: [{ id: model, context_window: 64000, tool_call: true }],
    });
    const before = await fs.readFile(config);
    calls.length = 0;
    await expect(controller.save({
      mode: 'native',
      modelIds: [model, 'provider/missing'],
    })).rejects.toThrow('native_menu_model_missing');

    expect(calls).not.toContain('bridge');
    expect(calls).not.toContain('resume');
    expect(calls).not.toContain('sync');
    expect(controller.read().requested.modelIds).toEqual(previous.modelIds);
    expect(await fs.readFile(config)).toEqual(before);
  }, { existing: previous });
});

test('startup recovery closes a bridge that applies only part of the requested models', async () => {
  const firstModel = 'provider/first';
  const secondModel = 'provider/second';
  const previous = {
    mode: 'native',
    modelIds: [firstModel, secondModel],
    managed: true,
    shutdownReleasePending: true,
  };
  await fixture(async ({ controller, adapter, companion, calls, config }) => {
    adapter.readNativeMenuCatalog = async () => ({
      data: [
        { id: firstModel, context_window: 64000, tool_call: true },
        { id: secondModel, context_window: 64000, tool_call: true },
      ],
    });
    adapter.applyNativeMenu = async configuration => {
      expect(configuration.modelIds).toEqual([firstModel, secondModel]);
      calls.push('bridge');
      return {
        ready: true,
        endpoint: 'http://127.0.0.1:3457/v1',
        modelIds: [firstModel],
      };
    };
    companion.resumeManagedWorkspace = async () => {
      calls.push('resume');
      return { state: 'ready', readiness: 'ready', sync: 'synced' };
    };
    controller.attach(adapter);
    await controller.saveSettings({});

    expect(calls).toContain('bridge');
    expect(calls).toContain('fixed');
    expect(calls.indexOf('fixed')).toBeGreaterThan(calls.indexOf('bridge'));
    expect(calls).not.toContain('resume');
    expect(calls).not.toContain('sync');
    expect(controller.read().status.state).toBe('native_menu_model_missing');
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual(previous);
  }, { existing: previous });
});

test('resume failure closes the new bridge and preserves shutdown recovery bytes', async () => {
  const previous = {
    mode: 'native',
    modelIds: [model],
    managed: true,
    shutdownReleasePending: true,
  };
  await fixture(async ({ controller, adapter, companion, calls, config }) => {
    const before = await fs.readFile(config);
    companion.resumeManagedWorkspace = async () => {
      calls.push('resume');
      throw Object.assign(new Error('native_menu_resume_failed'), {
        code: 'native_menu_resume_failed',
      });
    };
    controller.attach(adapter);
    await controller.saveSettings({});

    expect(controller.read().status.state).toBe('native_menu_resume_failed');
    expect(controller.read().requested.modelIds).toEqual(previous.modelIds);
    expect(calls).toContain('bridge');
    expect(calls).toContain('resume');
    expect(calls).toContain('fixed');
    expect(calls.indexOf('fixed')).toBeGreaterThan(calls.indexOf('bridge'));
    expect(calls).not.toContain('sync');
    expect(await fs.readFile(config)).toEqual(before);
  }, { existing: previous });
});

test('saving fixed during shutdown recovery produces resumable release cleanup', async () => {
  const previous = {
    mode: 'native',
    modelIds: [model],
    managed: true,
    shutdownReleasePending: true,
  };
  await fixture(async ({
    controller, adapter, companion, calls, config, stateDir, supervisor,
  }) => {
    adapter.readNativeMenuCatalog = async () => ({ data: [] });
    controller.attach(adapter);
    await controller.saveSettings({});
    expect(controller.read().status.state).toBe('native_menu_model_missing');

    calls.length = 0;
    companion.release = async () => {
      calls.push('release');
      return { released: false };
    };
    const pending = await controller.save({ mode: 'fixed' });
    expect(pending.status.state).toBe('native_menu_release_pending');
    expect(calls).toContain('release');
    expect(calls).not.toContain('resume');
    expect(calls).not.toContain('sync');
    const releaseIntent = {
      mode: 'native',
      modelIds: [model],
      managed: true,
      releasePending: true,
    };
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual(releaseIntent);

    await controller.stop();
    calls.length = 0;
    companion.release = async () => {
      calls.push('release');
      return { released: true };
    };
    const restarted = await createNativeMenuController({ stateDir, companion, supervisor });
    try {
      restarted.attach(adapter);
      await restarted.saveSettings({});
      expect(restarted.read().requested.mode).toBe('fixed');
      expect(restarted.read().status.state).toBe('disabled');
      expect(calls).toContain('release');
      expect(calls).not.toContain('resume');
      expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual({
        mode: 'fixed',
        modelIds: [model],
      });
    } finally {
      await restarted.stop();
    }
  }, { existing: previous });
});


async function waitForStatus(controller, state, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (controller.read().status.state === state) return;
    await Bun.sleep(10);
  }
  expect(controller.read().status.state).toBe(state);
}

test('diagnostics report versions, counts, consistency and the last confirmed sync', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-menu-diag-'));
  const model = 'group/deepseek';
  let syncCalls = 0, stopCalls = 0, mode = null;
  const companion = {
    async assertCanOwn() {},
    async sync() {
      syncCalls++;
      return { readiness: 'ready', sync: 'synced', importedCount: 1, changed: syncCalls === 1 };
    },
    async release() { return { released: true }; },
  };
  const supervisor = {
    async ensureStarted() { return { state: 'native_menu_supervisor_ready' }; },
    status() { return { state: 'native_menu_supervisor_ready', endpoint: { version: '1.1.24', buildId: '1.1.24-9d83201' } }; },
    async stopBundled() { stopCalls++; return { stopped: true }; },
  };
  const adapter = {
    locked: true,
    readNativeMenuConnection: () => ({ enabled: true }),
    readNativeMenuCatalog: async () => ({ data: [{ id: model, context_window: 64000 }] }),
    applyNativeMenu: async ({ modelIds }) => ({ ready: true, endpoint: 'http://127.0.0.1:3457/v1', modelIds }),
    setNativeMenuMode(value) { mode = value; },
    nativeMenuEnvironment: () => ({ desktopRunning: true, desktopVersion: '3.2.33.50', runtimeVersion: '1.0.22' }),
    pluginConflict: () => ({ conflict: false, plugins: [] }),
  };
  const controller = await createNativeMenuController({
    stateDir, companion, supervisor, followVisible: true, reconcileIntervalMs: 20,
  });
  try {
    controller.attach(adapter);
    await waitForStatus(controller, 'ready');
    const first = controller.read();
    expect(first.diagnostics.gateway).toEqual({ connected: true, catalog: true });
    expect(first.diagnostics.desktop).toEqual({
      running: true, version: '3.2.33.50', runtimeVersion: '1.0.22',
    });
    expect(first.diagnostics.backend).toEqual({
      state: 'running', running: true, version: '1.1.24',
    });
    expect(first.diagnostics.compatibility).toEqual({ state: 'supported', reason: '' });
    expect(first.diagnostics.visibleModels).toBe(1);
    expect(first.diagnostics.importedModels).toBe(1);
    expect(first.diagnostics.consistency).toBe('consistent');
    expect(first.diagnostics.lastSyncAt).toBeGreaterThan(0);
    expect(first.diagnostics.conflict).toEqual({ detected: false, plugin: '' });
    const syncedAt = first.diagnostics.lastSyncAt;
    await Bun.sleep(60);
    expect(controller.read().diagnostics.lastSyncAt).toBe(syncedAt);

    const exported = controller.readDiagnostics();
    expect(exported.schemaVersion).toBe(1);
    expect(exported.mode).toBe('native');
    expect(exported.desktop.version).toBe('3.2.33.50');
    expect(JSON.stringify(exported)).not.toContain('fixture-secret');

    const restarted = await controller.restartBackend();
    expect(restarted.status.state).toBe('ready');
    expect(stopCalls).toBe(1);
    expect(syncCalls).toBeGreaterThanOrEqual(2);

    const restored = await controller.restoreConnection();
    expect(restored.requested.mode).toBe('fixed');
    expect(restored.status.state).toBe('disabled');
    expect(mode).toBe(false);

    const reloaded = await createNativeMenuController({ stateDir, followVisible: true });
    expect(reloaded.read().requested.mode).toBe('fixed');
    expect(reloaded.read().diagnostics.lastSyncAt).toBe(syncedAt);
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test('plugin conflicts and incompatible or unverified Kimi versions pause directory writes', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-menu-compat-'));
  const model = 'group/deepseek';
  let syncCalls = 0, conflict = false, version = '3.2.33', runtimeVersion = '2.0.0', forwardingReady = false;
  let result = { readiness: 'blocked', sync: 'failed', syncReason: 'foreign_model' };
  const companion = {
    async assertCanOwn() {},
    async sync() { syncCalls++; return result; },
    async release() { return { released: true }; },
  };
  const supervisor = {
    async ensureStarted() { return { state: 'native_menu_supervisor_ready' }; },
    status() { return { state: 'native_menu_supervisor_ready', endpoint: { version: '1.1.24' } }; },
    async stopBundled() { return { stopped: true }; },
  };
  const adapter = {
    locked: true,
    readNativeMenuConnection: () => ({ enabled: true }),
    readNativeMenuCatalog: async () => ({ data: [{ id: model, context_window: 64000 }] }),
    applyNativeMenu: async ({ modelIds }) => ({ ready: true, endpoint: 'http://127.0.0.1:3457/v1', modelIds }),
    setNativeMenuMode() {},
    nativeMenuEnvironment: () => ({ desktopRunning: true, desktopVersion: version, runtimeVersion }),
    verifyNativeMenuForwarding: async () => ({ ready: forwardingReady }),
    pluginConflict: () => conflict
      ? { conflict: true, plugins: [{ name: '@magpie-community/kimi-desktop' }] }
      : { conflict: false, plugins: [] },
  };
  const controller = await createNativeMenuController({
    stateDir, companion, supervisor, followVisible: true, reconcileIntervalMs: 20,
  });
  try {
    controller.attach(adapter);
    await waitForStatus(controller, 'native_menu_kimi_incompatible');
    expect(syncCalls).toBe(0);
    expect(controller.read().diagnostics.compatibility).toEqual({
      state: 'incompatible', reason: 'kimi_runtime_version_unsupported',
    });

    runtimeVersion = '1.0.22';
    version = '3.2.40';
    await waitForStatus(controller, 'native_menu_kimi_runtime_unverified');
    expect(syncCalls).toBe(0);
    await Bun.sleep(80);
    expect(syncCalls).toBe(0);

    forwardingReady = true;
    await controller.resync();
    expect(controller.read().status.state).toBe('native_menu_kimi_runtime_unverified');
    expect(syncCalls).toBe(1);
    const callsAfterProbe = syncCalls;
    await Bun.sleep(80);
    expect(syncCalls).toBe(callsAfterProbe);

    result = { readiness: 'ready', sync: 'synced', importedCount: 1 };
    const resynced = await controller.resync();
    expect(resynced.status.state).toBe('ready');
    expect(resynced.diagnostics.compatibility.state).toBe('verified_runtime');
    expect(resynced.diagnostics.consistency).toBe('consistent');

    conflict = true;
    await waitForStatus(controller, 'native_menu_plugin_conflict');
    const callsAfterConflict = syncCalls;
    await Bun.sleep(80);
    expect(syncCalls).toBe(callsAfterConflict);
    expect(controller.read().diagnostics.conflict).toEqual({
      detected: true, plugin: '@magpie-community/kimi-desktop',
    });
    const reloaded = await createNativeMenuController({ stateDir, followVisible: true });
    expect(reloaded.read().requested.mode).toBe('native');
    expect(reloaded.read().status.state).toBe('native_menu_sync_pending');
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test('fixed mode releases residual owned rows once through the bundled runtime', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-menu-residue-'));
  await fs.writeFile(path.join(stateDir, 'native-menu.json'), JSON.stringify({ mode: 'fixed', modelIds: [] }));
  await fs.writeFile(path.join(stateDir, 'native-menu-companion.json'), '{}');
  let releases = 0, stops = 0, starts = 0;
  const companion = {
    async assertCanOwn() {},
    async sync() { throw new Error('unexpected sync'); },
    async release() { releases++; return { released: true }; },
  };
  const supervisor = {
    async ensureStarted() { starts++; return { state: 'native_menu_supervisor_ready' }; },
    status() { return { state: 'native_menu_supervisor_stopped' }; },
    async stopBundled() { stops++; return { stopped: true }; },
  };
  const controller = await createNativeMenuController({
    stateDir, companion, supervisor, followVisible: true, reconcileIntervalMs: 20,
  });
  try {
    controller.attach({ locked: true, readNativeMenuConnection: () => ({ enabled: false }), setNativeMenuMode() {} });
    const deadline = Date.now() + 3000;
    while (releases === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(releases).toBe(1);
    expect(starts).toBe(1);
    expect(stops).toBe(1);
    await Bun.sleep(80);
    expect(releases).toBe(1);
    expect(controller.read().requested.mode).toBe('fixed');
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});


test('a failed background stop keeps runtime ownership and retries the stop in fixed mode', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-menu-stop-retry-'));
  const ownershipFile = path.join(stateDir, 'native-menu-companion.json');
  await fs.writeFile(ownershipFile, '{}');
  await fs.writeFile(path.join(stateDir, 'native-menu.json'), JSON.stringify({ mode: 'fixed', modelIds: [] }));
  let clock = 1000, starts = 0, releases = 0, stops = 0;
  const companion = {
    async release() {
      releases++;
      await fs.rm(ownershipFile, { force: true });
      return { released: true };
    },
  };
  const supervisor = {
    async ensureStarted() { starts++; return { state: 'native_menu_supervisor_ready' }; },
    status() { return { state: 'native_menu_supervisor_ready' }; },
    async stopBundled() { stops++; return { stopped: stops > 1 }; },
  };
  const controller = await createNativeMenuController({
    stateDir, companion, supervisor, followVisible: true, reconcileIntervalMs: 20,
    now: () => clock,
  });
  try {
    controller.attach({
      locked: true, readNativeMenuConnection: () => ({ enabled: false }), setNativeMenuMode() {},
    });
    const firstDeadline = Date.now() + 3000;
    while (stops === 0 && Date.now() < firstDeadline) await Bun.sleep(10);
    expect(starts).toBe(1);
    expect(releases).toBe(1);
    expect(stops).toBe(1);
    expect(controller.read().requested.mode).toBe('fixed');
    await Bun.sleep(60);
    expect(stops).toBe(1);

    clock += 31000;
    const secondDeadline = Date.now() + 3000;
    while (stops < 2 && Date.now() < secondDeadline) await Bun.sleep(10);
    expect(starts).toBe(1);
    expect(releases).toBe(1);
    expect(stops).toBe(2);
    await Bun.sleep(60);
    expect(stops).toBe(2);
  } finally {
    await controller.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});
