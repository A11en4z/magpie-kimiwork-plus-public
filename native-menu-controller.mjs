import { createHash, randomBytes } from 'node:crypto';
import {
  promises as fs,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { compileNativeMenuModels } from './native-menu-catalog.mjs';
import { STALE_NATIVE_CATALOG } from './native-menu-companion.mjs';
import { evaluateKimiCompatibility } from './kimi-compatibility.mjs';

const CONFIG_FILE = 'native-menu.json';
const API_KEY_FILE = 'native-menu-key';
const PREPARATION_STATE_FILE = 'native-menu-preparation.json';
const ROUTE_REPAIR_STATE_FILE = 'native-menu-route-repair.json';
const LAST_SYNC_FILE = 'native-menu-last-sync.json';
const RECONCILE_INTERVAL_MS = 5000;
const CONNECTION_CONFIRM_MS = 20000;
const NATIVE_SYNC_RETRY_MS = 60000;
const FIXED = { mode: 'fixed', modelIds: [] };
const VISIBLE = { mode: 'native', modelIds: [] };
const NATIVE_PREPARATION_REASONS = new Set(['native_prepare_required', 'native_import_feature_disabled']);
const NATIVE_ROUTE_IDENTITY_REASON = 'base_url_changed';
const NATIVE_OFFLINE_SYNC_REASONS = new Set(['kimi_not_running', 'native_sync_deferred_offline']);
const RUNTIME_PROBE_FAILURE_REASONS = new Set([
  'foreign_model', 'foreign_provider', 'native_readback_unverified', 'native_import_feature_disabled',
]);
const ROUTE_REPAIR_STATES = new Set([
  'repairing',
  'repaired',
  'restart_required',
  'failed_manual',
]);
const PREPARATION_STATES = new Set(['dispatching', 'dispatched', 'failed_manual']);
const safeCode = (value, fallback) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)
  ? value : fallback;
const fail = code => Object.assign(new Error(code), { code });
const fallbackRouteRepairEvidenceKey = reason =>
  createHash('sha256').update(`native-menu-route:${reason}`).digest('hex');
const routeRepairEvidenceKey = value =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;

function sameOrderedModelIds(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const seen = new Set();
  return actual.every((id, index) => {
    if (typeof id !== 'string' || seen.has(id) || id !== expected[index]) return false;
    seen.add(id);
    return true;
  });
}

function validPreference(value, followVisible = false) {
  return (value?.mode === 'native' || value?.mode === 'fixed') && Array.isArray(value.modelIds)
    && value.modelIds.length <= 500 && new Set(value.modelIds).size === value.modelIds.length
    && value.modelIds.every(id => typeof id === 'string' && id.length <= 1024
      && /^[^\x00-\x20/]+\/[^\x00-\x20]+$/.test(id))
    && (value.mode !== 'native' || followVisible || value.modelIds.length > 0)
    && (value.releasePending === undefined || (value.mode === 'native' && value.releasePending === true))
    && (value.shutdownReleasePending === undefined
      || (value.mode === 'native' && value.shutdownReleasePending === true));
}

async function loadPreference(file, followVisible) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!validPreference(value, followVisible)) throw fail('native_menu_config_invalid');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return followVisible ? VISIBLE : FIXED;
    throw error;
  }
}

async function savePreference(file, value) {
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  try { await fs.rename(temp, file); }
  finally { await fs.unlink(temp).catch(() => {}); }
}

function validRouteRepairState(value) {
  return value && value.schemaVersion === 1
    && typeof value.evidenceKey === 'string'
    && /^[a-f0-9]{64}$/.test(value.evidenceKey)
    && ROUTE_REPAIR_STATES.has(value.state)
    && Number.isSafeInteger(value.updatedAt)
    && value.updatedAt > 0;
}

function validPreparationState(value) {
  return value && value.schemaVersion === 1
    && typeof value.evidenceKey === 'string'
    && /^[a-f0-9]{64}$/.test(value.evidenceKey)
    && PREPARATION_STATES.has(value.state)
    && Number.isSafeInteger(value.updatedAt)
    && value.updatedAt > 0;
}

async function loadRouteRepairState(file) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!validRouteRepairState(value)) throw fail('native_menu_route_repair_state_invalid');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function saveRouteRepairState(file, value) {
  if (!validRouteRepairState(value)) throw fail('native_menu_route_repair_state_invalid');
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  try { await fs.rename(temp, file); }
  finally { await fs.unlink(temp).catch(() => {}); }
}

async function loadPreparationState(file) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!validPreparationState(value)) throw fail('native_menu_preparation_state_invalid');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function savePreparationState(file, value) {
  if (!validPreparationState(value)) throw fail('native_menu_preparation_state_invalid');
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  try { await fs.rename(temp, file); }
  finally { await fs.unlink(temp).catch(() => {}); }
}

function savePreferenceSync(file, value) {
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    try { unlinkSync(temp); } catch { /* Rename already consumed the temporary file. */ }
  }
}

async function readApiKey(file) {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink()) throw fail('native_menu_key_invalid');
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const handle = await fs.open(file, fs.constants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 64 || stat.size > 65
        || (before.dev !== stat.dev || before.ino !== stat.ino)) {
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

async function loadOrCreateApiKey(stateDir) {
  const file = path.join(stateDir, API_KEY_FILE);
  for (;;) {
    try {
      return await readApiKey(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    const candidate = randomBytes(32).toString('hex');
    const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(candidate + '\n', 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      try {
        await fs.link(temporary, file);
      } catch (error) {
        if (error?.code === 'EEXIST') continue;
        throw error;
      }
      return candidate;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error?.code === 'EEXIST') continue;
      throw error;
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }
}

export async function createNativeMenuController({
  stateDir, companion, supervisor, legacyGuard, followVisible = false, handoff = false,
  companionStateDir = stateDir, now = Date.now, reconcileIntervalMs = RECONCILE_INTERVAL_MS,
}) {
  const file = path.join(stateDir, CONFIG_FILE);
  const preparationFile = path.join(stateDir, PREPARATION_STATE_FILE);
  const routeRepairFile = path.join(stateDir, ROUTE_REPAIR_STATE_FILE);
  let invalid = false;
  const initial = await loadPreference(file, followVisible).catch(() => {
    invalid = true;
    return FIXED;
  });
  let routeRepairInvalid = false;
  let routeRepairState = await loadRouteRepairState(routeRepairFile).catch(() => {
    routeRepairInvalid = true;
    return null;
  });
  let preparationInvalid = false;
  let preparationState = await loadPreparationState(preparationFile).catch(() => {
    preparationInvalid = true;
    return null;
  });
  let preference = initial;
  let lastSyncAt = 0;
  try {
    const saved = JSON.parse(await fs.readFile(path.join(stateDir, LAST_SYNC_FILE), 'utf8'));
    if (saved?.schemaVersion === 1 && Number.isSafeInteger(saved.lastSyncAt) && saved.lastSyncAt > 0) {
      lastSyncAt = saved.lastSyncAt;
    }
  } catch { /* No previous confirmed synchronization. */ }
  let status = { state: invalid ? 'native_menu_config_invalid'
    : initial.releasePending ? 'native_menu_release_pending'
      : initial.shutdownReleasePending ? 'native_menu_shutdown_release_pending'
        : initial.mode === 'native' ? 'native_menu_sync_pending' : 'disabled' };
  let pending;
  let timer;
  let adapter;
  let closed = false;
  let workspaceReleased = initial === VISIBLE;
  let resumePendingUntil = 0;
  let reusedEndpoint;
  let runtimeClaimed = false;
  let unavailableConnection;
  let connectionReleasePending = '';
  let legacyStartupRemoved = false;
  let preparationRetryRequested = false;
  let routeRepairRetryRequested = false;
  let nativeSyncRetryAt = 0;
  let visibleModelCount = null;
  let lastImportedCount = null;
  let modelConsistency = 'unknown';
  let lastCheckedAt = 0;
  let runtimeVerified = false;
  let runtimeProbeFailed = false;
  let fixedResidueChecked = false;
  let fixedResidueNextAt = 0;
  let previousReady = false;
  let apiKeyPromise;
  const apiKey = () => {
    apiKeyPromise ??= loadOrCreateApiKey(stateDir).catch(error => {
      apiKeyPromise = null;
      throw error;
    });
    return apiKeyPromise;
  };

  function compatibilityNow() {
    if (typeof adapter?.nativeMenuEnvironment !== 'function') {
      return { state: 'supported', reason: '', allowWrites: true, desktopVersion: '', runtimeVersion: '' };
    }
    let environment = {};
    try { environment = adapter.nativeMenuEnvironment() || {}; } catch { environment = {}; }
    return evaluateKimiCompatibility({
      version: environment.desktopVersion,
      runtimeVersion: environment.runtimeVersion,
      runtimeVerified,
      probeFailed: runtimeProbeFailed,
    });
  }

  function backendSnapshot() {
    let raw = null;
    try { raw = typeof supervisor?.status === 'function' ? supervisor.status() : null; } catch { raw = null; }
    if (!raw || typeof raw !== 'object') return { state: 'unverified', running: false, version: '' };
    const state = raw.state === 'native_menu_supervisor_ready' ? 'running'
      : typeof raw.state === 'string' ? raw.state.replace(/^native_menu_supervisor_/, '') : 'unknown';
    const version = [raw.endpoint?.version, raw.endpoint?.buildId, raw.installation?.buildId]
      .find(value => typeof value === 'string' && value) || '';
    return { state: safeCode(state, 'unknown'), running: state === 'running', version: version.slice(0, 80) };
  }

  function diagnosticsSnapshot() {
    let gatewayConnected = false;
    try { gatewayConnected = adapter?.readNativeMenuConnection?.().enabled === true; } catch { gatewayConnected = false; }
    let environment = {};
    try { environment = typeof adapter?.nativeMenuEnvironment === 'function' ? adapter.nativeMenuEnvironment() || {} : {}; } catch { environment = {}; }
    const compatibility = compatibilityNow();
    let conflict = null;
    try { conflict = typeof adapter?.pluginConflict === 'function' ? adapter.pluginConflict() : null; } catch { conflict = null; }
    const conflictPlugins = Array.isArray(conflict?.plugins) ? conflict.plugins : [];
    const conflictPlugin = conflictPlugins.length && typeof conflictPlugins[0]?.name === 'string'
      ? conflictPlugins[0].name.slice(0, 120) : '';
    return {
      gateway: { connected: gatewayConnected, catalog: visibleModelCount !== null },
      desktop: {
        running: environment.desktopRunning === true,
        version: typeof environment.desktopVersion === 'string' ? environment.desktopVersion.slice(0, 64) : '',
        runtimeVersion: typeof environment.runtimeVersion === 'string' ? environment.runtimeVersion.slice(0, 64) : '',
      },
      backend: backendSnapshot(),
      compatibility: { state: compatibility.state, reason: compatibility.reason || '' },
      conflict: { detected: conflict?.conflict === true, plugin: conflictPlugin },
      visibleModels: Number.isSafeInteger(visibleModelCount) && visibleModelCount >= 0 ? visibleModelCount : null,
      importedModels: Number.isSafeInteger(lastImportedCount) && lastImportedCount >= 0 ? lastImportedCount : null,
      consistency: modelConsistency,
      lastSyncAt: Number.isSafeInteger(lastSyncAt) && lastSyncAt > 0 ? lastSyncAt : null,
      checkedAt: Number.isSafeInteger(lastCheckedAt) && lastCheckedAt > 0 ? lastCheckedAt : null,
      reason: typeof status.reason === 'string' ? status.reason : '',
    };
  }

  function read() {
    return {
      requested: { mode: preference.mode, modelIds: followVisible ? [] : [...preference.modelIds],
        ...(followVisible ? { followVisible: true } : {}) },
      status: { ...status },
      diagnostics: diagnosticsSnapshot(),
    };
  }

  function readDiagnostics() {
    return {
      schemaVersion: 1,
      generatedAt: new Date(now()).toISOString(),
      mode: preference.mode,
      ...diagnosticsSnapshot(),
    };
  }

  async function saveLastSync() {
    const file = path.join(stateDir, LAST_SYNC_FILE);
    const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify({ schemaVersion: 1, lastSyncAt }) + '\n', {
        flag: 'wx', mode: 0o600,
      });
      await fs.rename(temporary, file);
    } catch { /* The next confirmed synchronization retries the timestamp. */ }
    finally { await fs.unlink(temporary).catch(() => {}); }
  }

  async function noteSyncResult(result, expectedCount) {
    const imported = Number.isSafeInteger(result?.importedCount) && result.importedCount >= 0
      ? result.importedCount : null;
    lastImportedCount = imported;
    if (result?.readiness === 'ready') {
      modelConsistency = imported === null ? 'unknown'
        : imported === expectedCount ? 'consistent' : 'mismatch';
      const synchronized = !previousReady || result.changed === true || result.posted === true
        || result.credentialRefreshed === true;
      if (synchronized) {
        lastSyncAt = now();
        await saveLastSync();
      }
      previousReady = true;
    } else {
      previousReady = false;
      if (result?.syncReason === STALE_NATIVE_CATALOG
          || (imported !== null && imported !== expectedCount)) modelConsistency = 'mismatch';
      else modelConsistency = 'unknown';
    }
  }

  function report(state, extra = {}) {
    status = { state, ...extra };
    lastCheckedAt = now();
    if (preference.mode === 'native' && adapter?.nativeMenuState?.ready && adapter.report) {
      const code = state === 'ready' ? 'native_menu_ready' : state;
      adapter.report(code, { models: adapter.nativeMenuState.modelIds.length,
        signedRoles: adapter.nativeMenuState.roleBindingsReady === true,
        ...(status.reason ? { reason: status.reason } : {}) });
    }
    return read();
  }

  function routeRepairStatus() {
    return routeRepairState?.state ? { routeRepairState: routeRepairState.state } : {};
  }

  async function recordRouteRepair(evidenceKey, state) {
    const next = {
      schemaVersion: 1,
      evidenceKey,
      state,
      updatedAt: Date.now(),
    };
    await saveRouteRepairState(routeRepairFile, next);
    routeRepairState = next;
    routeRepairInvalid = false;
    return next;
  }

  async function recordPreparation(evidenceKey, state) {
    const next = {
      schemaVersion: 1,
      evidenceKey,
      state,
      updatedAt: Date.now(),
    };
    await savePreparationState(preparationFile, next);
    preparationState = next;
    preparationInvalid = false;
    return next;
  }

  function preparationEvidenceKey(result) {
    const supervisorStatus = supervisor?.status?.() ?? {};
    const installation = supervisorStatus.installation ?? {};
    return createHash('sha256').update(JSON.stringify({
      schemaVersion: 1,
      reason: safeCode(result?.syncReason, 'native_prepare_required'),
      readiness: safeCode(result?.readiness, 'blocked'),
      sync: safeCode(result?.sync, 'failed'),
      takeover: safeCode(result?.takeover, 'disabled'),
      buildId: typeof installation.buildId === 'string' ? installation.buildId : '',
      root: typeof installation.root === 'string' ? installation.root : '',
    })).digest('hex');
  }

  // Wait for the predecessor while ensuring rejections cannot poison the queue.
  function serialize(task) {
    const result = (pending || Promise.resolve()).then(task, task);
    pending = result;
    return result;
  }

  async function assertCanOwn() {
    if (!companion) throw fail('native_menu_unavailable');
    return companion.assertCanOwn();
  }

  async function ensureRuntime(adoptOnly = false) {
    if (!companion) throw fail('native_menu_unavailable');
    if (!supervisor) return;
    if (handoff && !adoptOnly) await apiKey();
    const result = await supervisor.ensureStarted(adoptOnly ? { adoptOnly: true } : undefined);
    if (result?.state !== 'native_menu_supervisor_ready') {
      if (adoptOnly) return;
      throw fail(safeCode(result?.reason, 'native_menu_companion_start_failed'));
    }
    if (!runtimeClaimed && result.resumed === true) {
      resumePendingUntil = now() + CONNECTION_CONFIRM_MS;
      reusedEndpoint = result.endpoint;
      workspaceReleased = false;
    }
    runtimeClaimed = true;
  }

  async function clearLegacyStartup() {
    if (legacyStartupRemoved) return;
    const result = await supervisor?.removeManagedStartup?.();
    if (result && !result.removed
        && !['not_owned', 'state_missing', 'already_absent', 'value_changed'].includes(result.reason)) {
      throw fail('native_menu_startup_release_pending');
    }
    legacyStartupRemoved = true;
  }

  async function ensureCompanion() {
    if (legacyGuard) {
      try { await legacyGuard.prepare(); }
      catch (error) {
        if (supervisor?.status?.()?.service?.mode === 'bundled') {
          await supervisor.stopBundled?.().catch(() => {});
        }
        throw error;
      }
      await clearLegacyStartup();
    }
    await ensureRuntime();
  }

  async function compileSelection(settings, selection, { allowMissing = false } = {}) {
    if (!settings.enabled) throw fail('native_menu_not_connected');
    const catalog = await adapter.readNativeMenuCatalog();
    const rows = Array.isArray(catalog) ? catalog : catalog?.data ?? catalog?.models;
    let availableModelIds = followVisible && Array.isArray(rows)
      ? rows.map(row => row?.id) : [...selection];
    let missingModelIds = [];
    let models;
    try {
      models = compileNativeMenuModels(catalog, availableModelIds);
    } catch (error) {
      if (!allowMissing || error?.code !== 'native_menu_model_missing') throw error;
      // compileNativeMenuModels has already validated every source row before
      // reporting a missing selection. Filter from that catalog shape here so
      // a removed preference can degrade to the models that still exist.
      const live = new Set(rows.map(row => row.id));
      availableModelIds = selection.filter(id => live.has(id));
      missingModelIds = selection.filter(id => !live.has(id));
      models = compileNativeMenuModels(catalog, availableModelIds);
    }
    if (models.some(model => model.contextWindow === null)) throw fail('native_menu_model_context_required');
    return { models, availableModelIds, missingModelIds, visibleCount: rows.length };
  }

  async function closeNativeBridge() {
    try {
      if (handoff) await adapter.applyNativeMenu({ enabled: true, modelIds: [] });
      else adapter.setNativeMenuMode(false);
      return true;
    } catch {
      return false;
    }
  }

  function syncDetails(result) {
    return {
      readiness: safeCode(result.readiness, 'pending'),
      sync: safeCode(result.sync, 'pending'),
      takeover: safeCode(result.takeover, 'disabled'),
      automatic: result.automatic === true,
      ...(['foreign_model', 'foreign_provider', 'native_readback_unverified', STALE_NATIVE_CATALOG]
        .includes(result.syncReason) ? { reason: result.syncReason } : {}),
      ...(Number.isSafeInteger(result.importedCount) ? { importedCount: result.importedCount } : {}),
    };
  }

  async function releaseWorkspace() {
    if (handoff && supervisor?.beginBundledStop) {
      const result = await supervisor.beginBundledStop();
      if (!result?.marked) throw fail('native_menu_release_pending');
    }
    return companion.release();
  }

  async function stopRuntime() {
    const stopped = await supervisor?.stopBundled?.();
    if (stopped?.stopped === false) throw fail('native_menu_bundled_stop_pending');
    runtimeClaimed = false;
    resumePendingUntil = 0;
    reusedEndpoint = undefined;
  }

  async function releaseForFixed() {
    if (!companion) throw fail('native_menu_unavailable');
    if (legacyGuard) {
      await legacyGuard.prepare({ cleanupOnly: true });
      if (!handoff || !runtimeClaimed) await ensureRuntime();
    }
    const result = await releaseWorkspace();
    if (!result.released) return report('native_menu_release_pending', syncDetails(result));
    await clearLegacyStartup();
    await stopRuntime();
    const next = { mode: 'fixed', modelIds: preference.modelIds };
    await savePreference(file, next);
    preference = next;
    workspaceReleased = true;
    connectionReleasePending = '';
    fixedResidueChecked = true;
    lastImportedCount = null;
    modelConsistency = 'unknown';
    previousReady = false;
    adapter.setNativeMenuMode(false);
    return report('disabled');
  }

  async function cleanupFixedResidue() {
    if (!companion || typeof companion.release !== 'function') {
      fixedResidueChecked = true;
      return;
    }
    if (runtimeClaimed) {
      if (now() < fixedResidueNextAt) return;
      try {
        await stopRuntime();
        fixedResidueChecked = true;
      } catch {
        fixedResidueNextAt = now() + 30000;
      }
      return;
    }
    if (fixedResidueChecked) return;
    if (now() < fixedResidueNextAt) return;
    const ownershipFile = path.join(companionStateDir, 'native-menu-companion.json');
    const ownershipExists = await fs.lstat(ownershipFile)
      .then(info => info.isFile() && !info.isSymbolicLink()).catch(() => false);
    if (!ownershipExists) {
      fixedResidueChecked = true;
      return;
    }
    try {
      if (supervisor?.ensureStarted) await ensureRuntime();
      const result = await companion.release();
      if (result?.released) {
        workspaceReleased = true;
        if (runtimeClaimed) {
          try { await stopRuntime(); }
          catch {
            fixedResidueNextAt = now() + 30000;
            return;
          }
        }
        connectionReleasePending = '';
        adapter.setNativeMenuMode?.(false);
        fixedResidueChecked = true;
        return;
      }
      fixedResidueNextAt = now() + 30000;
    } catch {
      fixedResidueNextAt = now() + 30000;
    }
  }

  async function releaseInactiveConnection(code) {
    if (followVisible) await adapter.applyNativeMenu({ enabled: true, modelIds: [] });
    if (companion && !workspaceReleased) {
      if (legacyGuard && (!handoff || !runtimeClaimed)) await ensureRuntime();
      const result = await releaseWorkspace();
      if (!result.released) return report('native_menu_release_pending', syncDetails(result));
      await stopRuntime();
      if (preference.shutdownReleasePending) {
        const next = { ...preference };
        delete next.shutdownReleasePending;
        await savePreference(file, next);
        preference = next;
      }
      workspaceReleased = true;
      lastImportedCount = null;
      modelConsistency = 'unknown';
      previousReady = false;
    }
    connectionReleasePending = '';
    return report(code);
  }

  async function reconcile(recoveryPreference, {
    allowMissing = true,
    rejectSelectionErrors = false,
    forceRetry = false,
  } = {}) {
    const desired = recoveryPreference ?? preference;
    if (closed || invalid || desired.mode !== 'native' || !adapter?.locked) {
      if (!closed && !invalid && desired.mode === 'fixed' && adapter?.locked) await cleanupFixedResidue();
      return read();
    }
    let selectionValidated = false;
    try {
      if (preference.releasePending) return await releaseForFixed();
      if (connectionReleasePending) {
        // Finish a marked stop before reclaiming the workspace, even after reconnect.
        if (handoff && !runtimeClaimed) await ensureRuntime(true);
        return await releaseInactiveConnection(connectionReleasePending);
      }
      const compatibility = compatibilityNow();
      if (compatibility.state === 'incompatible') {
        return report(compatibility.reason === 'kimi_runtime_unverified'
          ? 'native_menu_kimi_runtime_unverified' : 'native_menu_kimi_incompatible', {
          readiness: 'blocked', sync: 'blocked', takeover: 'disabled',
          reason: compatibility.reason,
        });
      }
      const conflict = typeof adapter?.pluginConflict === 'function' ? adapter.pluginConflict() : null;
      if (conflict?.conflict) return report('native_menu_plugin_conflict');
      if (handoff && !runtimeClaimed) await ensureRuntime(true);
      const settings = adapter.readNativeMenuConnection();
      if (!settings.enabled) {
        visibleModelCount = null;
        lastImportedCount = null;
        modelConsistency = 'unknown';
        previousReady = false;
      }
      const selection = settings.enabled
        ? await compileSelection(settings, desired.modelIds, { allowMissing }) : null;
      if (selection) visibleModelCount = selection.visibleCount;
      if (!selection || (followVisible && selection.availableModelIds.length === 0)) {
        const code = selection ? 'native_menu_catalog_empty' : 'native_menu_not_connected';
        if (handoff && !workspaceReleased) {
          if (unavailableConnection?.code !== code) unavailableConnection = { code, since: now() };
          if (now() - unavailableConnection.since < CONNECTION_CONFIRM_MS) {
            return report('native_menu_sync_pending');
          }
        }
        if (handoff) connectionReleasePending = code;
        return await releaseInactiveConnection(code);
      }
      unavailableConnection = undefined;
      selectionValidated = true;
      if (!selection.availableModelIds.length) {
        return report('native_menu_model_missing', {
          missingModelIds: [...selection.missingModelIds],
        });
      }
      try {
        await ensureCompanion();
        workspaceReleased = false;
        if (!desired.shutdownReleasePending) await assertCanOwn();
      }
      catch (error) {
        if (error?.code !== 'native_menu_release_pending') throw error;
        const result = await companion.release();
        if (!result.released) return report('native_menu_release_pending', syncDetails(result));
        return report('native_menu_sync_pending');
      }
      const bridge = await adapter.applyNativeMenu({
        enabled: true, apiKey: await apiKey(), modelIds: selection.availableModelIds,
      });
      const missingDetails = selection.missingModelIds.length
        ? { missingModelIds: [...selection.missingModelIds] } : {};
      if (handoff && !bridge?.ready) return report(safeCode(bridge?.code, 'native_menu_bridge_unavailable'));
      if (!sameOrderedModelIds(bridge?.modelIds, selection.availableModelIds)) {
        const closed = await closeNativeBridge();
        return report('native_menu_model_missing', {
          ...missingDetails,
          bridgeModelMismatch: true,
          ...(closed ? {} : { bridgeCloseFailed: true }),
        });
      }
      if (!bridge.ready) return report(safeCode(bridge.code, 'native_menu_bridge_unavailable'));
      if (compatibility.state === 'unverified' && typeof adapter.verifyNativeMenuForwarding === 'function') {
        let forwarding = null;
        try { forwarding = await adapter.verifyNativeMenuForwarding(); } catch { forwarding = null; }
        if (forwarding?.ready !== true) {
          runtimeProbeFailed = true;
          return report('native_menu_kimi_runtime_unverified', {
            readiness: 'blocked', sync: 'blocked', takeover: 'disabled',
            reason: 'kimi_runtime_unverified',
          });
        }
      }
      let result;
      if (desired.shutdownReleasePending) {
        try {
          if (typeof companion.resumeManagedWorkspace !== 'function') {
            throw fail('native_menu_resume_unavailable');
          }
          const syncInput = {
            baseURL: bridge.endpoint,
            apiKey: await apiKey(),
            models: selection.models,
            managed: desired.managed === true,
          };
          result = await companion.resumeManagedWorkspace(syncInput);
          // A returned snapshot means the interrupted release transaction was
          // settled safely. Directory readiness is a separate obligation and is
          // handled by the normal blocked/pending branches below.
          const next = { ...desired, managed: true };
          delete next.shutdownReleasePending;
          await savePreference(file, next);
          preference = next;
        } catch (error) {
          await closeNativeBridge();
          throw error;
        }
      } else {
        result = await companion.sync({
          baseURL: bridge.endpoint,
          apiKey: await apiKey(),
          models: selection.models,
          managed: desired.managed === true,
        }, { reusedEndpoint });
        reusedEndpoint = undefined;
      }
      const details = syncDetails(result);
      await noteSyncResult(result, selection.availableModelIds.length);
      if (compatibility.state === 'unverified') {
        if (result.readiness === 'ready') {
          runtimeVerified = true;
          runtimeProbeFailed = false;
        } else if (result.readiness === 'blocked'
            && RUNTIME_PROBE_FAILURE_REASONS.has(result.syncReason)) {
          runtimeProbeFailed = true;
          return report('native_menu_kimi_runtime_unverified', {
            ...details, ...missingDetails, reason: 'kimi_runtime_unverified',
          });
        }
      }
      const pendingState = selection.missingModelIds.length
        ? 'native_menu_model_missing' : 'native_menu_sync_pending';
      const failedState = selection.missingModelIds.length
        ? 'native_menu_model_missing' : 'native_menu_sync_failed';
      if (details.readiness === 'ready') resumePendingUntil = 0;
      if (now() < resumePendingUntil && !routeRepairRetryRequested && !preparationRetryRequested) {
        return report(pendingState, { ...details, ...missingDetails });
      }
      if (result.readiness === 'blocked'
          && result.syncReason === NATIVE_ROUTE_IDENTITY_REASON
          && supervisor?.repairBundledNativeRouteIdentity) {
        if (routeRepairInvalid) {
          return report('native_menu_route_repair_state_invalid', {
            ...details,
            ...missingDetails,
            ...routeRepairStatus(),
          });
        }
        let inspection = null;
        if (typeof supervisor.inspectBundledNativeRouteRepair === 'function') {
          try {
            inspection = await supervisor.inspectBundledNativeRouteRepair();
          } catch (error) {
            return report(safeCode(error?.code ?? error?.message,
              'native_menu_route_repair_inspection_failed'), {
              ...details,
              ...missingDetails,
              ...routeRepairStatus(),
            });
          }
        }
        if (inspection?.state === 'native_menu_supervisor_route_repaired') {
          await recordRouteRepair(
            routeRepairEvidenceKey(inspection.evidenceKey)
              ?? fallbackRouteRepairEvidenceKey(NATIVE_ROUTE_IDENTITY_REASON),
            'repaired',
          );
          return report(pendingState, {
            ...details,
            ...missingDetails,
            routeRepairState: 'repaired',
          });
        }
        if (inspection?.state === 'native_menu_supervisor_route_repair_not_eligible') {
          return report(pendingState, {
            ...details,
            ...missingDetails,
            routeRepairState: 'waiting',
          });
        }
        const evidenceKey = routeRepairEvidenceKey(inspection?.evidenceKey)
          ? inspection.evidenceKey
          : fallbackRouteRepairEvidenceKey(result.syncReason);
        const alreadyAttempted = routeRepairState?.evidenceKey === evidenceKey;
        if (alreadyAttempted && !routeRepairRetryRequested) {
          const attemptedState = routeRepairState.state === 'failed_manual'
            ? 'native_menu_route_repair_failed' : pendingState;
          return report(attemptedState, {
            ...details,
            ...missingDetails,
            routeRepairBlocked: true,
            ...routeRepairStatus(),
          });
        }
        try {
          await recordRouteRepair(evidenceKey, 'repairing');
          const repaired = await supervisor.repairBundledNativeRouteIdentity({ evidenceKey });
          if (repaired?.state === 'native_menu_supervisor_route_repair_restart_required') {
            await recordRouteRepair(evidenceKey, 'restart_required');
            return report(pendingState, {
              ...details,
              ...missingDetails,
              restartRequired: true,
              routeRepairState: 'restart_required',
            });
          }
          await recordRouteRepair(evidenceKey, 'repaired');
          return report(pendingState, {
            ...details,
            ...missingDetails,
            routeRepairState: 'repaired',
          });
        } catch (error) {
          await recordRouteRepair(evidenceKey, 'failed_manual').catch(() => {
            routeRepairInvalid = true;
          });
          return report(safeCode(error?.code ?? error?.message,
            'native_menu_route_repair_failed'), {
            ...details,
            ...missingDetails,
            routeRepairState: 'failed_manual',
          });
        }
      }
      if (result.readiness === 'blocked' && NATIVE_PREPARATION_REASONS.has(result.syncReason)) {
        if (preparationInvalid) {
          return report('native_menu_preparation_state_invalid', {
            ...details,
            ...missingDetails,
          });
        }
        const evidenceKey = preparationEvidenceKey(result);
        const alreadyAttempted = preparationState?.evidenceKey === evidenceKey
          && ['dispatched', 'failed_manual'].includes(preparationState.state);
        if (alreadyAttempted && !preparationRetryRequested) {
          const preparationState = selection.missingModelIds.length
            ? 'native_menu_model_missing'
            : result.syncReason === 'native_prepare_required'
              ? 'native_menu_preparation_required' : 'native_menu_feature_disabled';
          return report(preparationState, { ...details, ...missingDetails });
        }
        if (!supervisor?.prepareBundledNative) {
          return report('native_menu_preparation_required', {
            ...details,
            ...missingDetails,
          });
        }
        try {
          await recordPreparation(evidenceKey, 'dispatching');
          await supervisor.prepareBundledNative();
          await recordPreparation(evidenceKey, 'dispatched');
          return report(pendingState, { ...details, ...missingDetails });
        } catch (error) {
          await recordPreparation(evidenceKey, 'failed_manual').catch(() => {
            preparationInvalid = true;
          });
          return report(safeCode(error?.code ?? error?.message,
            'native_menu_preparation_required'), {
            ...details,
            ...missingDetails,
          });
        }
      }
      if (details.readiness === 'pending'
          && (result.syncReason === STALE_NATIVE_CATALOG
            || (result.sync === 'deferred_offline' && NATIVE_OFFLINE_SYNC_REASONS.has(result.syncReason)))
          && (forceRetry || Date.now() >= nativeSyncRetryAt)
          && supervisor?.retryBundledNativeSync) {
        try {
          const retried = await supervisor.retryBundledNativeSync();
          if (retried?.state === 'native_menu_supervisor_auto_sync_restart_required') {
            return report(pendingState, { ...details, ...missingDetails, restartRequired: true });
          }
          return report(pendingState, {
            ...details,
            ...missingDetails,
            retry: safeCode(retried?.state, 'native_menu_sync_retry_pending'),
          });
        } finally {
          nativeSyncRetryAt = Date.now() + NATIVE_SYNC_RETRY_MS;
        }
      }
      if (details.readiness === 'ready') {
        nativeSyncRetryAt = 0;
      }
      const state = selection.missingModelIds.length ? 'native_menu_model_missing'
        : details.readiness === 'ready' ? 'ready'
          : details.readiness === 'blocked' ? failedState : pendingState;
      return report(state, { ...details, ...missingDetails });
    } catch (error) {
      if (['native_menu_catalog_unavailable', 'native_menu_catalog_invalid',
        'native_menu_catalog_row_invalid', 'native_menu_catalog_duplicate'].includes(error?.code)) {
        visibleModelCount = null;
      }
      if (rejectSelectionErrors && !selectionValidated) throw error;
      return report(safeCode(error?.code ?? error?.message, 'native_menu_sync_failed'));
    }
  }

  async function saveLocked(patch) {
    if (closed || invalid || !adapter?.locked) throw fail('native_menu_settings_unavailable');
    const previous = preference;
    const next = { mode: patch.mode ?? previous.mode,
      modelIds: followVisible ? [] : patch.modelIds ?? previous.modelIds };
    if (!validPreference(next, followVisible)) throw fail('native_menu_model_ids_invalid');
    const explicitNativeSelection = next.mode === 'native'
      && (patch.mode === 'native' || Object.hasOwn(patch, 'modelIds'));
    if (previous.shutdownReleasePending) {
      if (next.mode === 'native') {
        const explicitModelIds = Object.hasOwn(patch, 'modelIds');
        if (explicitNativeSelection) {
          routeRepairRetryRequested = true;
          preparationRetryRequested = true;
          routeRepairInvalid = false;
          preparationInvalid = false;
          runtimeProbeFailed = false;
        }
        const reconciling = reconcile({ ...next, managed: true, shutdownReleasePending: true }, {
          allowMissing: !explicitModelIds,
          rejectSelectionErrors: explicitModelIds,
        });
        return explicitNativeSelection
          ? reconciling.finally(() => {
            routeRepairRetryRequested = false;
            preparationRetryRequested = false;
          })
          : reconciling;
      }
    }

    if (next.mode === 'native') {
      if (previous.releasePending) throw fail('native_menu_release_pending');
      await compileSelection(adapter.readNativeMenuConnection(), next.modelIds);
      await ensureCompanion();
      await assertCanOwn();
      const managedPreference = { ...next, managed: true };
      await savePreference(file, managedPreference);
      preference = managedPreference;
      if (explicitNativeSelection) {
        routeRepairRetryRequested = true;
        preparationRetryRequested = true;
        routeRepairInvalid = false;
        preparationInvalid = false;
        runtimeProbeFailed = false;
      }
      adapter.setNativeMenuMode(true);
      const reconciling = reconcile();
      return explicitNativeSelection
        ? reconciling.finally(() => {
          routeRepairRetryRequested = false;
          preparationRetryRequested = false;
        })
        : reconciling;
    }

    if (previous.mode === 'native') {
      if (!previous.releasePending) {
        const releasing = { ...previous, releasePending: true };
        if (next.mode === 'fixed') delete releasing.shutdownReleasePending;
        await savePreference(file, releasing);
        preference = releasing;
      }
      return reconcile();
    }
    await savePreference(file, next);
    preference = next;
    adapter.setNativeMenuMode(false);
    return report('disabled');
}

  function readDiagnostics() {
    return {
      schemaVersion: 1,
      generatedAt: new Date(now()).toISOString(),
      mode: preference.mode,
      ...diagnosticsSnapshot(),
    };
  }

  async function resync() {
    if (closed) throw fail('native_menu_settings_unavailable');
    nativeSyncRetryAt = 0;
    resumePendingUntil = 0;
    runtimeProbeFailed = false;
    if (preference.mode !== 'native' || !adapter?.locked) return read();
    routeRepairRetryRequested = true;
    preparationRetryRequested = true;
    try {
      return await reconcile(undefined, { forceRetry: true });
    } finally {
      routeRepairRetryRequested = false;
      preparationRetryRequested = false;
    }
  }

  async function restartBackend() {
    if (closed) throw fail('native_menu_settings_unavailable');
    if (!supervisor?.stopBundled) throw fail('native_menu_unavailable');
    await stopRuntime();
    if (preference.mode === 'native' && adapter?.locked) return reconcile();
    return read();
  }

  async function restoreConnection() {
    if (closed) throw fail('native_menu_settings_unavailable');
    if (preference.mode !== 'native') return read();
    return saveLocked({ mode: 'fixed' });
  }

  function runAction(action) {
    if (action === 'resync') return serialize(() => resync());
    if (action === 'restart-backend') return serialize(() => restartBackend());
    if (action === 'restore-connection') return serialize(() => restoreConnection());
    return Promise.reject(fail('native_menu_action_invalid'));
  }

  return {
    initialNativeMode: invalid || initial.mode === 'native',
    read,
    prepareShutdown() {
      if (handoff || !adapter?.locked || preference.mode !== 'native' || preference.releasePending
          || preference.shutdownReleasePending || (followVisible && workspaceReleased)) return false;
      const next = { ...preference, shutdownReleasePending: true };
      savePreferenceSync(file, next);
      preference = next;
      return true;
    },
    saveSettings(patch) {
      return serialize(async () => {
        if (closed) throw fail('native_menu_settings_unavailable');
        return adapter.saveSettings(patch);
      });
    },
    attach(value) {
      adapter = value;
      const tick = () => {
        if (!pendingTick) pendingTick = serialize(() => reconcile()).finally(() => { pendingTick = null; });
      };
      let pendingTick;
      tick();
      timer = setInterval(tick, reconcileIntervalMs);
      timer.unref?.();
    },
    readDiagnostics,
    resync() { return serialize(() => resync()); },
    restartBackend() { return serialize(() => restartBackend()); },
    restoreConnection() { return serialize(() => restoreConnection()); },
    runAction,
    save(patch) { return serialize(() => saveLocked(patch)); },
    async stop() {
      closed = true;
      clearInterval(timer);
      await pending?.catch(() => {});
      if (preference.mode !== 'native' || preference.releasePending || !companion
          || (handoff && workspaceReleased)) return;
      const result = await releaseWorkspace().catch(() => null);
      let stopped = result?.released === true;
      if (stopped) {
        try { await stopRuntime(); }
        catch { stopped = false; }
      }
      if (stopped) {
        if (preference.shutdownReleasePending) {
          const next = { ...preference };
          delete next.shutdownReleasePending;
          await savePreference(file, next).catch(() => {});
          preference = next;
        }
        return;
      }
      // An ordinary exit cleans up Magpie's workspace rows. A crash leaves
      // the preference intact and the next start reconciles any owned rows.
      await savePreference(file, { ...preference, shutdownReleasePending: true }).catch(() => {});
    },
  };
}
