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

const CONFIG_FILE = 'native-menu.json';
const API_KEY_FILE = 'native-menu-key';
const PREPARATION_STATE_FILE = 'native-menu-preparation.json';
const ROUTE_REPAIR_STATE_FILE = 'native-menu-route-repair.json';
const RECONCILE_INTERVAL_MS = 5000;
const CONNECTION_CONFIRM_MS = 20000;
const NATIVE_SYNC_RETRY_MS = 60000;
const FIXED = { mode: 'fixed', modelIds: [] };
const VISIBLE = { mode: 'native', modelIds: [] };
const NATIVE_PREPARATION_REASONS = new Set(['native_prepare_required', 'native_import_feature_disabled']);
const NATIVE_ROUTE_IDENTITY_REASON = 'base_url_changed';
const NATIVE_OFFLINE_SYNC_REASONS = new Set(['kimi_not_running', 'native_sync_deferred_offline']);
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
  now = Date.now, reconcileIntervalMs = RECONCILE_INTERVAL_MS,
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
  let apiKeyPromise;
  const apiKey = () => {
    apiKeyPromise ??= loadOrCreateApiKey(stateDir).catch(error => {
      apiKeyPromise = null;
      throw error;
    });
    return apiKeyPromise;
  };

  function read() {
    return {
      requested: { mode: preference.mode, modelIds: followVisible ? [] : [...preference.modelIds],
        ...(followVisible ? { followVisible: true } : {}) },
      status: { ...status },
    };
  }

  function report(state, extra = {}) {
    status = { state, ...extra };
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
    return { models, availableModelIds, missingModelIds };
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
    await supervisor?.stopBundled?.();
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
    adapter.setNativeMenuMode(false);
    return report('disabled');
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
    }
    connectionReleasePending = '';
    return report(code);
  }

  async function reconcile(recoveryPreference, {
    allowMissing = true,
    rejectSelectionErrors = false,
  } = {}) {
    const desired = recoveryPreference ?? preference;
    if (closed || invalid || desired.mode !== 'native' || !adapter?.locked) return read();
    let selectionValidated = false;
    try {
      if (preference.releasePending) return await releaseForFixed();
      if (connectionReleasePending) return await releaseInactiveConnection(connectionReleasePending);
      if (handoff && !runtimeClaimed) await ensureRuntime(true);
      const settings = adapter.readNativeMenuConnection();
      const selection = settings.enabled
        ? await compileSelection(settings, desired.modelIds, { allowMissing }) : null;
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
          && Date.now() >= nativeSyncRetryAt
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
      if (rejectSelectionErrors && !selectionValidated) throw error;
      return report(safeCode(error?.code ?? error?.message, 'native_menu_sync_failed'));
    }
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
    save(patch) {
      return serialize(async () => {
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
      });
    },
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
