import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const KIMIWORK_PLUS_MIN_VERSION = '1.1.17';
export const NATIVE_MENU_CONNECTION_ID = 'magpie-native-menu';
export const NATIVE_MENU_PROVIDER_PRESET_ID = 'magpie-native-menu';
export const NATIVE_MENU_ENDPOINT_FILE = 'desktop-endpoint.json';
export const NATIVE_MENU_OWNERSHIP_FILE = 'native-menu-companion.json';

export const COMPANION_STATE = Object.freeze({
  READY: 'ready',
  UNOWNED: 'unowned',
  MIGRATION_REQUIRED: 'migration_required',
  TAKEOVER_PENDING: 'takeover_pending',
  RELEASE_PENDING: 'release_pending',
  FOREIGN_WORKSPACE: 'foreign_workspace',
  OWNERSHIP_CONFLICT: 'ownership_conflict',
  INCOMPATIBLE: 'incompatible',
  AUTH_FAILED: 'auth_failed',
  UNAVAILABLE: 'unavailable',
  RELEASED: 'released',
});

export const COMPANION_ACTION = Object.freeze({
  KEEP: 'keep',
  CREATE: 'create',
  SYNC_TO_ADOPT: 'sync_to_adopt',
  RECONCILE: 'reconcile',
  RESOLVE_FOREIGN_WORKSPACE: 'resolve_foreign_workspace',
  RESOLVE_OWNERSHIP_CONFLICT: 'resolve_ownership_conflict',
  DISABLE_AUTO_TAKEOVER: 'disable_auto_takeover_before_enable',
  UPGRADE_OR_SWITCH_GATEWAY: 'upgrade_kimiwork_plus_or_switch_gateway',
  REFRESH_ENDPOINT: 'refresh_endpoint',
  START_OR_REPAIR_DAEMON: 'start_or_repair_kimiwork_plus',
  ENABLE_NATIVE_MENU_MODE: 'enable_native_menu_mode',
  WAIT_FOR_NATIVE_SYNC: 'wait_for_native_sync',
  REPAIR_NATIVE_SYNC: 'repair_native_sync',
  ENABLE_MANAGED_TAKEOVER: 'enable_managed_takeover',
  RESUME_MANAGED_TAKEOVER: 'resume_managed_takeover',
  RESUME_RELEASE: 'resume_release',
  WAIT_FOR_NATIVE_CLEANUP: 'wait_for_native_cleanup',
  REPAIR_NATIVE_CLEANUP: 'repair_native_cleanup',
});

const OWNERSHIP_SCHEMA_VERSION = 2;
const OWNERSHIP_MANIFEST_VERSION = 1;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_WORKSPACE_REQUEST_BYTES = 32 * 1024;
const MAX_MODELS = 512;
const MAX_TEXT = 2048;
const CONTROL_PATTERN = /[\x00-\x1f]/;
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,100}$/;
const MANAGED_KEY_ENV = 'KIMI_WORK_MAGPIE_NATIVE_MENU_KEY';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rowsOf = value => Array.isArray(value) ? value : [];
const textOf = value => typeof value === 'string' ? value : '';
const cleanText = (value, max = MAX_TEXT) => {
  const text = textOf(value).trim();
  return text && text.length <= max && !CONTROL_PATTERN.test(text) ? text : '';
};

function companionError(code, options = {}) {
  const error = new Error(code, options.cause ? { cause: options.cause } : undefined);
  error.code = code;
  if (options.status !== undefined) error.status = options.status;
  return error;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function canonical(value) {
  return JSON.stringify(stableValue(value));
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(canonical(value)).digest('hex');
}

function sameValue(left, right) {
  return canonical(left) === canonical(right);
}

function normalizeProtocol(value) {
  return value === 'chat' || value === 'responses' ? value : '';
}

function normalizeBaseURL(value) {
  const raw = textOf(value).trim();
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1$/.exec(raw);
  if (!match || CONTROL_PATTERN.test(raw)) return '';
  const port = Number(match[1]);
  return Number.isSafeInteger(port) && port > 0 && port <= 65535 ? raw : '';
}

function safePositiveInteger(value, fallback = 0) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function normalizeStringList(value, allowed = null) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return null;
  const output = [];
  const seen = new Set();
  for (const entry of value) {
    const text = cleanText(entry, 64);
    if (!text || (allowed && !allowed.has(text)) || seen.has(text)) return null;
    seen.add(text);
    output.push(text);
  }
  return output;
}

function comparableConnection(row) {
  return {
    id: textOf(row?.id),
    name: textOf(row?.name),
    providerPresetId: textOf(row?.providerPresetId),
    baseURL: textOf(row?.baseURL),
    apiKeyEnv: textOf(row?.apiKeyEnv),
    protocols: normalizeStringList(row?.protocols) || [],
  };
}

function comparableManagedConnectionIdentity(row) {
  const connection = comparableConnection(row);
  return {
    id: connection.id,
    name: connection.name,
    providerPresetId: connection.providerPresetId,
    protocols: connection.protocols,
  };
}

function comparableModel(row) {
  const maxOutputTokens = safePositiveInteger(row?.maxOutputTokens);
  const inputModalities = normalizeStringList(row?.inputModalities);
  const reasoningEfforts = normalizeStringList(row?.reasoningEfforts);
  return {
    id: textOf(row?.id),
    name: textOf(row?.name),
    connectionId: textOf(row?.connectionId),
    upstreamModelId: textOf(row?.upstreamModelId),
    protocol: normalizeProtocol(row?.protocol),
    contextWindow: safePositiveInteger(row?.contextWindow),
    tools: row?.tools === true,
    reasoning: row?.reasoning === true,
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(inputModalities?.length ? { inputModalities } : {}),
    ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
    ...(cleanText(row?.defaultEffort, 64)
      ? { defaultEffort: cleanText(row.defaultEffort, 64) }
      : {}),
  };
}

function secretDigest(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function menuModelID(upstreamModelID, protocol) {
  const digest = crypto.createHash('sha256')
    .update(`${protocol}\0${upstreamModelID}`)
    .digest('hex')
    .slice(0, 24);
  return protocol === 'chat' ? `kimi-magpie-${digest}` : `magpie-${digest}`;
}

function modelProtocol(model) {
  return normalizeProtocol(model?.protocol)
    || normalizeProtocol(model?.upstreamProtocol)
    || normalizeProtocol(model?.menu?.daimonModelConfig?.protocol)
    || 'responses';
}

function modelCapabilities(model) {
  const values = [
    ...rowsOf(model?.capabilities),
    ...rowsOf(model?.runtime?.capabilities),
    ...rowsOf(model?.menu?.daimonModelConfig?.capabilities),
  ];
  return new Set(values.map(value => cleanText(value, 128)).filter(Boolean));
}

function normalizeModels(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_MODELS) {
    throw companionError('native_menu_invalid_models');
  }
  const protocols = new Set();
  const upstreamIDs = new Set();
  const menuIDs = new Set();
  const models = input.map(rawModel => {
    if (!isRecord(rawModel)) throw companionError('native_menu_invalid_models');
    const upstreamModelID = cleanText(
      rawModel.upstreamModelId ?? rawModel.modelId ?? rawModel.id,
    );
    if (!upstreamModelID) throw companionError('native_menu_invalid_models');
    if (upstreamIDs.has(upstreamModelID)) throw companionError('native_menu_duplicate_model');
    upstreamIDs.add(upstreamModelID);

    const protocol = modelProtocol(rawModel);
    if (!protocol) throw companionError('native_menu_invalid_protocol');
    protocols.add(protocol);

    const contextWindow = safePositiveInteger(
      rawModel.contextWindow
        ?? rawModel.context_window
        ?? rawModel.context_length
        ?? rawModel.runtime?.maxContextSize
        ?? rawModel.limit?.context,
    );
    if (!contextWindow) throw companionError('native_menu_model_context_required');
    const maxOutputTokens = safePositiveInteger(
      rawModel.maxOutputTokens
        ?? rawModel.max_output_tokens
        ?? rawModel.runtime?.maxOutputSize
        ?? rawModel.limit?.output,
    );
    const label = cleanText(
      rawModel.name
        ?? rawModel.displayName
        ?? rawModel.magpie_label
        ?? rawModel.menu?.displayName
        ?? upstreamModelID,
    ) || upstreamModelID;
    const capabilities = modelCapabilities(rawModel);
    const reasoning = rawModel.reasoning === true
      || rowsOf(
        rawModel.reasoningEfforts
          ?? rawModel.options?.reasoningEfforts
          ?? rawModel.runtime?.supportEfforts
          ?? rawModel.menu?.daimonModelConfig?.supportEfforts,
      ).length > 0
      || capabilities.has('thinking');
    const tools = rawModel.tools === true
      || capabilities.has('dynamically_loaded_tools');
    const rawModalities = rawModel.inputModalities ?? rawModel.modalities?.input;
    const inputModalities = normalizeStringList(rawModalities, new Set(['text', 'image']));
    if (inputModalities === null) throw companionError('native_menu_invalid_models');
    if (inputModalities && !inputModalities.includes('text')) {
      throw companionError('native_menu_invalid_models');
    }

    let reasoningEfforts = normalizeStringList(
      rawModel.reasoningEfforts
        ?? rawModel.options?.reasoningEfforts
        ?? rawModel.runtime?.supportEfforts
        ?? rawModel.menu?.daimonModelConfig?.supportEfforts,
    );
    if (reasoningEfforts === null) throw companionError('native_menu_invalid_models');
    let defaultEffort = cleanText(
      rawModel.defaultEffort
        ?? rawModel.runtime?.defaultEffort
        ?? rawModel.menu?.daimonModelConfig?.defaultEffort
        ?? rawModel.menu?.defaultThinkingLevel,
      64,
    );
    if (!reasoning && (reasoningEfforts?.length || defaultEffort)) {
      throw companionError('native_menu_invalid_models');
    }
    if (!reasoning) {
      reasoningEfforts = undefined;
      defaultEffort = '';
    } else if (defaultEffort && !reasoningEfforts?.includes(defaultEffort)) {
      throw companionError('native_menu_invalid_models');
    }

    const id = menuModelID(upstreamModelID, protocol);
    if (menuIDs.has(id)) throw companionError('native_menu_duplicate_model');
    menuIDs.add(id);
    return {
      id,
      name: label,
      connectionId: NATIVE_MENU_CONNECTION_ID,
      upstreamModelId: upstreamModelID,
      protocol,
      contextWindow,
      tools,
      reasoning,
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(inputModalities?.length ? { inputModalities } : {}),
      ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  });
  if (protocols.size !== 1) throw companionError('native_menu_mixed_protocols');
  return { protocol: [...protocols][0], models };
}

function normalizeSyncInput(input) {
  if (!isRecord(input)) throw companionError('native_menu_invalid_sync_input');
  const baseURL = normalizeBaseURL(input.baseURL);
  if (!baseURL) throw companionError('native_menu_invalid_base_url');
  const apiKey = textOf(input.apiKey);
  if (!apiKey || apiKey.length > 8192 || /[\r\n\x00]/.test(apiKey)) {
    throw companionError('native_menu_invalid_api_key');
  }
  const normalized = normalizeModels(input.models);
  if (input.managed !== undefined && typeof input.managed !== 'boolean') {
    throw companionError('native_menu_invalid_managed');
  }
  return {
    baseURL,
    apiKey,
    managed: input.managed === true,
    protocol: normalized.protocol,
    models: normalized.models,
  };
}

function desiredConnection(input) {
  return {
    id: NATIVE_MENU_CONNECTION_ID,
    name: 'Magpie',
    providerPresetId: NATIVE_MENU_PROVIDER_PRESET_ID,
    baseURL: input.baseURL,
    apiKeyEnv: MANAGED_KEY_ENV,
    protocols: [input.protocol],
  };
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(textOf(value).trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function compatibleVersion(value) {
  const parsed = parseVersion(value);
  if (!parsed || parsed.major !== 1 || parsed.minor !== 1) return false;
  return parsed.patch >= 17;
}

async function lstatOrNull(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function readRegularFile(file, maxBytes) {
  const info = await lstatOrNull(file);
  if (!info) throw companionError('file_missing');
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw companionError('file_invalid');
  }
  return fs.readFile(file);
}

function parseEndpointPayload(payload) {
  if (!isRecord(payload)) throw companionError('endpoint_invalid');
  const rawURL = textOf(payload.url);
  let parsed;
  try {
    parsed = new URL(rawURL);
  } catch {
    throw companionError('endpoint_invalid');
  }
  if (rawURL !== parsed.origin
      || parsed.protocol !== 'http:'
      || parsed.hostname !== '127.0.0.1'
      || !parsed.port
      || parsed.username
      || parsed.password
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash) {
    throw companionError('endpoint_untrusted');
  }
  const key = textOf(payload.key);
  const version = cleanText(payload.version, 128);
  const buildId = cleanText(payload.buildId, 512);
  const pid = safePositiveInteger(payload.pid);
  if (!/^[a-f0-9]{64}$/i.test(key) || !version || !buildId || !pid) {
    throw companionError('endpoint_invalid');
  }
  return {
    url: parsed.origin,
    key,
    version,
    buildId,
    pid,
  };
}

async function readEndpoint(stateDir) {
  let raw;
  try {
    raw = await readRegularFile(path.join(stateDir, NATIVE_MENU_ENDPOINT_FILE), 4096);
  } catch (error) {
    if (error?.code === 'file_missing' || error?.code === 'ENOENT') {
      throw companionError('endpoint_missing', { cause: error });
    }
    throw companionError('endpoint_invalid', { cause: error });
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    throw companionError('endpoint_invalid', { cause: error });
  }
  return parseEndpointPayload(payload);
}

function endpointErrorCode(error) {
  return textOf(error?.code);
}

function parseOwnershipManifest(value) {
  const models = rowsOf(value?.models);
  const validModels = models.length > 0 && models.every(row => isRecord(row)
    && cleanText(row.id)
    && /^[a-f0-9]{64}$/.test(textOf(row.fingerprint)));
  if (!isRecord(value)
      || value.schemaVersion !== OWNERSHIP_MANIFEST_VERSION
      || value.connectionId !== NATIVE_MENU_CONNECTION_ID
      || !/^[a-f0-9]{64}$/.test(textOf(value.connectionFingerprint))
      || !validModels
      || new Set(models.map(row => row.id)).size !== models.length) {
    return null;
  }
  return {
    schemaVersion: OWNERSHIP_MANIFEST_VERSION,
    connectionId: NATIVE_MENU_CONNECTION_ID,
    connectionFingerprint: value.connectionFingerprint,
    ...(/^[a-f0-9]{64}$/.test(textOf(value.credentialDigest)) ? { credentialDigest: value.credentialDigest } : {}),
    models: models.map(row => ({ id: row.id, fingerprint: row.fingerprint })),
    lastRevision: cleanText(value.lastRevision, 256),
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : 0,
  };
}

function normalizeTakeoverBaseline(value) {
  if (value === undefined || value === null) {
    return { managed: false, baselineEnabled: null };
  }
  if (!isRecord(value)
      || typeof value.managed !== 'boolean'
      || (value.baselineEnabled !== null && typeof value.baselineEnabled !== 'boolean')) {
    return null;
  }
  if (value.managed && typeof value.baselineEnabled !== 'boolean') return null;
  return {
    managed: value.managed,
    baselineEnabled: value.managed ? value.baselineEnabled : null,
  };
}

function managedTakeoverBaseline(ownership, snapshot) {
  if (ownership.pending?.operation === 'sync'
      && ownership.pending.managed
      && typeof ownership.pending.takeoverBaseline === 'boolean') {
    return ownership.pending.takeoverBaseline;
  }
  if (ownership.takeover?.managed === true
      && typeof ownership.takeover.baselineEnabled === 'boolean') {
    return ownership.takeover.baselineEnabled;
  }
  return snapshot.autoTakeover === true;
}

function releaseTakeoverBaseline(ownership) {
  if (ownership.pending?.operation === 'release' && ownership.pending.managed) {
    return {
      managed: true,
      baselineEnabled: ownership.pending.takeoverBaseline,
    };
  }
  if (ownership.takeover?.managed === true) {
    return {
      managed: true,
      baselineEnabled: ownership.takeover.baselineEnabled,
    };
  }
  return { managed: false, baselineEnabled: null };
}

function parsePendingTransaction(value) {
  if (!isRecord(value) || !['sync', 'release'].includes(value.operation)) return null;
  if (!Number.isSafeInteger(value.createdAt) || value.createdAt < 0) return null;
  if (!/^[a-f0-9]{64}$/.test(textOf(value.foreignFingerprint))) return null;
  if (value.managed !== undefined && typeof value.managed !== 'boolean') return null;
  if (value.takeoverBaseline !== undefined
      && value.takeoverBaseline !== null
      && typeof value.takeoverBaseline !== 'boolean') {
    return null;
  }
  const before = value.before === null ? null : parseOwnershipManifest(value.before);
  const after = value.after === null ? null : parseOwnershipManifest(value.after);
  if (value.before !== null && !before) return null;
  if (value.after !== null && !after) return null;
  if (value.operation === 'sync' && !after) return null;
  if (value.operation === 'release' && (!before || after)) return null;
  if (value.managed === true && typeof value.takeoverBaseline !== 'boolean') return null;
  return {
    operation: value.operation,
    before,
    after,
    foreignFingerprint: value.foreignFingerprint,
    createdAt: value.createdAt,
    managed: value.managed === true,
    takeoverBaseline: typeof value.takeoverBaseline === 'boolean'
      ? value.takeoverBaseline
      : null,
  };
}

async function readOwnership(stateDir) {
  const file = path.join(stateDir, NATIVE_MENU_OWNERSHIP_FILE);
  let raw;
  try {
    raw = await readRegularFile(file, 64 * 1024);
  } catch (error) {
    if (error?.code === 'file_missing' || error?.code === 'ENOENT') {
      return {
        state: 'missing',
        file,
        manifest: null,
        pending: null,
        takeover: { managed: false, baselineEnabled: null },
      };
    }
    return {
      state: 'invalid',
      file,
      manifest: null,
      pending: null,
      takeover: { managed: false, baselineEnabled: null },
    };
  }
  let value;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    return {
      state: 'invalid',
      file,
      manifest: null,
      pending: null,
      takeover: { managed: false, baselineEnabled: null },
    };
  }
  if (value?.schemaVersion === OWNERSHIP_MANIFEST_VERSION) {
    const manifest = parseOwnershipManifest(value);
    return manifest
      ? {
        state: 'present',
        file,
        manifest,
        pending: null,
        takeover: { managed: false, baselineEnabled: null },
      }
      : {
        state: 'invalid',
        file,
        manifest: null,
        pending: null,
        takeover: { managed: false, baselineEnabled: null },
      };
  }
  if (value?.schemaVersion !== OWNERSHIP_SCHEMA_VERSION
      || value.connectionId !== NATIVE_MENU_CONNECTION_ID) {
    return {
      state: 'invalid',
      file,
      manifest: null,
      pending: null,
      takeover: { managed: false, baselineEnabled: null },
    };
  }
  const manifest = value.manifest === null ? null : parseOwnershipManifest(value.manifest);
  const pending = value.pending === null ? null : parsePendingTransaction(value.pending);
  const takeover = normalizeTakeoverBaseline(value.takeover);
  const takeoverOnly = takeover?.managed === true
    && typeof takeover.baselineEnabled === 'boolean';
  if ((value.manifest !== null && !manifest)
      || (value.pending !== null && !pending)
      || !takeover
      || (!manifest && !pending && !takeoverOnly)) {
    return {
      state: 'invalid',
      file,
      manifest: null,
      pending: null,
      takeover: { managed: false, baselineEnabled: null },
    };
  }
  if (pending?.operation === 'sync'
      && pending.before
      && manifest
      && fingerprint(pending.before) !== fingerprint(manifest)) {
    return {
      state: 'invalid',
      file,
      manifest: null,
      pending: null,
      takeover: { managed: false, baselineEnabled: null },
    };
  }
  return {
    state: manifest ? 'present' : pending ? 'pending' : 'missing',
    file,
    manifest,
    pending,
    takeover,
  };
}

async function writeAtomicJSON(file, value) {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const existing = await lstatOrNull(file);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw companionError('native_menu_ownership_file_invalid');
  }
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temporary, file);
  } catch (error) {
    try {
      await handle?.close();
    } catch {
      // Preserve the original error.
    }
    try {
      await fs.unlink(temporary);
    } catch {
      // The rename may already have consumed the temporary file.
    }
    throw companionError('native_menu_ownership_write_failed', { cause: error });
  }
}

async function removeOwnershipFile(file) {
  const info = await lstatOrNull(file);
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink()) {
    throw companionError('native_menu_ownership_file_invalid');
  }
  try {
    await fs.unlink(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw companionError('native_menu_ownership_write_failed', { cause: error });
    }
  }
}

async function persistOwnership(ownership, {
  manifest,
  pending,
  takeover = ownership.takeover,
}) {
  await writeAtomicJSON(ownership.file, {
    schemaVersion: OWNERSHIP_SCHEMA_VERSION,
    connectionId: NATIVE_MENU_CONNECTION_ID,
    manifest,
    pending,
    takeover,
  });
  return {
    state: manifest ? 'present' : pending ? 'pending' : 'missing',
    file: ownership.file,
    manifest,
    pending,
    takeover,
  };
}

function ownershipManifest({ connection, models, revision, credentialDigest, now: updatedAt }) {
  return {
    schemaVersion: OWNERSHIP_MANIFEST_VERSION,
    connectionId: NATIVE_MENU_CONNECTION_ID,
    connectionFingerprint: fingerprint(comparableConnection(connection)),
    ...(credentialDigest ? { credentialDigest } : {}),
    models: models.map(model => ({
      id: model.id,
      fingerprint: fingerprint(comparableModel(model)),
    })),
    lastRevision: textOf(revision),
    updatedAt: safePositiveInteger(updatedAt),
  };
}

function stateConnections(state) {
  if (Array.isArray(state?.connections)) return state.connections;
  if (Array.isArray(state?.connections?.saved)) return state.connections.saved;
  if (Array.isArray(state?.connections?.active)) return state.connections.active;
  return [];
}

function activeStateConnections(state) {
  if (Array.isArray(state?.connections?.active)) return state.connections.active;
  if (Array.isArray(state?.connections?.saved)) return state.connections.saved;
  if (Array.isArray(state?.connections)) return state.connections;
  return [];
}

function normalizeDaemonSnapshot(health, state, endpoint) {
  if (!isRecord(health) || !isRecord(state)) {
    throw companionError('native_menu_invalid_daemon_response');
  }
  if (health.state !== 'running' || health.isolated !== true
      || health.pid !== endpoint.pid
      || health.version !== endpoint.version
      || health.buildId !== endpoint.buildId) {
    throw companionError('endpoint_identity_mismatch');
  }
  if (!compatibleVersion(health.version)) {
    throw companionError('kimiwork_plus_version_unsupported');
  }
  const revision = cleanText(state.revision, 256);
  if (!revision) throw companionError('native_menu_revision_missing');
  const integrationMode = state.integrationMode === 'direct' ? 'direct' : 'gateway';
  if (integrationMode !== 'gateway') {
    throw companionError('native_menu_gateway_required');
  }
  if (state.capabilities?.modelEditor?.upstreamProtocol !== true) {
    throw companionError('native_menu_model_editor_unsupported');
  }
  if (state.connections?.restartRequired === true) {
    throw companionError('native_menu_companion_restart_required');
  }
  const connections = stateConnections(state).filter(isRecord);
  if (connections.length !== stateConnections(state).length) {
    throw companionError('native_menu_invalid_daemon_response');
  }
  const activeConnections = activeStateConnections(state).filter(isRecord);
  if (activeConnections.length !== activeStateConnections(state).length) {
    throw companionError('native_menu_invalid_daemon_response');
  }
  const models = rowsOf(state.models).filter(isRecord);
  if (models.length !== rowsOf(state.models).length) {
    throw companionError('native_menu_invalid_daemon_response');
  }
  return {
    revision,
    integrationMode,
    kimiK3Compatibility: state.kimiK3Compatibility !== false,
    autoTakeover: state.autoTakeover === true
      || state.integration?.autoTakeover?.enabled === true,
    autoTakeoverState: isRecord(state.integration?.autoTakeover)
      ? state.integration.autoTakeover
      : null,
    gateway: isRecord(state.gateway) ? { state: state.gateway.state, url: state.gateway.url } : null,
    integration: isRecord(state.integration) ? state.integration : null,
    autoSync: isRecord(state.integration?.autoSync) ? state.integration.autoSync : null,
    connections,
    activeConnections,
    models,
  };
}

async function requestJSON(fetchImpl, endpoint, method, pathname, input, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {
    Authorization: `Bearer ${endpoint.key}`,
    Accept: 'application/json',
  };
  const options = {
    method,
    headers,
    redirect: 'manual',
    credentials: 'omit',
    cache: 'no-store',
    signal: controller.signal,
  };
  if (method === 'POST') {
    headers.Origin = endpoint.url;
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(input);
  }
  let response;
  try {
    response = await fetchImpl(`${endpoint.url}${pathname}`, options);
  } catch (error) {
    throw companionError(controller.signal.aborted
      ? 'native_menu_request_timeout'
      : 'native_menu_daemon_unavailable', { cause: error });
  } finally {
    clearTimeout(timer);
  }
  if (!response || typeof response.status !== 'number') {
    throw companionError('native_menu_invalid_daemon_response');
  }
  if (response.status >= 300 && response.status < 400) {
    throw companionError('native_menu_redirect_refused', { status: response.status });
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw companionError('native_menu_invalid_daemon_response', { cause: error });
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw companionError('native_menu_response_too_large', { status: response.status });
  }
  let payload = {};
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch (error) {
      throw companionError('native_menu_invalid_daemon_response', {
        cause: error,
        status: response.status,
      });
    }
  }
  if (response.status >= 200 && response.status < 300) return payload;
  const daemonCode = textOf(payload?.error?.code);
  if (response.status === 401 || daemonCode === 'unauthorized') {
    throw companionError('native_menu_auth_failed', { status: response.status });
  }
  if (response.status === 403 || daemonCode === 'origin_refused') {
    throw companionError('native_menu_origin_refused', { status: response.status });
  }
  const code = ERROR_CODE_PATTERN.test(daemonCode)
    ? daemonCode
    : response.status === 409 ? 'configuration_conflict' : 'native_menu_daemon_rejected';
  throw companionError(code, { status: response.status });
}

async function inspectRemote(fetchImpl, stateDir, timeoutMs) {
  const endpoint = await readEndpoint(stateDir);
  const health = await requestJSON(fetchImpl, endpoint, 'GET', '/api/health', null, timeoutMs);
  const rawState = await requestJSON(fetchImpl, endpoint, 'GET', '/api/state', null, timeoutMs);
  const snapshot = {
    ...normalizeDaemonSnapshot(health, rawState, endpoint),
    endpoint,
    health,
  };
  return { endpoint, health, rawState, snapshot };
}

function manifestModels(manifest) {
  return manifest ? new Map(manifest.models.map(row => [row.id, row.fingerprint])) : new Map();
}

function assessOwnership(snapshot, ownership) {
  const connection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
  const ownedModels = new Map();
  if (ownership.state === 'invalid') {
    return {
      state: COMPANION_STATE.OWNERSHIP_CONFLICT,
      reason: 'ownership_state_invalid',
      action: COMPANION_ACTION.RESOLVE_OWNERSHIP_CONFLICT,
      connection: null,
      models: [],
      foreignConnections: snapshot.connections.length,
      foreignModels: snapshot.models.length,
    };
  }
  if (ownership.state === 'present') {
    const expectedModels = manifestModels(ownership.manifest);
    for (const id of expectedModels.keys()) {
      const model = snapshot.models.find(row => row.id === id);
      if (model) ownedModels.set(id, model);
    }
    const exactConnection = connection
      && fingerprint(comparableConnection(connection))
        === ownership.manifest.connectionFingerprint;
    // The daemon refreshes capability metadata for the same upstream models.
    // Ownership follows the id set (derived from upstream model and protocol)
    // and the connection identity; a third party still cannot add a different
    // model or take over the reserved connection.
    const exactModels = ownedModels.size === expectedModels.size
      && snapshot.models.filter(row =>
        row.connectionId === NATIVE_MENU_CONNECTION_ID).length === expectedModels.size;
    const extraManagedReference = snapshot.models.some(row =>
      row.connectionId === NATIVE_MENU_CONNECTION_ID && !expectedModels.has(row.id));
    if (!exactConnection || !exactModels || extraManagedReference) {
      return {
        state: COMPANION_STATE.OWNERSHIP_CONFLICT,
        reason: !connection ? 'owned_connection_missing'
          : extraManagedReference ? 'foreign_model_uses_owned_connection'
            : 'owned_configuration_changed',
        action: COMPANION_ACTION.RESOLVE_OWNERSHIP_CONFLICT,
        connection,
        models: [...ownedModels.values()],
        foreignConnections: snapshot.connections.length - (connection ? 1 : 0),
        foreignModels: snapshot.models.length - ownedModels.size,
      };
    }
    return {
      state: COMPANION_STATE.READY,
      reason: 'ownership_verified',
      action: COMPANION_ACTION.KEEP,
      connection,
      models: [...ownedModels.values()],
      foreignConnections: snapshot.connections.length - 1,
      foreignModels: snapshot.models.length - ownedModels.size,
    };
  }

  const managedReference = snapshot.models.some(row => row.connectionId === NATIVE_MENU_CONNECTION_ID);
  if (connection || managedReference) {
    if (connection?.providerPresetId === NATIVE_MENU_PROVIDER_PRESET_ID) {
      return {
        state: COMPANION_STATE.MIGRATION_REQUIRED,
        reason: 'ownership_state_missing',
        action: COMPANION_ACTION.SYNC_TO_ADOPT,
        connection,
        models: managedReference
          ? snapshot.models.filter(row => row.connectionId === NATIVE_MENU_CONNECTION_ID)
          : [],
        foreignConnections: snapshot.connections.length - 1,
        foreignModels: snapshot.models.filter(row => row.connectionId !== NATIVE_MENU_CONNECTION_ID).length,
      };
    }
    return {
      state: COMPANION_STATE.OWNERSHIP_CONFLICT,
      reason: 'reserved_connection_collision',
      action: COMPANION_ACTION.RESOLVE_OWNERSHIP_CONFLICT,
      connection: connection || null,
      models: [],
      foreignConnections: snapshot.connections.length - (connection ? 1 : 0),
      foreignModels: snapshot.models.length,
    };
  }
  if (snapshot.connections.length || snapshot.models.length) {
    return {
      state: COMPANION_STATE.FOREIGN_WORKSPACE,
      reason: 'existing_unowned_configuration',
      action: COMPANION_ACTION.RESOLVE_FOREIGN_WORKSPACE,
      connection: null,
      models: [],
      foreignConnections: snapshot.connections.length,
      foreignModels: snapshot.models.length,
    };
  }
  return {
    state: COMPANION_STATE.UNOWNED,
    reason: 'workspace_empty',
    action: COMPANION_ACTION.CREATE,
    connection: null,
    models: [],
    foreignConnections: 0,
    foreignModels: 0,
  };
}

function publicStatus(snapshot, ownership, assessment) {
  const takeoverEnabled = snapshot.autoTakeover;
  const managedTakeover = ownership.takeover?.managed === true;
  const evidence = nativeEvidence(snapshot, { managedTakeover });
  const canReconcile = (
    (assessment.state === COMPANION_STATE.READY && ownership.state === 'present')
    || ((assessment.state === COMPANION_STATE.UNOWNED
      || assessment.state === COMPANION_STATE.FOREIGN_WORKSPACE
      || assessment.state === COMPANION_STATE.MIGRATION_REQUIRED))
  );
  const canOwn = assessment.state === COMPANION_STATE.READY
    || assessment.state === COMPANION_STATE.UNOWNED
    || assessment.state === COMPANION_STATE.FOREIGN_WORKSPACE
    || assessment.state === COMPANION_STATE.MIGRATION_REQUIRED;
  const blockedBy = [];
  if (assessment.state !== COMPANION_STATE.READY
      && assessment.state !== COMPANION_STATE.UNOWNED
      && assessment.state !== COMPANION_STATE.FOREIGN_WORKSPACE
      && assessment.state !== COMPANION_STATE.MIGRATION_REQUIRED) {
    blockedBy.push(assessment.reason);
  }
  return {
    state: assessment.state,
    reason: assessment.reason,
    action: assessment.state === COMPANION_STATE.FOREIGN_WORKSPACE
        || (takeoverEnabled && assessment.state === COMPANION_STATE.UNOWNED)
        ? COMPANION_ACTION.ENABLE_MANAGED_TAKEOVER
        : assessment.state === COMPANION_STATE.READY && evidence.readiness === 'pending'
          ? COMPANION_ACTION.WAIT_FOR_NATIVE_SYNC
          : assessment.state === COMPANION_STATE.READY && evidence.readiness === 'blocked'
            ? COMPANION_ACTION.REPAIR_NATIVE_SYNC
            : assessment.action,
    canOwn,
    canManage: canOwn,
    canReconcile,
    compatible: true,
    endpoint: {
      url: snapshot.endpoint?.url || '',
      version: snapshot.health.version,
      buildId: snapshot.health.buildId,
      pid: snapshot.health.pid,
    },
    revision: snapshot.revision,
    integrationMode: snapshot.integrationMode,
    kimiK3Compatibility: snapshot.kimiK3Compatibility,
    autoTakeover: takeoverEnabled,
    ownership: {
      state: ownership.state,
      connectionId: NATIVE_MENU_CONNECTION_ID,
      modelCount: assessment.models.length,
      takeover: managedTakeover ? 'managed'
        : takeoverEnabled ? 'external' : 'none',
    },
    workspace: {
      connections: snapshot.connections.length,
      models: snapshot.models.length,
      foreignConnections: assessment.foreignConnections,
      foreignModels: assessment.foreignModels,
    },
    guards: {
      endpointTrusted: true,
      authVerified: true,
      compatibleVersion: true,
      gatewayMode: snapshot.integrationMode === 'gateway',
      upstreamProtocolEditor: true,
      autoTakeoverDisabled: !takeoverEnabled || managedTakeover,
      ownershipVerified: assessment.state === COMPANION_STATE.READY,
      workspaceEmpty: snapshot.connections.length === 0 && snapshot.models.length === 0,
    },
    startup: {
      serviceAutoStart: false,
      takeoverAutoStart: takeoverEnabled,
      catalogAutoSyncAfterSave: snapshot.autoSync !== null,
      autoTakeoverCurrentlyEnabled: takeoverEnabled,
      autoSync: snapshot.autoSync,
    },
    blockedBy,
    warnings: takeoverEnabled && !managedTakeover ? ['auto_takeover_already_enabled'] : [],
    ...evidence,
    pendingOperation: ownership.pending?.operation || '',
  };
}

function failedStatus(endpoint, error) {
  const code = endpointErrorCode(error);
  let state = COMPANION_STATE.UNAVAILABLE;
  let action = COMPANION_ACTION.START_OR_REPAIR_DAEMON;
  let reason = code || 'native_menu_unavailable';
  let compatible = false;
  if (code === 'native_menu_auth_failed') {
    state = COMPANION_STATE.AUTH_FAILED;
    action = COMPANION_ACTION.REFRESH_ENDPOINT;
  } else if ([
    'kimiwork_plus_version_unsupported',
    'native_menu_gateway_required',
    'native_menu_model_editor_unsupported',
  ].includes(code)) {
    state = COMPANION_STATE.INCOMPATIBLE;
    action = COMPANION_ACTION.UPGRADE_OR_SWITCH_GATEWAY;
  } else if ([
    'endpoint_invalid',
    'endpoint_untrusted',
    'endpoint_identity_mismatch',
    'native_menu_invalid_daemon_response',
    'native_menu_revision_missing',
  ].includes(code)) {
    reason = code;
    action = COMPANION_ACTION.START_OR_REPAIR_DAEMON;
  }
  return {
    state,
    reason,
    action,
    canOwn: false,
    canManage: false,
    canReconcile: false,
    compatible,
    endpoint: endpoint ? {
      url: endpoint.url,
      version: endpoint.version,
      buildId: endpoint.buildId,
      pid: endpoint.pid,
    } : null,
    revision: '',
    integrationMode: '',
    kimiK3Compatibility: false,
    autoTakeover: false,
    ownership: {
      state: 'unknown',
      connectionId: NATIVE_MENU_CONNECTION_ID,
      modelCount: 0,
    },
    workspace: {
      connections: 0,
      models: 0,
      foreignConnections: 0,
      foreignModels: 0,
    },
    guards: {
      endpointTrusted: false,
      authVerified: false,
      compatibleVersion: false,
      gatewayMode: false,
      upstreamProtocolEditor: false,
      autoTakeoverDisabled: false,
      ownershipVerified: false,
      workspaceEmpty: false,
    },
    startup: {
      serviceAutoStart: false,
      takeoverAutoStart: false,
      catalogAutoSyncAfterSave: false,
      autoTakeoverCurrentlyEnabled: false,
      autoSync: null,
    },
    blockedBy: [reason],
    warnings: [],
    readiness: 'blocked',
    sync: 'unavailable',
    syncReason: reason,
    syncPending: false,
    takeover: 'disabled',
    automatic: false,
    nativeEvidence: {
      integrationState: '',
      imported: false,
      applied: false,
      adopted: false,
      routeCleanupPending: false,
    },
  };
}

function foreignSnapshot(snapshot, ownership, projectedManifest = null) {
  const ownedIDs = new Set([
    ...(ownership.state === 'present' ? ownership.manifest.models : []).map(row => row.id),
    ...rowsOf(projectedManifest?.models).map(row => row.id),
  ]);
  stdAssertNoForeignManagedReference(snapshot);
  return {
    connections: snapshot.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
    models: snapshot.models.filter(row => !ownedIDs.has(row.id)),
  };
}

function stdAssertNoForeignManagedReference(snapshot) {
  for (const model of snapshot.models) {
    if (model.connectionId === NATIVE_MENU_CONNECTION_ID
        && !/^kimi-magpie-[a-f0-9]{24}$/.test(textOf(model.id))
        && !/^magpie-[a-f0-9]{24}$/.test(textOf(model.id))) {
      throw companionError('native_menu_foreign_model_uses_owned_connection');
    }
  }
}

function insertAt(rows, index, values) {
  const output = rows.slice();
  output.splice(Math.max(0, Math.min(index, output.length)), 0, ...values);
  return output;
}

function placeConnection(snapshot, connection) {
  const index = snapshot.connections.findIndex(row => row.id === NATIVE_MENU_CONNECTION_ID);
  const foreign = snapshot.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID);
  return insertAt(foreign, index < 0 ? foreign.length : index, [connection]);
}

function placeModels(snapshot, ownership, models) {
  const ownedIDs = ownership.state === 'present'
    ? new Set(ownership.manifest.models.map(row => row.id))
    : new Set();
  const ownIndex = snapshot.models.findIndex(row => ownedIDs.has(row.id)
    || row.connectionId === NATIVE_MENU_CONNECTION_ID);
  const foreign = snapshot.models.filter(row => !ownedIDs.has(row.id)
    && row.connectionId !== NATIVE_MENU_CONNECTION_ID);
  return insertAt(foreign, ownIndex < 0 ? foreign.length : ownIndex, models);
}

function verifyForeignPreserved(before, after) {
  if (!sameValue(before.connections, after.connections)
      || !sameValue(before.models, after.models)) {
    throw companionError('native_menu_foreign_config_changed');
  }
}

function verifyOwnedSnapshot(snapshot, desiredConnection, desiredModels) {
  const connection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
  if (!connection
      || !sameValue(comparableConnection(connection), comparableConnection(desiredConnection))) {
    throw companionError('native_menu_write_not_verified');
  }
  const actualRows = snapshot.models.filter(row =>
    row.connectionId === NATIVE_MENU_CONNECTION_ID);
  const expectedIDs = new Set(desiredModels.map(model => textOf(model.id)));
  // The daemon may store refreshed capability metadata for the same upstream
  // model. The id (which derives from upstream model and protocol) proves the
  // write landed; the manifest is then built from the rows it actually stored.
  if (actualRows.length !== expectedIDs.size
      || actualRows.some(row => !expectedIDs.has(textOf(row.id)))) {
    throw companionError('native_menu_write_not_verified');
  }
  return {
    connection,
    models: actualRows.map(comparableModel)
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function validateRemoteForeignRows(snapshot) {
  const connectionIDs = new Set(snapshot.connections.map(row => row.id));
  if (connectionIDs.size !== snapshot.connections.length) {
    throw companionError('native_menu_foreign_config_invalid');
  }
  const modelIDs = new Set(snapshot.models.map(row => row.id));
  if (modelIDs.size !== snapshot.models.length) {
    throw companionError('native_menu_foreign_config_invalid');
  }
}

function assertManagedWorkspaceSafe(snapshot, desired, ownership) {
  const knownOwned = manifestModels(ownership.manifest);
  const allowedOwnedIDs = ownership.state === 'present'
    ? new Set(knownOwned.keys())
    : new Set(desired.models.map(model => model.id));
  for (const model of snapshot.models) {
    if (model.connectionId === NATIVE_MENU_CONNECTION_ID && !allowedOwnedIDs.has(model.id)) {
      throw companionError('native_menu_unknown_owned_model');
    }
  }
  for (const connection of snapshot.connections) {
    if (connection.id !== NATIVE_MENU_CONNECTION_ID
        && connection.providerPresetId === NATIVE_MENU_PROVIDER_PRESET_ID) {
      throw companionError('native_menu_unknown_owned_connection');
    }
  }

  const foreignConnections = snapshot.connections.filter(row =>
    row.id !== NATIVE_MENU_CONNECTION_ID);
  const foreignConnectionIDs = new Set(foreignConnections.map(row => textOf(row.id)));
  const desiredModelIDs = new Set(desired.models.map(model => model.id));
  if (foreignConnectionIDs.has(NATIVE_MENU_CONNECTION_ID)
      || [...desiredModelIDs].some(id => foreignConnectionIDs.has(id))) {
    throw companionError('native_menu_foreign_connection_id_collision');
  }
  const foreignModels = snapshot.models.filter(row =>
    row.connectionId !== NATIVE_MENU_CONNECTION_ID
    && !knownOwned.has(row.id));
  if (foreignModels.some(row => desiredModelIDs.has(row.id))) {
    throw companionError('native_menu_model_id_collision');
  }
  return { foreignConnections, foreignModels };
}

const FOREIGN_CONNECTION_WRITABLE = new Set(['id', 'name', 'providerPresetId', 'baseURL', 'apiKeyEnv', 'protocols']);
const FOREIGN_CONNECTION_READ_ONLY = new Set(['modelCount', 'apiKeySet', 'environment', 'legacy',
  'credentialError', 'credentialRecovery']);

function writableForeignConnection(row) {
  const fields = Object.entries(row).filter(([key]) => !FOREIGN_CONNECTION_READ_ONLY.has(key));
  if (fields.some(([key]) => !FOREIGN_CONNECTION_WRITABLE.has(key))) {
    throw companionError('native_menu_foreign_config_invalid');
  }
  // An omitted protocol lets the daemon preserve a pre-existing legacy row.
  return Object.fromEntries(fields.filter(([key, value]) =>
    key !== 'protocols' || !Array.isArray(value) || value.length <= 1));
}

async function assertSafeAdoption(snapshot, desired, ownership, { allowCreateWithForeign = false } = {}) {
  const currentConnection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
  if (!currentConnection) {
    if (snapshot.models.some(row => row.connectionId === NATIVE_MENU_CONNECTION_ID)) {
      throw companionError('native_menu_ownership_conflict');
    }
    if ((snapshot.connections.length || snapshot.models.length) && !allowCreateWithForeign) {
      throw companionError('native_menu_foreign_workspace');
    }
    return { kind: 'create' };
  }
  if (ownership.state === 'invalid') throw companionError('native_menu_ownership_conflict');
  if (ownership.state === 'present') return { kind: 'update' };
  if (currentConnection.providerPresetId !== NATIVE_MENU_PROVIDER_PRESET_ID
      || !sameValue(
        comparableManagedConnectionIdentity(currentConnection),
        comparableManagedConnectionIdentity(desired.connection),
      )) {
    throw companionError('native_menu_ownership_conflict');
  }
  const referenced = snapshot.models.filter(row =>
    row.connectionId === NATIVE_MENU_CONNECTION_ID);
  // A menu model id derives from its upstream model and protocol. Adopt on
  // the id set and connection identity; capability metadata may already have
  // been refreshed by the daemon.
  const ownedIDs = referenced.map(row => textOf(row.id)).sort();
  const wantedIDs = desired.models.map(row => textOf(row.id)).sort();
  if (!sameValue(ownedIDs, wantedIDs)) {
    throw companionError('native_menu_ownership_conflict');
  }
  return { kind: 'adopt' };
}

// The daemon may refresh capability metadata (context size, reasoning efforts,
// output limit) for the same upstream model after a catalog change. Those rows
// still belong to this plugin: a menu model id derives from its upstream model
// and protocol. Ownership therefore follows the id set and the connection
// identity, and the manifest is rebuilt from the rows the daemon actually
// stored. A different model id or another owner of the reserved connection is
// still a conflict.
function sameOwnedModelIds(snapshot, manifest) {
  if (!manifest) return false;
  const connection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
  if (!connection
      || fingerprint(comparableConnection(connection)) !== manifest.connectionFingerprint) {
    return false;
  }
  const expected = manifestModels(manifest);
  const referenced = snapshot.models.filter(row =>
    row.connectionId === NATIVE_MENU_CONNECTION_ID);
  return referenced.length === expected.size
    && referenced.every(row => expected.has(row.id));
}

function assertManifestMatches(snapshot, ownership) {
  if (ownership.state !== 'present') return;
  if (!sameOwnedModelIds(snapshot, ownership.manifest)) {
    throw companionError('native_menu_ownership_conflict');
  }
}

function manifestMatchesSnapshot(snapshot, manifest) {
  if (!manifest) return false;
  const connection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
  if (!connection
      || fingerprint(comparableConnection(connection)) !== manifest.connectionFingerprint) {
    return false;
  }
  const expected = manifestModels(manifest);
  const actual = snapshot.models.filter(row =>
    row.connectionId === NATIVE_MENU_CONNECTION_ID);
  if (actual.length !== expected.size) return false;
  return actual.every(row => expected.get(row.id)
    && fingerprint(comparableModel(row)) === expected.get(row.id));
}

function hasOwnedReferences(snapshot) {
  return snapshot.connections.some(row => row.id === NATIVE_MENU_CONNECTION_ID)
    || snapshot.models.some(row => row.connectionId === NATIVE_MENU_CONNECTION_ID);
}

function foreignRowsFingerprint(snapshot, manifest) {
  const ownedIDs = manifestModels(manifest);
  return fingerprint({
    connections: snapshot.connections.filter(row => row.id !== NATIVE_MENU_CONNECTION_ID),
    models: snapshot.models.filter(row => !ownedIDs.has(row.id)
      && row.connectionId !== NATIVE_MENU_CONNECTION_ID),
  });
}

function manifestForDesired(desired, revision, nowValue) {
  return ownershipManifest({
    connection: desired.connection,
    models: desired.models,
    revision,
    now: nowValue,
  });
}

function manifestForSnapshot(snapshot, expected, nowValue) {
  const connection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
  const ownIDs = manifestModels(expected);
  const models = snapshot.models.filter(row => ownIDs.has(row.id));
  if (!connection || models.length !== ownIDs.size) {
    throw companionError('native_menu_ownership_conflict');
  }
  return ownershipManifest({
    connection,
    models,
    revision: snapshot.revision,
    now: nowValue,
  });
}

async function settlePendingOwnership(inspected, ownership, nowValue) {
  if (!ownership.pending) return ownership;
  const { snapshot } = inspected;
  const pending = ownership.pending;
  if (pending.operation === 'sync') {
    // The applied rows may carry refreshed capability metadata for the same
    // upstream models. Settle on the owned id set and re-manifest from what
    // the daemon actually stored, so a catalog refresh cannot wedge the
    // pending write into an ownership conflict forever.
    if (sameOwnedModelIds(snapshot, pending.after)) {
      if (foreignRowsFingerprint(snapshot, pending.after) !== pending.foreignFingerprint) {
        throw companionError('native_menu_foreign_config_changed');
      }
      const manifest = manifestForSnapshot(snapshot, pending.after, nowValue);
      return persistOwnership(ownership, {
        manifest,
        pending: null,
        takeover: pending.managed
          ? { managed: true, baselineEnabled: pending.takeoverBaseline }
          : ownership.takeover,
      });
    }
    const oldConfiguration = pending.before
      ? manifestMatchesSnapshot(snapshot, pending.before)
      : !hasOwnedReferences(snapshot);
    if (oldConfiguration) return ownership;
    throw companionError('native_menu_ownership_conflict');
  }
  if (manifestMatchesSnapshot(snapshot, pending.before)) {
    return ownership;
  }
  if (!hasOwnedReferences(snapshot)) {
    return ownership;
  }
  throw companionError('native_menu_ownership_conflict');
}

const AUTO_SYNC_PENDING_STATES = new Set([
  'scheduled',
  'syncing',
  'deferred_offline',
  'waiting_unmanaged',
  'waiting_login',
]);
const AUTO_SYNC_BLOCKED_STATES = new Set(['requires_restart', 'failed']);

export const STALE_NATIVE_CATALOG = 'native_catalog_stale_models';

export function managedModelsOf(snapshot) {
  return rowsOf(snapshot?.models).filter(row => row?.connectionId === NATIVE_MENU_CONNECTION_ID);
}

export function managedAliasValidation(integration, managedModels) {
  const models = Array.isArray(managedModels) ? managedModels : [];
  const aliases = integration?.aliases;
  if (!isRecord(aliases)) return { valid: false, stale: false, aliases: [] };
  if (!models.length) return { valid: false, stale: true, aliases: [] };
  const modelIDs = models.map(row => textOf(row?.id));
  const keys = Object.keys(aliases);
  const values = keys.map(key => aliases[key]);
  const uniqueValues = new Set(values);
  const valid = keys.length === modelIDs.length
    && new Set(modelIDs).size === modelIDs.length
    && modelIDs.every(id => id && Object.hasOwn(aliases, id))
    && values.every(alias => typeof alias === 'string' && alias.length > 0)
    && uniqueValues.size === values.length;
  return { valid, stale: !valid, aliases: valid ? values : [] };
}

// The daemon readback can cover the whole Kimi account directory. Verify
// only the managed model IDs and aliases owned by this plugin; additional
// account models are deliberately ignored.
export function readbackVerification(snapshot, managedModels = managedModelsOf(snapshot)) {
  const integration = snapshot?.integration;
  const readback = integration?.readback;
  const models = Array.isArray(managedModels) ? managedModels : [];
  const empty = { managedCount: models.length, matchedCount: 0, aliases: [] };
  if (!isRecord(readback)) return { state: 'absent', ...empty };
  const aliasCheck = managedAliasValidation(integration, models);
  if (aliasCheck.stale) return { state: 'stale', ...empty, aliases: aliasCheck.aliases };
  if (!aliasCheck.valid || !Array.isArray(readback.aliases)) {
    return { state: 'unverified', ...empty, aliases: aliasCheck.aliases };
  }
  if (!Number.isSafeInteger(readback.models) || readback.models < 0) {
    return { state: 'unverified', ...empty, aliases: aliasCheck.aliases };
  }
  if (readback.aliases.some(alias => typeof alias !== 'string' || alias.length === 0)) {
    return { state: 'unverified', ...empty, aliases: aliasCheck.aliases };
  }
  const actual = new Set(readback.aliases);
  const matchedCount = aliasCheck.aliases.filter(alias => actual.has(alias)).length;
  if (readback.models < models.length || matchedCount !== aliasCheck.aliases.length) {
    return {
      state: 'stale', managedCount: models.length, matchedCount, aliases: aliasCheck.aliases,
    };
  }
  const gatewayURL = normalizeBaseURL(snapshot?.gateway?.url);
  const verified = integration?.applied === true
    && readback.active === true
    && readback.accountVerified === true
    && !cleanText(readback.reason)
    && readback.profilePresent === true
    && readback.storePresent === true
    && readback.configPresent === true
    && cleanText(readback.credentialRef)
    && readback.credentialRef === integration.credentialRef
    && snapshot?.gateway?.state === 'running'
    && gatewayURL === snapshot.gateway.url
    && readback.url === snapshot.gateway.url
    && rowsOf(snapshot.activeConnections).some(row =>
      row?.id === NATIVE_MENU_CONNECTION_ID && row.apiKeySet === true);
  return {
    state: verified ? 'verified' : 'unverified',
    managedCount: models.length,
    matchedCount,
    aliases: aliasCheck.aliases,
  };
}

// Kimi may retain account models that Magpie does not manage. Compare only
// the model rows and aliases owned by this integration.
export function nativeCatalogHasStaleModels(integration, managedModels) {
  if (integration?.applied !== true || integration?.readback?.active !== true
      || integration.readback.accountVerified !== true || cleanText(integration.readback.reason)
      || !Array.isArray(managedModels) || !managedModels.length
      || !Number.isSafeInteger(integration.readback.models)
      || integration.readback.models < 0
      || !Array.isArray(integration.readback.aliases)) return false;
  const aliasCheck = managedAliasValidation(integration, managedModels);
  if (aliasCheck.stale) return true;
  if (!aliasCheck.valid) return false;
  const actualAliases = integration.readback.aliases;
  if (actualAliases.some(alias => typeof alias !== 'string' || alias.length === 0)) return false;
  const actual = new Set(actualAliases);
  return integration.readback.models < managedModels.length
    || aliasCheck.aliases.some(alias => !actual.has(alias));
}

// A restarted daemon can have an idle queue and an already applied directory.
// Accept the directory only after the active account and owned aliases verify.
function verifiedIdleDirectory(snapshot) {
  const { integration: i, autoSync } = snapshot;
  if (autoSync?.state !== 'idle' || autoSync.pending || autoSync.reason
      || !snapshot.autoTakeover || i?.state !== 'ready' || i.applied !== true || i.imported !== true
      || i.routeCleanupPending || i.reason) return false;
  return readbackVerification(snapshot).state === 'verified';
}

function nativeEvidence(snapshot, {
  release = false,
  managedTakeover = false,
  managedPending = false,
} = {}) {
  const autoSync = snapshot.autoSync;
  const verification = !release && managedTakeover ? readbackVerification(snapshot) : null;
  const readbackKnown = Boolean(verification && verification.state !== 'absent');
  const verifiedIdle = !release && managedTakeover && verifiedIdleDirectory(snapshot);
  const sync = verifiedIdle ? 'synced' : cleanText(autoSync?.state, 64) || 'unavailable';
  const syncReason = cleanText(autoSync?.reason, 256);
  const syncPending = autoSync?.pending === true;
  const integration = isRecord(snapshot.integration) ? snapshot.integration : {};
  const nativeImport = isRecord(integration.nativeImport) ? integration.nativeImport : {};
  const applied = integration.applied === true || nativeImport.applied === true;
  const adopted = integration.adopted === true || nativeImport.adopted === true;
  const routeCleanupPending = integration.routeCleanupPending === true
    || nativeImport.routeCleanupPending === true;
  let readiness = 'blocked';
  let reason = syncReason || 'native_sync_evidence_missing';

  if (release && (applied || adopted || routeCleanupPending)) {
    reason = 'native_models_still_active';
  } else if (AUTO_SYNC_BLOCKED_STATES.has(sync)) {
    reason = syncReason || `native_sync_${sync}`;
  } else if (syncPending || AUTO_SYNC_PENDING_STATES.has(sync)) {
    readiness = 'pending';
    reason = syncReason || `native_sync_${sync}`;
  } else if (!release && managedTakeover && sync === 'synced'
      && readbackKnown && verification.state === 'stale') {
    readiness = 'pending';
    reason = STALE_NATIVE_CATALOG;
  } else if (!release && managedTakeover && sync === 'synced'
      && readbackKnown && verification.state !== 'verified') {
    reason = 'native_readback_unverified';
  } else if (sync === 'synced') {
    readiness = 'ready';
    reason = '';
  } else if (release && sync === 'idle') {
    readiness = 'ready';
    reason = '';
  } else if (sync === 'idle') {
    readiness = 'pending';
    reason = 'native_sync_not_observed';
  } else if (sync === 'unavailable') {
    reason = 'native_sync_evidence_unavailable';
  } else {
    reason = syncReason || 'native_sync_not_verified';
  }

  return {
    readiness,
    sync,
    syncReason: reason,
    syncPending,
    ...(readbackKnown && Number.isSafeInteger(verification.matchedCount)
      ? { importedCount: verification.matchedCount } : {}),
    takeover: managedPending
      ? 'managed_pending'
      : managedTakeover && snapshot.autoTakeover
        ? 'managed'
        : snapshot.autoTakeover ? 'externally_enabled' : 'disabled',
    automatic: managedTakeover && snapshot.autoTakeover,
    nativeEvidence: {
      integrationState: cleanText(integration.state, 64),
      imported: integration.imported === true || nativeImport.imported === true,
      applied,
      adopted,
      routeCleanupPending,
    },
  };
}

function syncPayload(snapshot, desired, ownership, desiredManifest) {
  const foreign = foreignSnapshot(snapshot, ownership, desiredManifest);
  const connections = placeConnection(snapshot, {
    ...desired.connection,
    apiKey: desired.apiKey,
  });
  const models = placeModels(snapshot, ownership, desired.models);
  const payload = {
    revision: snapshot.revision,
    connections: connections.map(row => row.id === NATIVE_MENU_CONNECTION_ID ? row : writableForeignConnection(row)),
    models,
  };
  assertWorkspaceRequestSize(payload);
  return { payload, foreign };
}

function assertWorkspaceRequestSize(payload) {
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_WORKSPACE_REQUEST_BYTES) {
    throw companionError('native_menu_workspace_too_large');
  }
}

function releasePayload(snapshot, foreign) {
  const payload = {
    revision: snapshot.revision,
    connections: foreign.connections.map(writableForeignConnection),
    models: foreign.models,
  };
  assertWorkspaceRequestSize(payload);
  return payload;
}

async function postWorkspace(fetchImpl, endpoint, payload, timeoutMs) {
  return requestJSON(
    fetchImpl,
    endpoint,
    'POST',
    '/api/workspace',
    payload,
    timeoutMs,
  );
}

async function postAutoTakeover(fetchImpl, endpoint, snapshot, enabled, timeoutMs) {
  const response = await requestJSON(
    fetchImpl,
    endpoint,
    'POST',
    '/api/auto-takeover',
    { revision: snapshot.revision, enabled },
    timeoutMs,
  );
  const after = responseSnapshot(endpoint, snapshot.health, response);
  if (after.autoTakeover !== enabled) {
    throw companionError('native_menu_auto_takeover_not_verified');
  }
  return after;
}

function responseSnapshot(endpoint, health, response) {
  const state = response?.state;
  return {
    ...normalizeDaemonSnapshot(health, state, endpoint),
    endpoint,
    health,
  };
}

function publicReadyStatus(snapshot, manifest, extra = {}) {
  const ownership = { state: 'present', manifest };
  const managedTakeover = extra.managedTakeover === true;
  const managedPending = extra.managedPending === true;
  const evidence = nativeEvidence(snapshot, { managedTakeover, managedPending });
  return {
    state: managedPending ? COMPANION_STATE.TAKEOVER_PENDING : COMPANION_STATE.READY,
    reason: 'reconciled',
    action: managedPending
      ? COMPANION_ACTION.RESUME_MANAGED_TAKEOVER
      : evidence.readiness === 'pending'
      ? COMPANION_ACTION.WAIT_FOR_NATIVE_SYNC
      : evidence.readiness === 'blocked'
        ? COMPANION_ACTION.REPAIR_NATIVE_SYNC
        : COMPANION_ACTION.KEEP,
    canOwn: managedTakeover || !snapshot.autoTakeover,
    canManage: managedTakeover || !snapshot.autoTakeover,
    canReconcile: true,
    compatible: true,
    endpoint: {
      url: snapshot.endpoint.url,
      version: snapshot.health.version,
      buildId: snapshot.health.buildId,
      pid: snapshot.health.pid,
    },
    revision: snapshot.revision,
    integrationMode: snapshot.integrationMode,
    kimiK3Compatibility: snapshot.kimiK3Compatibility,
    autoTakeover: snapshot.autoTakeover,
    ownership: {
      state: ownership.state,
      connectionId: NATIVE_MENU_CONNECTION_ID,
      modelCount: manifest.models.length,
      takeover: managedTakeover ? 'managed' : 'none',
    },
    workspace: {
      connections: snapshot.connections.length,
      models: snapshot.models.length,
      foreignConnections: snapshot.connections.length - 1,
      foreignModels: snapshot.models.length - manifest.models.length,
    },
    guards: {
      endpointTrusted: true,
      authVerified: true,
      compatibleVersion: true,
      gatewayMode: snapshot.integrationMode === 'gateway',
      upstreamProtocolEditor: true,
      autoTakeoverDisabled: !snapshot.autoTakeover || managedTakeover,
      ownershipVerified: true,
      workspaceEmpty: false,
    },
    startup: {
      serviceAutoStart: false,
      takeoverAutoStart: snapshot.autoTakeover,
      catalogAutoSyncAfterSave: snapshot.autoSync !== null,
      autoTakeoverCurrentlyEnabled: snapshot.autoTakeover,
      autoSync: snapshot.autoSync,
    },
    blockedBy: snapshot.autoTakeover && !managedTakeover ? ['auto_takeover_enabled'] : [],
    warnings: snapshot.autoTakeover && !managedTakeover ? ['auto_takeover_already_enabled'] : [],
    ...evidence,
    ...extra,
  };
}

function publicTakeoverPendingStatus(snapshot, ownership, reason = 'managed_takeover_pending') {
  const evidence = nativeEvidence(snapshot, { managedPending: true });
  return {
    state: COMPANION_STATE.TAKEOVER_PENDING,
    reason,
    action: COMPANION_ACTION.RESUME_MANAGED_TAKEOVER,
    canOwn: false,
    canManage: false,
    canReconcile: false,
    compatible: true,
    endpoint: {
      url: snapshot.endpoint.url,
      version: snapshot.health.version,
      buildId: snapshot.health.buildId,
      pid: snapshot.health.pid,
    },
    revision: snapshot.revision,
    integrationMode: snapshot.integrationMode,
    kimiK3Compatibility: snapshot.kimiK3Compatibility,
    autoTakeover: snapshot.autoTakeover,
    ownership: {
      state: ownership.state,
      connectionId: NATIVE_MENU_CONNECTION_ID,
      modelCount: ownership.manifest?.models.length || 0,
      takeover: 'managed_pending',
    },
    workspace: {
      connections: snapshot.connections.length,
      models: snapshot.models.length,
      foreignConnections: snapshot.connections.filter(row =>
        row.id !== NATIVE_MENU_CONNECTION_ID).length,
      foreignModels: snapshot.models.filter(row =>
        row.connectionId !== NATIVE_MENU_CONNECTION_ID).length,
    },
    startup: {
      serviceAutoStart: false,
      takeoverAutoStart: true,
      catalogAutoSyncAfterSave: snapshot.autoSync !== null,
      autoTakeoverCurrentlyEnabled: snapshot.autoTakeover,
      autoSync: snapshot.autoSync,
    },
    blockedBy: [reason],
    warnings: [],
    ...evidence,
  };
}

function publicReleaseStatus(snapshot, {
  released,
  changed,
  reason,
  revision = snapshot.revision,
  ownershipState = 'present',
} = {}) {
  const evidence = nativeEvidence(snapshot, { release: true });
  const configurationRemoved = !hasOwnedReferences(snapshot);
  const readiness = !released && !configurationRemoved ? 'pending' : evidence.readiness;
  const syncReason = !released && !configurationRemoved
    ? 'owned_configuration_removal_pending'
    : evidence.syncReason;
  const blockedBy = released ? [] : [syncReason || 'native_cleanup_not_verified'];
  const ownConnectionCount = snapshot.connections.some(row =>
    row.id === NATIVE_MENU_CONNECTION_ID) ? 1 : 0;
  const ownModelCount = snapshot.models.filter(row =>
    row.connectionId === NATIVE_MENU_CONNECTION_ID).length;
  return {
    state: released ? COMPANION_STATE.RELEASED : COMPANION_STATE.RELEASE_PENDING,
    reason: released ? reason : syncReason,
    action: released
      ? COMPANION_ACTION.ENABLE_NATIVE_MENU_MODE
      : !configurationRemoved
        ? COMPANION_ACTION.RESUME_RELEASE
        : evidence.readiness === 'blocked'
        ? COMPANION_ACTION.REPAIR_NATIVE_CLEANUP
        : COMPANION_ACTION.WAIT_FOR_NATIVE_CLEANUP,
    canOwn: false,
    canManage: false,
    canReconcile: false,
    compatible: true,
    endpoint: {
      url: snapshot.endpoint.url,
      version: snapshot.health.version,
      buildId: snapshot.health.buildId,
      pid: snapshot.health.pid,
    },
    revision,
    integrationMode: snapshot.integrationMode,
    kimiK3Compatibility: snapshot.kimiK3Compatibility,
    autoTakeover: snapshot.autoTakeover,
    released,
    changed: changed === true,
    ownership: {
      state: ownershipState,
      connectionId: NATIVE_MENU_CONNECTION_ID,
      modelCount: ownModelCount,
    },
    workspace: {
      connections: snapshot.connections.length,
      models: snapshot.models.length,
      foreignConnections: snapshot.connections.length - ownConnectionCount,
      foreignModels: snapshot.models.length - ownModelCount,
    },
    startup: {
      serviceAutoStart: false,
      takeoverAutoStart: snapshot.autoTakeover,
      catalogAutoSyncAfterSave: snapshot.autoSync !== null,
      autoTakeoverCurrentlyEnabled: snapshot.autoTakeover,
      autoSync: snapshot.autoSync,
    },
    blockedBy,
    warnings: [],
    ...evidence,
    readiness,
    syncReason,
    automatic: false,
  };
}

export function createNativeMenuCompanion({
  stateDir,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  now = Date.now,
} = {}) {
  if (!cleanText(stateDir, 32768) || !path.isAbsolute(stateDir)) {
    throw companionError('native_menu_state_dir_required');
  }
  if (typeof fetchImpl !== 'function') {
    throw companionError('native_menu_fetch_required');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000) {
    throw companionError('native_menu_invalid_timeout');
  }
  const resolvedStateDir = path.resolve(stateDir);
  let apiKeyDigest = '';
  let releasedForeignFingerprint = '';
  let queue = Promise.resolve();

  const enqueue = task => {
    const result = queue.catch(() => {}).then(task);
    queue = result.catch(() => {});
    return result;
  };

  const releasedBaselineAssessment = snapshot => {
    if (!releasedForeignFingerprint
        || hasOwnedReferences(snapshot)
        || foreignRowsFingerprint(snapshot, null) !== releasedForeignFingerprint) {
      return null;
    }
    return {
      state: COMPANION_STATE.UNOWNED,
      reason: 'verified_release_baseline',
      action: COMPANION_ACTION.CREATE,
      connection: null,
      models: [],
      foreignConnections: snapshot.connections.length,
      foreignModels: snapshot.models.length,
    };
  };

  const disableManagedReleaseTakeover = async (snapshot, ownership) => {
    const takeover = releaseTakeoverBaseline(ownership);
    if (!takeover.managed || !snapshot.autoTakeover) return snapshot;
    const foreignBefore = foreignRowsFingerprint(snapshot, null);
    const after = await postAutoTakeover(
      fetchImpl,
      snapshot.endpoint,
      snapshot,
      false,
      timeoutMs,
    );
    if (hasOwnedReferences(after)
        && foreignRowsFingerprint(after, ownership.manifest) !== foreignBefore) {
      throw companionError('native_menu_foreign_config_changed');
    }
    return after;
  };

  const finishVerifiedRelease = async (snapshot, ownership, { changed, reason }) => {
    let finalSnapshot = await disableManagedReleaseTakeover(snapshot, ownership);
    const evidence = nativeEvidence(finalSnapshot, { release: true });
    if (hasOwnedReferences(finalSnapshot) || evidence.readiness !== 'ready') {
      return publicReleaseStatus(finalSnapshot, {
        released: false,
        changed,
        reason: hasOwnedReferences(finalSnapshot)
          ? 'owned_configuration_removal_pending'
          : 'native_cleanup_pending',
      });
    }
    const takeover = releaseTakeoverBaseline(ownership);
    if (takeover.managed
        && takeover.baselineEnabled === true
        && !finalSnapshot.autoTakeover) {
      const foreignBefore = foreignRowsFingerprint(finalSnapshot, null);
      finalSnapshot = await postAutoTakeover(
        fetchImpl,
        finalSnapshot.endpoint,
        finalSnapshot,
        true,
        timeoutMs,
      );
      if (hasOwnedReferences(finalSnapshot)
          || foreignRowsFingerprint(finalSnapshot, null) !== foreignBefore) {
        throw companionError('native_menu_release_not_verified');
      }
    }
    await removeOwnershipFile(ownership.file);
    apiKeyDigest = '';
    releasedForeignFingerprint = foreignRowsFingerprint(finalSnapshot, null);
    return publicReleaseStatus(finalSnapshot, {
      released: true,
      changed,
      reason,
      ownershipState: 'missing',
    });
  };

  const readStatusInternal = async () => {
    let endpoint = null;
    try {
      const inspected = await inspectRemote(fetchImpl, resolvedStateDir, timeoutMs);
      endpoint = inspected.endpoint;
      validateRemoteForeignRows(inspected.snapshot);
      let ownership = await readOwnership(resolvedStateDir);
      ownership = await settlePendingOwnership(inspected, ownership, now());
      if (ownership.pending?.operation === 'sync' && ownership.pending.managed) {
        return publicTakeoverPendingStatus(inspected.snapshot, ownership);
      }
      if (ownership.pending?.operation === 'release') {
        if (!hasOwnedReferences(inspected.snapshot)) {
          const evidence = nativeEvidence(inspected.snapshot, { release: true });
          if (evidence.readiness === 'ready') {
            return finishVerifiedRelease(inspected.snapshot, ownership, {
              changed: false,
              reason: 'owned_configuration_removed',
            });
          }
        }
        return publicReleaseStatus(inspected.snapshot, {
          released: false,
          changed: false,
          reason: hasOwnedReferences(inspected.snapshot)
            ? 'owned_configuration_removal_pending'
            : 'native_cleanup_pending',
        });
      }
      const assessment = releasedBaselineAssessment(inspected.snapshot)
        || assessOwnership(inspected.snapshot, ownership);
      return publicStatus({
        ...inspected.snapshot,
        endpoint: inspected.endpoint,
        health: inspected.health,
      }, ownership, assessment);
    } catch (error) {
      return failedStatus(endpoint, error);
    }
  };

  async function readStatus() {
    return enqueue(readStatusInternal);
  }

  async function assertCanOwn() {
    return enqueue(async () => {
      const status = await readStatusInternal();
      if (!status.canOwn) {
        if (status.reason === 'native_menu_companion_restart_required') {
          throw companionError(status.reason, { status });
        }
        const code = status.state === COMPANION_STATE.FOREIGN_WORKSPACE
          ? 'native_menu_foreign_workspace'
          : status.state === COMPANION_STATE.OWNERSHIP_CONFLICT
            ? 'native_menu_ownership_conflict'
            : status.state === COMPANION_STATE.RELEASE_PENDING
              ? 'native_menu_release_pending'
            : status.state === COMPANION_STATE.TAKEOVER_PENDING
              ? 'native_menu_takeover_pending'
            : status.state === COMPANION_STATE.INCOMPATIBLE
              ? 'native_menu_incompatible'
              : status.state === COMPANION_STATE.AUTH_FAILED
                ? 'native_menu_auth_failed'
                : status.warnings.includes('auto_takeover_already_enabled')
                  ? 'native_menu_auto_takeover_enabled'
                  : status.state === COMPANION_STATE.MIGRATION_REQUIRED
                    ? 'native_menu_migration_required'
                    : 'native_menu_unavailable';
        throw companionError(code, { status });
      }
      return status;
    });
  }

  async function syncOnce(input, { reusedEndpoint } = {}) {
    const desiredInput = normalizeSyncInput(input);
    const desired = {
      ...desiredInput,
      connection: desiredConnection(desiredInput),
    };
    const desiredKeyDigest = secretDigest(desired.apiKey);
    let lastConflict = null;
    let claimAuthorized = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const inspected = await inspectRemote(fetchImpl, resolvedStateDir, timeoutMs);
      const { snapshot } = inspected;
      validateRemoteForeignRows(snapshot);
      let ownership = await readOwnership(resolvedStateDir);
      ownership = await settlePendingOwnership(inspected, ownership, now());
      const pendingManaged = ownership.pending?.operation === 'sync'
        && ownership.pending.managed;
      if (pendingManaged && !desired.managed) {
        throw companionError('native_menu_takeover_pending', {
          status: publicTakeoverPendingStatus(snapshot, ownership),
        });
      }
      if (ownership.pending?.operation === 'release') {
        if (!hasOwnedReferences(snapshot)) {
          const evidence = nativeEvidence(snapshot, { release: true });
          if (evidence.readiness === 'ready') {
            await finishVerifiedRelease(snapshot, ownership, {
              changed: false,
              reason: 'owned_configuration_removed',
            });
            releasedForeignFingerprint = foreignRowsFingerprint(snapshot, null);
            ownership = await readOwnership(resolvedStateDir);
          }
        }
        if (ownership.pending?.operation === 'release') {
          throw companionError('native_menu_release_pending', {
            status: publicReleaseStatus(snapshot, {
              released: false,
              changed: false,
              reason: hasOwnedReferences(snapshot)
                ? 'owned_configuration_removal_pending'
                : 'native_cleanup_pending',
            }),
          });
        }
      }
      const pendingSyncAuthorized = ownership.pending?.operation === 'sync'
        && (ownership.pending.before
          ? manifestMatchesSnapshot(snapshot, ownership.pending.before)
          : !hasOwnedReferences(snapshot));
      const releasedAssessment = releasedBaselineAssessment(snapshot);
      const assessment = releasedAssessment || assessOwnership(snapshot, ownership);
      if (!desired.managed
          && snapshot.autoTakeover
          && assessment.state !== COMPANION_STATE.READY) {
        throw companionError('native_menu_auto_takeover_enabled', {
          status: publicStatus({ ...snapshot, endpoint: inspected.endpoint, health: inspected.health },
            ownership, assessment),
        });
      }
      if (assessment.state === COMPANION_STATE.FOREIGN_WORKSPACE
          && !desired.managed
          && !claimAuthorized
          && !releasedAssessment
          && !pendingSyncAuthorized) {
        throw companionError('native_menu_foreign_workspace', {
          status: publicStatus({ ...snapshot, endpoint: inspected.endpoint, health: inspected.health },
            ownership, assessment),
        });
      }
      if (assessment.state === COMPANION_STATE.OWNERSHIP_CONFLICT) {
        throw companionError('native_menu_ownership_conflict', {
          status: publicStatus({ ...snapshot, endpoint: inspected.endpoint, health: inspected.health },
            ownership, assessment),
        });
      }
      if (ownership.state !== 'present'
          && (assessment.state === COMPANION_STATE.UNOWNED
            || assessment.state === COMPANION_STATE.FOREIGN_WORKSPACE)) {
        // The first attempt establishes that this explicit transition started
        // from an empty workspace. A later revision conflict may add unrelated
        // rows, which are preserved, but a pre-existing foreign workspace must
        // still fail above.
        claimAuthorized = true;
      }
      if (desired.managed) {
        assertManagedWorkspaceSafe(snapshot, desired, ownership);
        if (assessment.state === COMPANION_STATE.FOREIGN_WORKSPACE) {
          claimAuthorized = true;
        }
      }
      assertManifestMatches(snapshot, ownership);
      const adoption = await assertSafeAdoption(snapshot, desired, ownership, {
        allowCreateWithForeign: desired.managed
          || claimAuthorized
          || Boolean(releasedAssessment)
          || pendingSyncAuthorized,
      });
      const desiredManifest = manifestForDesired(desired, snapshot.revision, now());
      const configurationUnchanged = sameOwnedModelIds(snapshot, desiredManifest);
      const sameDaemon = reusedEndpoint?.pid === inspected.endpoint.pid
        && reusedEndpoint.url === inspected.endpoint.url
        && reusedEndpoint.buildId === inspected.endpoint.buildId;
      const savedConnection = snapshot.connections.find(row => row.id === NATIVE_MENU_CONNECTION_ID);
      const credentialUnchanged = apiKeyDigest === desiredKeyDigest
        || (sameDaemon && ownership.manifest?.credentialDigest === desiredKeyDigest
          && ownership.manifest.lastRevision === snapshot.revision && savedConnection?.apiKeySet === true);
      const managedTakeoverActive = ownership.takeover.managed === true
        && snapshot.autoTakeover;
      const takeoverBaseline = desired.managed
        ? managedTakeoverBaseline(ownership, snapshot)
        : null;
      const currentEvidence = desired.managed ? readbackVerification(snapshot) : null;
      const readbackKnown = currentEvidence && currentEvidence.state !== 'absent';
      const managedEvidenceReady = !desired.managed
        || (managedTakeoverActive && snapshot.autoSync?.pending !== true
          && ((snapshot.autoSync?.state === 'synced'
            && (!readbackKnown || currentEvidence.state === 'verified'))
            || verifiedIdleDirectory(snapshot)));
      if (configurationUnchanged
          && credentialUnchanged
          && managedEvidenceReady) {
        const staleManifest = ownership.state === 'present'
          && !manifestMatchesSnapshot(snapshot, ownership.manifest);
        const manifest = adoption.kind === 'adopt' || ownership.state !== 'present' || staleManifest
          ? manifestForSnapshot(snapshot, desiredManifest, now())
          : ownership.manifest;
        if (manifest !== ownership.manifest) {
          ownership = await persistOwnership(ownership, {
            manifest,
            pending: null,
            takeover: desired.managed
              ? { managed: true, baselineEnabled: takeoverBaseline }
              : ownership.takeover,
          });
        }
        const reportingManaged = snapshot.autoTakeover
          && (desired.managed || ownership.takeover.managed === true);
        apiKeyDigest = desiredKeyDigest;
        releasedForeignFingerprint = '';
        return publicReadyStatus({
          ...snapshot,
          endpoint: inspected.endpoint,
          health: inspected.health,
        }, manifest, {
          changed: false,
          adopted: adoption.kind === 'adopt',
          reconciled: true,
          posted: false,
          credentialRefreshed: false,
          automatic: reportingManaged,
          managedTakeover: reportingManaged,
        });
      }

      const prepared = syncPayload(snapshot, desired, ownership, desiredManifest);
      const pending = {
        operation: 'sync',
        before: ownership.manifest,
        after: desiredManifest,
        foreignFingerprint: fingerprint(prepared.foreign),
        createdAt: now(),
        managed: desired.managed,
        takeoverBaseline,
      };
      ownership = await persistOwnership(ownership, {
        manifest: ownership.manifest,
        pending,
      });

      if (desired.managed) {
        const baselineConnection = snapshot.connections.find(row =>
          row.id === NATIVE_MENU_CONNECTION_ID) || null;
        const knownBefore = manifestModels(ownership.manifest);
        const baselineModels = snapshot.models.filter(row => knownBefore.has(row.id));
        let current = snapshot;
        try {
          if (current.autoTakeover) {
            current = await postAutoTakeover(
              fetchImpl,
              inspected.endpoint,
              current,
              false,
              timeoutMs,
            );
            verifyForeignPreserved(
              prepared.foreign,
              foreignSnapshot(current, ownership, desiredManifest),
            );
          }

          let workspaceWritten = false;
          // A daemon restart keeps the rows but not the evidence that it
          // synced them. Write the same workspace once to obtain fresh
          // evidence instead of leaving the directory "write not verified".
          const currentVerification = readbackVerification(current);
          const readbackKnown = currentVerification.state !== 'absent';
          const staleCatalog = nativeCatalogHasStaleModels(
            current.integration,
            managedModelsOf(current),
          );
          const needsWrite = !configurationUnchanged || !credentialUnchanged
            || current.autoSync?.pending === true
            || staleCatalog
            || (current.autoSync?.state !== 'synced'
              && !verifiedIdleDirectory(current))
            || (readbackKnown && currentVerification.state !== 'verified');
          let verified;
          let manifest;
          if (needsWrite) {
            const currentPayload = syncPayload(current, desired, ownership, desiredManifest);
            verifyForeignPreserved(prepared.foreign, currentPayload.foreign);
            const response = await postWorkspace(
              fetchImpl,
              inspected.endpoint,
              currentPayload.payload,
              timeoutMs,
            );
            current = responseSnapshot(inspected.endpoint, inspected.health, response);
            workspaceWritten = true;
            verifyForeignPreserved(
              prepared.foreign,
              foreignSnapshot(current, ownership, desiredManifest),
            );
            verified = verifyOwnedSnapshot(current, desired.connection, desired.models);
          } else {
            verified = verifyOwnedSnapshot(current, desired.connection, desired.models);
          }
          manifest = ownershipManifest({
            connection: verified.connection,
            models: verified.models,
            revision: current.revision,
            credentialDigest: desiredKeyDigest,
            now: now(),
          });

          if (!current.autoTakeover) {
            const beforeEnable = current;
            current = await postAutoTakeover(
              fetchImpl,
              inspected.endpoint,
              current,
              true,
              timeoutMs,
            );
            verifyForeignPreserved(
              foreignSnapshot(beforeEnable, {
                state: 'missing',
                manifest,
              }, desiredManifest),
              foreignSnapshot(current, {
                state: 'missing',
                manifest,
              }, desiredManifest),
            );
          }

          await persistOwnership(ownership, {
            manifest: { ...manifest, lastRevision: current.revision },
            pending: null,
            takeover: {
              managed: true,
              baselineEnabled: takeoverBaseline,
            },
          });
          apiKeyDigest = desiredKeyDigest;
          releasedForeignFingerprint = '';
          return publicReadyStatus({
            ...current,
            endpoint: inspected.endpoint,
            health: inspected.health,
          }, manifest, {
            changed: !configurationUnchanged
              || !credentialUnchanged
              || !managedTakeoverActive,
            adopted: adoption.kind === 'adopt',
            reconciled: true,
            posted: workspaceWritten,
            credentialRefreshed: !credentialUnchanged,
            automatic: true,
            managedTakeover: true,
          });
        } catch (error) {
          try {
            const recovery = await inspectRemote(fetchImpl, resolvedStateDir, timeoutMs);
            let recovered = recovery.snapshot;
            const currentForeign = foreignSnapshot(recovered, ownership, desiredManifest);
            const matchesBefore = pending.before
              ? manifestMatchesSnapshot(recovered, pending.before)
              : !hasOwnedReferences(recovered);
            const matchesAfter = manifestMatchesSnapshot(recovered, pending.after);
            if (fingerprint(currentForeign) === pending.foreignFingerprint
                && (matchesBefore || matchesAfter)) {
              if (!matchesBefore) {
                const rollbackPayload = {
                  revision: recovered.revision,
                  connections: currentForeign.connections.map(writableForeignConnection),
                  models: currentForeign.models,
                };
                if (baselineConnection) {
                  rollbackPayload.connections.push(writableForeignConnection(baselineConnection));
                  rollbackPayload.models.push(...baselineModels);
                }
                const rollbackResponse = await postWorkspace(
                  fetchImpl,
                  inspected.endpoint,
                  rollbackPayload,
                  timeoutMs,
                );
                recovered = responseSnapshot(
                  inspected.endpoint,
                  inspected.health,
                  rollbackResponse,
                );
                verifyForeignPreserved(
                  currentForeign,
                  foreignSnapshot(recovered, ownership, desiredManifest),
                );
                if (baselineConnection) {
                  verifyOwnedSnapshot(recovered, baselineConnection, baselineModels);
                } else if (hasOwnedReferences(recovered)) {
                  throw companionError('native_menu_release_not_verified');
                }
              }
              if (pending.takeoverBaseline && !recovered.autoTakeover) {
                recovered = await postAutoTakeover(
                  fetchImpl,
                  inspected.endpoint,
                  recovered,
                  true,
                  timeoutMs,
                );
              } else if (!pending.takeoverBaseline && recovered.autoTakeover) {
                recovered = await postAutoTakeover(
                  fetchImpl,
                  inspected.endpoint,
                  recovered,
                  false,
                  timeoutMs,
                );
              }
              if (ownership.manifest) {
                await persistOwnership(ownership, {
                  manifest: ownership.manifest,
                  pending: null,
                  takeover: ownership.takeover,
                });
              } else {
                await removeOwnershipFile(ownership.file);
              }
            }
          } catch {
            // The durable pending transaction remains authoritative.
          }
          if (error?.code === 'configuration_conflict') {
            lastConflict = error;
            continue;
          }
          throw error;
        }
      }

      let response;
      try {
        response = await postWorkspace(
          fetchImpl,
          inspected.endpoint,
          prepared.payload,
          timeoutMs,
        );
      } catch (error) {
        if (error?.code === 'configuration_conflict') {
          lastConflict = error;
          continue;
        }
        throw error;
      }
      const after = responseSnapshot(inspected.endpoint, inspected.health, response);
      const foreignAfter = foreignSnapshot(after, {
        state: 'missing',
        manifest: null,
      }, desiredManifest);
      verifyForeignPreserved(prepared.foreign, foreignAfter);
      const verified = verifyOwnedSnapshot(after, desired.connection, desired.models);
      const manifest = ownershipManifest({
        connection: verified.connection,
        models: verified.models,
        revision: after.revision,
        credentialDigest: desiredKeyDigest,
        now: now(),
      });
      await persistOwnership(ownership, { manifest, pending: null });
      apiKeyDigest = desiredKeyDigest;
      releasedForeignFingerprint = '';
      const reportingManaged = after.autoTakeover
        && ownership.takeover.managed === true;
      return publicReadyStatus({
        ...after,
        endpoint: inspected.endpoint,
        health: inspected.health,
      }, manifest, {
        changed: !configurationUnchanged || !credentialUnchanged,
        adopted: adoption.kind === 'adopt',
        reconciled: true,
        posted: true,
        credentialRefreshed: !credentialUnchanged,
        automatic: reportingManaged,
        managedTakeover: reportingManaged,
      });
    }
    throw companionError('native_menu_configuration_conflict', {
      cause: lastConflict,
    });
  }

  async function sync(input, options) {
    return enqueue(() => syncOnce(input, options));
  }

  async function resumeManagedWorkspace(input) {
    return enqueue(async () => {
      const desiredInput = normalizeSyncInput({ ...input, managed: true });
      const inspected = await inspectRemote(fetchImpl, resolvedStateDir, timeoutMs);
      validateRemoteForeignRows(inspected.snapshot);
      let ownership = await readOwnership(resolvedStateDir);
      ownership = await settlePendingOwnership(inspected, ownership, now());

      if (ownership.pending?.operation === 'release') {
        const ownedConfigurationPresent = hasOwnedReferences(inspected.snapshot);
        const matchesBefore = manifestMatchesSnapshot(
          inspected.snapshot,
          ownership.pending.before,
        );
        if (ownedConfigurationPresent && !matchesBefore) {
          throw companionError('native_menu_ownership_conflict');
        }
        const foreignFingerprint = foreignRowsFingerprint(
          inspected.snapshot,
          ownedConfigurationPresent ? ownership.manifest : null,
        );
        if (foreignFingerprint !== ownership.pending.foreignFingerprint) {
          throw companionError('native_menu_foreign_config_changed');
        }
        ownership = await persistOwnership(ownership, {
          manifest: ownedConfigurationPresent ? ownership.manifest : null,
          pending: null,
          takeover: releaseTakeoverBaseline(ownership),
        });
      }

      return syncOnce({ ...desiredInput, managed: true });
    });
  }

  async function enableManagedWorkspace(input) {
    return enqueue(() => syncOnce({ ...input, managed: true }));
  }

  async function releaseOnce() {
    let lastConflict = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const inspected = await inspectRemote(fetchImpl, resolvedStateDir, timeoutMs);
      let current = inspected.snapshot;
      validateRemoteForeignRows(current);
      let ownership = await readOwnership(resolvedStateDir);
      if (ownership.state === 'invalid') {
        throw companionError('native_menu_ownership_conflict');
      }
      ownership = await settlePendingOwnership(inspected, ownership, now());

      if (ownership.pending?.operation !== 'release') {
        if (!ownership.manifest) {
          if (ownership.pending?.operation === 'sync' && ownership.pending.managed) {
            throw companionError('native_menu_takeover_pending', {
              status: publicTakeoverPendingStatus(current, ownership),
            });
          }
          if (hasOwnedReferences(current)) {
            throw companionError('native_menu_migration_required');
          }
          const evidence = nativeEvidence(current, { release: true });
          if (evidence.readiness !== 'ready') {
            return publicReleaseStatus(current, {
              released: false,
              changed: false,
              reason: evidence.readiness === 'blocked'
                ? 'native_cleanup_blocked'
                : 'native_cleanup_pending',
              ownershipState: 'missing',
            });
          }
          await removeOwnershipFile(ownership.file);
          apiKeyDigest = '';
          releasedForeignFingerprint = '';
          return publicReleaseStatus(current, {
            released: true,
            changed: false,
            reason: 'ownership_not_present',
            ownershipState: 'missing',
          });
        }
        const assessment = assessOwnership(current, ownership);
        if (assessment.state !== COMPANION_STATE.READY) {
          throw companionError('native_menu_ownership_conflict', {
            status: publicStatus({
              ...current,
              endpoint: inspected.endpoint,
              health: inspected.health,
            }, ownership, assessment),
          });
        }
      }

      let preparedForeign = null;
      if (hasOwnedReferences(current)) {
        assertManifestMatches(current, ownership);
        preparedForeign = foreignSnapshot(current, ownership);
        releasePayload(current, preparedForeign);
      }
      const takeover = releaseTakeoverBaseline(ownership);
      const pendingForeign = preparedForeign || foreignSnapshot(current, ownership);
      if (ownership.pending?.operation === 'release'
          && fingerprint(pendingForeign) !== ownership.pending.foreignFingerprint) {
        ownership = await persistOwnership(ownership, {
          manifest: ownership.manifest,
          pending: {
            ...ownership.pending,
            foreignFingerprint: fingerprint(pendingForeign),
          },
        });
      }
      if (ownership.pending?.operation !== 'release') {
        ownership = await persistOwnership(ownership, {
          manifest: ownership.manifest,
          pending: {
            operation: 'release',
            before: ownership.manifest,
            after: null,
            foreignFingerprint: fingerprint(pendingForeign),
            createdAt: now(),
            managed: takeover.managed,
            takeoverBaseline: takeover.baselineEnabled,
          },
        });
      }

      try {
        current = await disableManagedReleaseTakeover(current, ownership);
      } catch (error) {
        if (error?.code === 'configuration_conflict') {
          lastConflict = error;
          continue;
        }
        throw error;
      }

      if (!hasOwnedReferences(current)) {
        return finishVerifiedRelease(current, ownership, {
          changed: attempt > 0,
          reason: 'owned_configuration_removed',
        });
      }
      if (preparedForeign) {
        verifyForeignPreserved(preparedForeign, foreignSnapshot(current, ownership));
      }
      const foreign = foreignSnapshot(current, ownership);
      const payload = releasePayload(current, foreign);
      let response;
      try {
        response = await postWorkspace(
          fetchImpl,
          inspected.endpoint,
          payload,
          timeoutMs,
        );
      } catch (error) {
        if (error?.code === 'configuration_conflict') {
          lastConflict = error;
          continue;
        }
        throw error;
      }
      const after = responseSnapshot(inspected.endpoint, inspected.health, response);
      if (after.connections.some(row => row.id === NATIVE_MENU_CONNECTION_ID)
          || after.models.some(row =>
            ownership.manifest.models.some(owned => owned.id === row.id)
            || row.connectionId === NATIVE_MENU_CONNECTION_ID)) {
        throw companionError('native_menu_release_not_verified');
      }
      verifyForeignPreserved(foreign, {
        connections: after.connections,
        models: after.models,
      });
      return finishVerifiedRelease(after, ownership, {
        changed: true,
        reason: 'owned_configuration_removed',
      });
    }
    throw companionError('native_menu_configuration_conflict', {
      cause: lastConflict,
    });
  }

  async function release() {
    return enqueue(releaseOnce);
  }

  return {
    readStatus,
    assertCanOwn,
    sync,
    resumeManagedWorkspace,
    enableManagedWorkspace,
    release,
  };
}

// Magpie restores the Agent connection before unloading the shared host.
// The watchdog still owns the daemon during this last cleanup attempt.
export async function releaseDisconnectedNativeMenu(stateDir, connectionFile, daemonPid) {
  const companion = createNativeMenuCompanion({ stateDir });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let connection;
    try { connection = JSON.parse(await fs.readFile(connectionFile, 'utf8')); }
    catch (error) { if (error?.code !== 'ENOENT') return false; }
    if (connection?.enabled === true || (await readEndpoint(stateDir)).pid !== daemonPid) return false;
    if ((await companion.release()).released) return true;
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500));
  }
  return false;
}

if (import.meta.main && process.argv[2] === '--release-disconnected') {
  const [, , , stateDir, connectionFile, daemonPid] = process.argv;
  const released = await releaseDisconnectedNativeMenu(stateDir, connectionFile, Number(daemonPid))
    .catch(() => false);
  process.exitCode = released ? 0 : 1;
}
