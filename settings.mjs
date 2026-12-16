import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

export const SETTINGS_PORT = 3491;
export const TOKEN_HEADER = 'x-magpie-kimi-settings-token';

const MAX_BODY_BYTES = 8 * 1024;
const SAVE_ERRORS = new Map([
  ['connect_kimi_first', 409],
  ['model_not_enabled_for_kimi', 400],
  ['connection_changed', 409],
  ['settings_unavailable', 503],
  ['primary_model_unavailable', 503],
  ['primary_model_update_failed', 502],
  ['settings_partially_saved', 409],
  ['invalid_model_options', 400],
  ['unsupported_reasoning_effort', 400],
  ['unsupported_context_length', 400],
  ['context_control_unavailable', 503],
  ['native_menu_unavailable', 503],
  ['native_menu_invalid_selection', 400],
  ['native_menu_conflict', 409],
  ['native_menu_sync_failed', 502],
  ['native_menu_not_connected', 409],
  ['native_menu_secondary_not_supported', 409],
  ['native_menu_model_ids_invalid', 400],
  ['native_menu_model_id_invalid', 400],
  ['native_menu_model_id_duplicate', 400],
  ['native_menu_model_missing', 400],
  ['native_menu_model_context_required', 400],
  ['native_menu_catalog_invalid', 502],
  ['native_menu_catalog_row_invalid', 502],
  ['native_menu_catalog_duplicate', 409],
  ['native_menu_catalog_unavailable', 502],
  ['native_menu_companion_restart_required', 409],
  ['native_menu_workspace_too_large', 409],
  ['native_menu_foreign_workspace', 409],
  ['native_menu_migration_required', 409],
  ['native_menu_auto_takeover_enabled', 409],
  ['native_menu_release_pending', 409],
  ['native_menu_incompatible', 409],
  ['native_menu_auth_failed', 502],
  ['native_menu_ownership_conflict', 409],
  ['native_menu_config_invalid', 409],
  ['native_menu_settings_unavailable', 503],
  ['native_menu_bundled_platform_unsupported', 409],
  ['native_menu_bundled_binary_missing', 503],
  ['native_menu_bundled_binary_invalid', 503],
  ['native_menu_bundled_path_invalid', 503],
  ['native_menu_legacy_takeover_active', 409],
  ['native_menu_legacy_release_pending', 409],
  ['native_menu_legacy_release_failed', 409],
  ['native_menu_legacy_endpoint_unverified', 409],
  ['native_menu_legacy_ownership_unverified', 409],
  ['native_menu_legacy_status_unverified', 409],
  ['native_menu_startup_release_pending', 503],
  ['native_menu_supervisor_process_unavailable', 503],
  ['native_menu_supervisor_recovering', 503],
  ['native_menu_supervisor_restart_required', 503],
  ['native_menu_plugin_conflict', 409],
  ['native_menu_kimi_incompatible', 409],
  ['native_menu_kimi_runtime_unverified', 409],
  ['native_menu_action_invalid', 400],
]);
const OPTION_FIELDS = ['primaryReasoningEffort', 'secondaryReasoningEffort', 'primaryContextTokens', 'secondaryContextTokens'];
const OPTION_STATUSES = new Set(['not_configured', 'pending', 'applied', 'context_unavailable', 'unavailable']);
const NATIVE_MENU_MODES = new Set(['fixed', 'native']);
const NATIVE_MENU_STATUS_FIELDS = ['state', 'readiness', 'sync', 'takeover', 'routeRepairState'];
const NATIVE_MENU_BOOLEAN_FIELDS = ['automatic', 'restartRequired', 'routeRepairBlocked'];
const NATIVE_REASON_CODES = new Set([
  'foreign_model', 'foreign_provider', 'native_catalog_stale_models', 'native_readback_unverified',
  'kimi_runtime_unverified', 'kimi_runtime_version_unsupported',
  'kimi_version_unverified', 'kimi_version_unavailable',
]);
const COMPATIBILITY_STATES = new Set(['supported', 'unverified', 'verified_runtime', 'incompatible']);
const CONSISTENCY_STATES = new Set(['consistent', 'mismatch', 'unknown']);
const DIAGNOSTIC_VERSION = /^[0-9A-Za-z._+-]{0,80}$/;
const DIAGNOSTIC_BACKEND_STATE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_NATIVE_MENU_MODELS = 500;
const MAX_MODEL_ID_LENGTH = 1024;
const validNativeModelId = id => typeof id === 'string' && id.length > 0
  && id.length <= MAX_MODEL_ID_LENGTH && /^[^\x00-\x20/]+\/[^\x00-\x20]+$/.test(id);

class RequestError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

function safeCode(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : '';
}

function sanitizeDiagnosticText(value, max = 120) {
  return typeof value === 'string' && value.length <= max && !/[\x00-\x1f]/.test(value) ? value : '';
}

function nativeMenuDiagnosticsView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_settings_state');
  const gateway = value.gateway, desktop = value.desktop, backend = value.backend;
  const compatibility = value.compatibility, conflict = value.conflict;
  if (!gateway || typeof gateway !== 'object' || typeof gateway.connected !== 'boolean'
      || typeof gateway.catalog !== 'boolean') throw new Error('invalid_settings_state');
  if (!desktop || typeof desktop !== 'object' || typeof desktop.running !== 'boolean'
      || typeof desktop.version !== 'string' || !DIAGNOSTIC_VERSION.test(desktop.version)
      || typeof desktop.runtimeVersion !== 'string' || !DIAGNOSTIC_VERSION.test(desktop.runtimeVersion)) {
    throw new Error('invalid_settings_state');
  }
  if (!backend || typeof backend !== 'object' || !DIAGNOSTIC_BACKEND_STATE.test(backend.state || '')
      || typeof backend.running !== 'boolean' || typeof backend.version !== 'string'
      || !DIAGNOSTIC_VERSION.test(backend.version)) throw new Error('invalid_settings_state');
  if (!compatibility || typeof compatibility !== 'object' || !COMPATIBILITY_STATES.has(compatibility.state)
      || (typeof compatibility.reason !== 'string')
      || (!NATIVE_REASON_CODES.has(compatibility.reason) && compatibility.reason !== '')) {
    throw new Error('invalid_settings_state');
  }
  if (!conflict || typeof conflict !== 'object' || typeof conflict.detected !== 'boolean'
      || typeof conflict.plugin !== 'string' || conflict.plugin.length > 120
      || /[\x00-\x1f]/.test(conflict.plugin)) throw new Error('invalid_settings_state');
  const nullableCount = value.visibleModels === null || (Number.isSafeInteger(value.visibleModels) && value.visibleModels >= 0);
  const nullableImported = value.importedModels === null || (Number.isSafeInteger(value.importedModels) && value.importedModels >= 0);
  const nullableTime = field => field === null || (Number.isSafeInteger(field) && field > 0);
  if (!nullableCount || !nullableImported || !CONSISTENCY_STATES.has(value.consistency)
      || !nullableTime(value.lastSyncAt) || !nullableTime(value.checkedAt)) {
    throw new Error('invalid_settings_state');
  }
  return {
    gateway: { connected: gateway.connected, catalog: gateway.catalog },
    desktop: { running: desktop.running, version: desktop.version, runtimeVersion: desktop.runtimeVersion },
    backend: { state: backend.state, running: backend.running, version: backend.version },
    compatibility: { state: compatibility.state, reason: compatibility.reason || '' },
    conflict: { detected: conflict.detected, plugin: conflict.plugin },
    visibleModels: value.visibleModels,
    importedModels: value.importedModels,
    consistency: value.consistency,
    lastSyncAt: value.lastSyncAt,
    checkedAt: value.checkedAt,
    reason: NATIVE_REASON_CODES.has(value.reason) ? value.reason : '',
  };
}

function nativeMenuView(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !value.requested || typeof value.requested !== 'object' || Array.isArray(value.requested)
      || !value.status || typeof value.status !== 'object' || Array.isArray(value.status)
      || !NATIVE_MENU_MODES.has(value.requested.mode)
      || !Array.isArray(value.requested.modelIds)
      || value.requested.modelIds.length > MAX_NATIVE_MENU_MODELS
      || value.requested.modelIds.some(id => !validNativeModelId(id))
      || new Set(value.requested.modelIds).size !== value.requested.modelIds.length
      || !safeCode(value.status.state)) {
    throw new Error('invalid_settings_state');
  }
  const status = { state: safeCode(value.status.state) };
  if (NATIVE_REASON_CODES.has(value.status.reason)) status.reason = value.status.reason;
  if (Number.isSafeInteger(value.status.importedCount) && value.status.importedCount >= 0) {
    status.importedCount = value.status.importedCount;
  }
  if (Array.isArray(value.status.missingModelIds)) {
    const missing = value.status.missingModelIds;
    if (missing.length <= MAX_NATIVE_MENU_MODELS && missing.every(id => validNativeModelId(id))
        && new Set(missing).size === missing.length) status.missingModelIds = [...missing];
  }
  for (const field of NATIVE_MENU_STATUS_FIELDS.slice(1)) {
    if (safeCode(value.status[field])) status[field] = safeCode(value.status[field]);
  }
  for (const field of NATIVE_MENU_BOOLEAN_FIELDS) {
    if (typeof value.status[field] === 'boolean') status[field] = value.status[field];
  }
  return {
    requested: {
      mode: value.requested.mode,
      modelIds: [...value.requested.modelIds],
      ...(value.requested.followVisible === true ? { followVisible: true } : {}),
    },
    status,
    ...(value.diagnostics !== undefined
      ? { diagnostics: nativeMenuDiagnosticsView(value.diagnostics) } : {}),
  };
}

function settingsView(state, nativeMenu) {
  if (!state || typeof state.enabled !== 'boolean' || typeof state.primaryModel !== 'string'
      || typeof state.secondaryModel !== 'string' || typeof state.status !== 'string'
      || !Array.isArray(state.models)) throw new Error('invalid_settings_state');
  const models = state.models.map(model => {
    if (!model || typeof model.id !== 'string' || typeof model.name !== 'string') {
      throw new Error('invalid_settings_state');
    }
    return { id: model.id, name: model.name,
      ...(Array.isArray(model.reasoningEfforts) ? { reasoningEfforts: model.reasoningEfforts.filter(effort =>
        ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) } : {}),
      ...(Object.hasOwn(model, 'contextWindow') ? { contextWindow:
        Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : null } : {}),
    };
  });
  const view = {
    enabled: state.enabled,
    primaryModel: state.primaryModel,
    secondaryModel: state.secondaryModel,
    status: /^[a-z][a-z0-9_]{0,63}$/.test(state.status) ? state.status : 'settings_unavailable',
    models,
  };
  if (typeof state.appliedSecondaryModel === 'string') view.appliedSecondaryModel = state.appliedSecondaryModel;
  if (typeof state.appliedPrimaryModel === 'string') view.appliedPrimaryModel = state.appliedPrimaryModel;
  for (const role of ['primary', 'secondary']) {
    const effort = role + 'ReasoningEffort', context = role + 'ContextTokens', status = role + 'OptionsStatus';
    if (typeof state[effort] === 'string') view[effort] = state[effort];
    if (state[context] === null || (Number.isSafeInteger(state[context]) && state[context] > 0)) view[context] = state[context];
    if (OPTION_STATUSES.has(state[status])) view[status] = state[status];
  }
  const menu = nativeMenuView(nativeMenu);
  if (menu) view.nativeMenu = menu;
  return view;
}

function validNativeMenuPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some(key => key !== 'mode' && key !== 'modelIds')) return false;
  if (Object.hasOwn(value, 'mode') && !NATIVE_MENU_MODES.has(value.mode)) return false;
  if (Object.hasOwn(value, 'modelIds') && (!Array.isArray(value.modelIds)
      || value.modelIds.length > MAX_NATIVE_MENU_MODELS
      || value.modelIds.some(id => !validNativeModelId(id))
      || new Set(value.modelIds).size !== value.modelIds.length)) return false;
  return true;
}

function readBody(req) {
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    req.resume();
    return Promise.reject(new RequestError('body_too_large', 413));
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      chunks = [];
      reject(error);
    };
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { fail(new RequestError('body_too_large', 413)); return; }
      chunks.push(chunk);
    });
    req.on('error', () => fail(new RequestError('invalid_request')));
    req.on('aborted', () => fail(new RequestError('invalid_request')));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new RequestError('invalid_json')); }
    });
  });
}

function uiOrigin(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
        && !url.username && !url.password) return url.origin;
  } catch { /* An origin is an HTTP(S) origin only, never a CSP fragment. */ }
  throw new RequestError('invalid_ui_origin');
}

// This server holds no gateway or Kimi credentials. Its callbacks own the
// connected-agent model whitelist and persistence; only their view DTO leaves it.
// The iframe keeps an opaque origin after navigation, so API reads need both
// Origin:null CORS and a separate per-server token from the non-CORS HTML page.
export async function startSettingsServer({
  port = SETTINGS_PORT,
  readSettings,
  saveSettings,
  readNativeMenu,
  saveNativeMenu,
  readDiagnostics,
  runNativeAction,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('settings_invalid_port');
  if (typeof readSettings !== 'function' || typeof saveSettings !== 'function') {
    throw new Error('settings_callbacks_required');
  }
  if (readNativeMenu !== undefined && typeof readNativeMenu !== 'function') throw new Error('settings_callbacks_invalid');
  if (saveNativeMenu !== undefined && typeof saveNativeMenu !== 'function') throw new Error('settings_callbacks_invalid');
  if ((readNativeMenu === undefined) !== (saveNativeMenu === undefined)) throw new Error('settings_callbacks_invalid');
  if (readDiagnostics !== undefined && typeof readDiagnostics !== 'function') throw new Error('settings_callbacks_invalid');
  if (runNativeAction !== undefined && typeof runNativeAction !== 'function') throw new Error('settings_callbacks_invalid');
  let template;
  try { template = await readFile(new URL('./settings.html', import.meta.url), 'utf8'); }
  catch { throw new Error('settings_page_unavailable'); }
  const token = randomBytes(32).toString('hex');
  const expectedToken = Buffer.from(token);
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([...hosts].map(host => `http://${host}`));

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const originOK = origin === undefined || origin === 'null' || origins.has(origin);
    const send = (status, body, { html = false, cors = false, extra = {} } = {}) => {
      const headers = {
        'content-type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        ...extra,
      };
      if (cors && originOK) {
        headers.vary = 'Origin';
        if (origin !== undefined) headers['access-control-allow-origin'] = origin;
        headers['access-control-allow-headers'] = `content-type, ${TOKEN_HEADER}`;
        headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
      }
      res.writeHead(status, headers);
      res.end(html ? body : JSON.stringify(body));
    };
    if (!hosts.has(String(req.headers.host || '').toLowerCase()) || !originOK) {
      send(403, { error: 'forbidden' }); return;
    }
    let url;
    try { url = new URL(req.url || '/', `http://127.0.0.1:${port}`); }
    catch { send(400, { error: 'invalid_request' }); return; }

    if (url.pathname === '/' && req.method === 'GET') {
      try {
        const connectOrigin = uiOrigin(url.searchParams.get('uiOrigin'));
        const nonce = randomBytes(18).toString('hex');
        const theme = ['dark', 'light'].includes(url.searchParams.get('theme')) ? url.searchParams.get('theme') : 'auto';
        const html = template.replaceAll('__KIMI_SETTINGS_TOKEN__', token)
          .replaceAll('__KIMI_SETTINGS_NONCE__', nonce).replaceAll('__KIMI_SETTINGS_THEME__', theme)
          .replaceAll('__KIMI_SETTINGS_HEADER__', TOKEN_HEADER);
        const connect = [...new Set([...origins, ...(connectOrigin ? [connectOrigin] : [])])].join(' ');
        send(200, html, { html: true, extra: {
          'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src ${connect}; base-uri 'none'; form-action 'none'`,
        } });
      } catch { send(400, { error: 'invalid_ui_origin' }); }
      return;
    }
    const api = url.pathname === '/api/settings' ? 'settings'
      : url.pathname === '/api/diagnostics' ? 'diagnostics'
        : url.pathname === '/api/native-menu/action' ? 'action' : '';
    if (!api) { send(404, { error: 'not_found' }); return; }
    if (req.method === 'OPTIONS') { send(204, undefined, { cors: true }); return; }
    const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ''));
    if (got.length !== expectedToken.length || !timingSafeEqual(got, expectedToken)) {
      send(403, { error: 'invalid_session' }, { cors: true }); return;
    }
    if (api === 'diagnostics') {
      if (req.method !== 'GET') {
        send(405, { error: 'method_not_allowed' }, { cors: true, extra: { allow: 'GET, OPTIONS' } }); return;
      }
      if (!readDiagnostics) { send(503, { error: 'native_menu_unavailable' }, { cors: true }); return; }
      try {
        const diagnostics = await readDiagnostics();
        if (!diagnostics || typeof diagnostics !== 'object' || Array.isArray(diagnostics)) {
          send(503, { error: 'diagnostics_unavailable' }, { cors: true }); return;
        }
        send(200, diagnostics, { cors: true });
      } catch { send(503, { error: 'diagnostics_unavailable' }, { cors: true }); }
      return;
    }
    if (api === 'action') {
      if (req.method !== 'POST') {
        send(405, { error: 'method_not_allowed' }, { cors: true, extra: { allow: 'POST, OPTIONS' } }); return;
      }
      if (!runNativeAction) { send(503, { error: 'native_menu_unavailable' }, { cors: true }); return; }
      let action;
      try {
        if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
          throw new RequestError('unsupported_media_type', 415);
        }
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)
            || Object.keys(body).length !== 1 || typeof body.action !== 'string'
            || !['resync', 'restart-backend', 'restore-connection'].includes(body.action)) {
          throw new RequestError('invalid_request');
        }
        action = body.action;
      } catch (error) {
        const code = error instanceof RequestError ? error.code : 'invalid_request';
        send(error instanceof RequestError ? error.status : 400, { error: code }, { cors: true }); return;
      }
      try {
        const nativeMenu = await runNativeAction(action);
        const state = await readSettings();
        send(200, settingsView(state, nativeMenu), { cors: true });
      } catch (error) {
        const code = SAVE_ERRORS.has(error?.code) ? error.code : 'native_menu_action_failed';
        send(SAVE_ERRORS.get(code) || 500, { error: code }, { cors: true });
      }
      return;
    }
    if (req.method === 'GET') {
      try {
        const [state, nativeMenu] = await Promise.all([
          readSettings(),
          readNativeMenu ? readNativeMenu() : undefined,
        ]);
        send(200, settingsView(state, nativeMenu), { cors: true });
      }
      catch { send(500, { error: 'settings_read_failed' }, { cors: true }); }
      return;
    }
    if (req.method !== 'POST') {
      send(405, { error: 'method_not_allowed' }, { cors: true, extra: { allow: 'GET, POST, OPTIONS' } }); return;
    }
    let body;
    try {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
        throw new RequestError('unsupported_media_type', 415);
      }
      body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length === 0
          || Object.keys(body).some(key => key !== 'primaryModel' && key !== 'secondaryModel'
            && key !== 'nativeMenu' && !OPTION_FIELDS.includes(key))
          || (Object.hasOwn(body, 'nativeMenu')
            && (Object.keys(body).length !== 1 || !validNativeMenuPatch(body.nativeMenu)))
          || (Object.hasOwn(body, 'primaryModel') && (typeof body.primaryModel !== 'string' || !body.primaryModel))
          || (Object.hasOwn(body, 'secondaryModel') && typeof body.secondaryModel !== 'string')
          || OPTION_FIELDS.some(key => Object.hasOwn(body, key) && (key.endsWith('ReasoningEffort')
            ? typeof body[key] !== 'string'
            : body[key] !== null && (!Number.isSafeInteger(body[key]) || body[key] <= 0)))) {
        throw new RequestError('invalid_request');
      }
    } catch (error) {
      const code = error instanceof RequestError ? error.code : 'invalid_request';
      send(error instanceof RequestError ? error.status : 400, { error: code }, { cors: true }); return;
    }
    if (Object.hasOwn(body, 'nativeMenu')) {
      if (!saveNativeMenu) {
        send(503, { error: 'native_menu_unavailable' }, { cors: true }); return;
      }
      try {
        const nativeMenu = await saveNativeMenu(body.nativeMenu);
        send(200, settingsView(await readSettings(), nativeMenu), { cors: true });
      } catch (error) {
        const code = SAVE_ERRORS.has(error?.code) ? error.code : 'settings_save_failed';
        send(SAVE_ERRORS.get(code) || 500, { error: code }, { cors: true });
      }
      return;
    }
    try {
      const state = await saveSettings(body);
      const nativeMenu = readNativeMenu ? await readNativeMenu() : undefined;
      send(200, settingsView(state, nativeMenu), { cors: true });
    }
    catch (error) {
      const code = SAVE_ERRORS.has(error?.code) ? error.code : 'settings_save_failed';
      send(SAVE_ERRORS.get(code) || 500, { error: code }, { cors: true });
    }
  });
  await new Promise((resolve, reject) => {
    const onError = error => {
      server.removeListener('listening', onListening);
      const code = error?.code === 'EADDRINUSE' ? 'settings_port_in_use' : 'settings_bind_failed';
      reject(Object.assign(new Error(code), { code }));
    };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  server.unref();
  let stopping;
  return {
    port,
    stop: () => stopping ||= new Promise(resolve => { server.close(() => resolve()); server.closeIdleConnections?.(); }),
  };
}
