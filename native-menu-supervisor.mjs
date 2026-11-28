import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { nativeCatalogHasStaleModels } from './native-menu-companion.mjs';

export const NATIVE_MENU_SUPERVISOR_STATE_FILE = 'native-menu-supervisor.json';
export const NATIVE_MENU_SUPERVISOR_LOCK_FILE = 'native-menu-supervisor.lock';
export const KWP_SERVICE_LABEL = 'dev.kimi-work-plus.daemon';
export const MAGPIE_MANAGED_STARTUP_VALUE = 'Magpie.NativeMenuSupervisor';

const SCHEMA_VERSION = 1;
const LOCK_SCHEMA_VERSION = 1;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 3000;
const DEFAULT_START_TIMEOUT_MS = 15000;
const DEFAULT_OPERATION_TIMEOUT_MS = 30000;
const ROUTE_IDENTITY_REPAIR_TIMEOUT_MS = 180000;
const NATIVE_SYNC_RETRY_TIMEOUT_MS = 60000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_LAUNCH_TIMEOUT_MS = 8000;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_POLL_INTERVAL_MS = 25;
const DEFAULT_LOCK_STALE_MS = 60000;
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const SAFE_CODE = /^[a-z][a-z0-9_]{0,100}$/;
const SAFE_BUILD_ID = /^[A-Za-z0-9._+-]{1,160}$/;
const ENDPOINT_KEY = /^[a-f0-9]{64}$/i;
const OWNER_TOKEN = /^[a-f0-9]{64}$/;
const HEALTH_STATES = new Set(['running']);
const RECOVERABLE_HEALTH_ERRORS = new Set([
  'native_menu_supervisor_daemon_unavailable', 'native_menu_supervisor_request_timeout',
]);
const ROUTE_IDENTITY_REASON = 'base_url_changed';
const MAGPIE_NATIVE_CONNECTION_ID = 'magpie-native-menu';

// Magpie's plugin host exits synchronously. Keep Windows process handles so
// the daemon cannot outlive its host or stop a replacement daemon.
const OWNED_DAEMON_SCRIPT = `
$ErrorActionPreference = 'Stop'
$owner = [Diagnostics.Process]::GetProcessById([int]$config.owner)
$null = $owner.Handle
$start = [Diagnostics.ProcessStartInfo]::new($config.binary)
$start.Arguments = '--state-dir "' + $config.stateDir + '"'
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.WorkingDirectory = [IO.Path]::GetDirectoryName($config.binary)
if ($owner.HasExited) { exit 0 }
$daemon = [Diagnostics.Process]::Start($start)
$null = $daemon.Handle
while (!$daemon.HasExited -and !$owner.WaitForExit(500)) {}
if (!$daemon.HasExited) {
  try {
    $cleanup = [Diagnostics.ProcessStartInfo]::new($config.bun)
    $cleanup.Arguments = 'run "' + $config.releaseModule + '" --release-disconnected "' +
      $config.stateDir + '" "' + $config.connectionFile + '" ' + $daemon.Id
    $cleanup.UseShellExecute = $false
    $cleanup.CreateNoWindow = $true
    $child = [Diagnostics.Process]::Start($cleanup)
    if (!$child.WaitForExit(20000)) { $child.Kill() }
  } finally {
    if (!$daemon.HasExited) { $daemon.Kill() }
  }
}`;

const execFileAsync = promisify(execFile);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 2048) => typeof value === 'string'
  && value.length > 0 && value.length <= max && !/[\x00-\x1f]/.test(value) ? value : '';
const fail = code => Object.assign(new Error(code), { code });
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const normalizeWindowsPath = value => path.win32.normalize(String(value || '')).replace(/\\+$/, '').toLowerCase();
const sameWindowsPath = (left, right) => normalizeWindowsPath(left) === normalizeWindowsPath(right);
const withinWindowsPath = (candidate, root) => {
  const normalizedCandidate = normalizeWindowsPath(candidate);
  const normalizedRoot = normalizeWindowsPath(root);
  return normalizedCandidate === normalizedRoot
    || normalizedCandidate.startsWith(normalizedRoot + '\\');
};
function safeStatusExtra(value) {
  if (Array.isArray(value)) return value.map(safeStatusExtra);
  if (isObject(value)) return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(?:key|api_?key|token|access_?token|secret|password|authorization)$/i.test(key))
    .map(([key, entry]) => [key, safeStatusExtra(entry)]));
  if (typeof value === 'string') return text(value, 32768);
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  return value === null ? null : undefined;
}

function status(state, action, reason, extra = {}) {
  return {
    state,
    action,
    ...(reason ? { reason: SAFE_CODE.test(reason) ? reason : 'native_menu_supervisor_failed' } : {}),
    ...safeStatusExtra(extra),
  };
}

function endpointView(endpoint) {
  return endpoint ? {
    url: endpoint.url,
    pid: endpoint.pid,
    version: endpoint.version,
    buildId: endpoint.buildId,
  } : null;
}

function startupView(definition, service, runValue) {
  if (definition.bundled) {
    return { mode: 'magpie_host', registered: false, enabled: true, runValuePresent: false };
  }
  const official = definition.officialService === true;
  return {
    mode: official ? 'official_service' : 'managed_run',
    registered: official ? service?.registered === true : Boolean(runValue),
    enabled: official ? service?.enabled === true : Boolean(runValue),
    runValuePresent: typeof runValue === 'string' && runValue.length > 0,
    loginStart: official ? definition.loginStart === true : Boolean(runValue),
  };
}

function installationView(definition, endpoint = null) {
  return definition ? {
    verified: true,
    buildId: definition.buildId || endpoint?.buildId || '',
    root: path.win32.dirname(definition.binary),
  } : { verified: false };
}

function liveView(definition, endpoint, live, startup) {
  return {
    installation: installationView(definition, endpoint),
    endpoint: endpointView(endpoint),
    service: live.service ? {
      label: KWP_SERVICE_LABEL,
      running: live.service.running,
      registered: live.service.registered,
      enabled: live.service.enabled,
    } : { label: KWP_SERVICE_LABEL, mode: definition.bundled ? 'bundled' : 'portable' },
    startup,
  };
}

async function lstatOrNull(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

async function readSecureJSON(file, maxBytes = MAX_JSON_BYTES) {
  const info = await lstatOrNull(file);
  if (!info) return { missing: true, value: null };
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw fail('native_menu_supervisor_file_invalid');
  }
  const raw = await fs.readFile(file, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw fail('native_menu_supervisor_file_invalid');
  try { return { missing: false, value: JSON.parse(raw) }; }
  catch { throw fail('native_menu_supervisor_file_invalid'); }
}

async function atomicJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

function commandParts(command) {
  const parts = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === '"') { quoted = !quoted; continue; }
    if (!quoted && /\s/.test(char)) {
      if (current) { parts.push(current); current = ''; }
      continue;
    }
    current += char;
  }
  if (quoted) return [];
  if (current) parts.push(current);
  return parts;
}

function validCommandForDefinition(command, definition) {
  const parts = commandParts(command);
  if (parts.length < 4) return false;
  if (!sameWindowsPath(parts[0], definition.binary)) return false;
  const stateIndex = parts.findIndex(part => part.toLowerCase() === '--state-dir');
  if (stateIndex < 1 || !parts[stateIndex + 1] || !sameWindowsPath(parts[stateIndex + 1], definition.stateDir)) {
    return false;
  }
  return parts.some(part => part.toLowerCase() === '--start-background');
}

function commandReferencesDefinition(command, definition) {
  const parts = commandParts(command);
  return parts.some(part => sameWindowsPath(part, definition.binary)
    || sameWindowsPath(part, definition.stateDir));
}

function quoteWindowsArgument(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`;
}

function parseStartupRows(output) {
  if (typeof output !== 'string') return [];
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s{4}(.+?)\s{4}(REG_[A-Z0-9_]+)\s{4}(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    if (!name) continue;
    rows.push({ name, type: match[2], command: match[3].trim() });
  }
  return rows;
}

function managedStartupIsValid(value) {
  return isObject(value) && value.owned === true
    && value.valueName === MAGPIE_MANAGED_STARTUP_VALUE
    && text(value.command, 32768)
    && /^[a-f0-9]{64}$/.test(value.commandSha256 || '')
    && createHash('sha256').update(value.command).digest('hex') === value.commandSha256;
}

function bundledOwnershipIsValid(value) {
  return isObject(value) && value.owned === true
    && OWNER_TOKEN.test(value.ownerToken || '')
    && Number.isSafeInteger(value.hostPid) && value.hostPid > 0
    && Number.isSafeInteger(value.watcherPid) && value.watcherPid > 0
    && Number.isSafeInteger(value.daemonPid) && value.daemonPid > 0
    && text(value.buildId, 160) && SAFE_BUILD_ID.test(value.buildId);
}

function supervisorLeaseIsValid(value) {
  return isObject(value)
    && value.schemaVersion === LOCK_SCHEMA_VERSION
    && OWNER_TOKEN.test(value.ownerToken || '')
    && Number.isSafeInteger(value.hostPid) && value.hostPid > 0
    && Number.isSafeInteger(value.createdAt) && value.createdAt > 0
    && Number.isSafeInteger(value.expiresAt) && value.expiresAt > value.createdAt;
}

function normalizedExpectedRoots({ env, installationRoot }) {
  const roots = [];
  if (installationRoot) roots.push(installationRoot);
  if (env.KIMI_WORK_PLUS_INSTALL_DIR) roots.push(env.KIMI_WORK_PLUS_INSTALL_DIR);
  if (env.LOCALAPPDATA) roots.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'Kimi Work+'));
  if (env.ProgramFiles) roots.push(path.win32.join(env.ProgramFiles, 'Kimi Work+'));
  if (env['ProgramFiles(x86)']) roots.push(path.win32.join(env['ProgramFiles(x86)'], 'Kimi Work+'));
  return [...new Set(roots.filter(value => text(value, 32768) && path.win32.isAbsolute(value))
    .map(value => path.win32.normalize(value)))];
}

function stateDirCandidates({ env, kwpStateDir }) {
  return [...new Set([
    kwpStateDir,
    env.KIMI_WORK_PLUS_STATE_DIR,
    env.APPDATA ? path.win32.join(env.APPDATA, 'kimi-work-plus') : '',
  ].filter(value => text(value, 32768) && path.win32.isAbsolute(value))
    .map(value => path.win32.normalize(value)))];
}

function validDefinition(raw, {
  source,
  stateRoot,
  allowedRoots,
}) {
  if (!isObject(raw) || raw.label !== KWP_SERVICE_LABEL || !text(raw.buildId, 160)
      || !SAFE_BUILD_ID.test(raw.buildId) || !path.win32.isAbsolute(raw.binary || '')
      || path.win32.basename(raw.binary).toLowerCase() !== 'gateway-daemon.exe'
      || !path.win32.isAbsolute(raw.stateDir || '') || !sameWindowsPath(raw.stateDir, stateRoot)) {
    throw fail('native_menu_supervisor_installation_unverified');
  }
  const binary = path.win32.normalize(raw.binary);
  const root = path.win32.dirname(binary);
  if (!allowedRoots.some(expected => sameWindowsPath(root, expected))) {
    throw fail('native_menu_supervisor_installation_unverified');
  }
  const stateDir = path.win32.normalize(raw.stateDir);
  const companion = path.win32.join(root, 'KimiWorkPlus.exe');
  const logPath = text(raw.logPath, 32768) ? path.win32.normalize(raw.logPath) : '';
  if (logPath && (!path.win32.isAbsolute(logPath) || !withinWindowsPath(logPath, stateDir))) {
    throw fail('native_menu_supervisor_installation_unverified');
  }
  const commandLine = text(raw.commandLine, 32768);
  if (commandLine && !validCommandForDefinition(commandLine, { binary, stateDir })) {
    throw fail('native_menu_supervisor_installation_unverified');
  }
  return {
    label: KWP_SERVICE_LABEL,
    officialService: true,
    buildId: raw.buildId,
    binary,
    companion,
    root,
    stateDir,
    logPath,
    commandLine,
    loginStart: raw.loginStart === true,
    keepAlive: raw.keepAlive === true,
    definitionPath: source,
  };
}

async function discoverInstallation({
  env,
  installationRoot,
  kwpStateDir,
  runner,
}) {
  const allowedRoots = normalizedExpectedRoots({ env, installationRoot });
  const stateRoots = stateDirCandidates({ env, kwpStateDir });
  if (!allowedRoots.length || !stateRoots.length) {
    throw fail('native_menu_supervisor_installation_unverified');
  }
  let lastError;
  let foundDefinition = false;
  for (const stateRoot of stateRoots) {
    for (const source of [
      path.win32.join(stateRoot, 'service-definition.json'),
      path.win32.join(stateRoot, 'service', `${KWP_SERVICE_LABEL}.json`),
    ]) {
      try {
        const loaded = await readSecureJSON(source);
        if (loaded.missing) continue;
        foundDefinition = true;
        const definition = validDefinition(loaded.value, {
          source,
          stateRoot,
          allowedRoots,
        });
        const inspection = await runner.inspectInstallation({
          binary: definition.binary,
          companion: definition.companion,
          root: definition.root,
        });
        if (inspection?.verified !== true) {
          throw fail('native_menu_supervisor_installation_unverified');
        }
        return definition;
      } catch (error) {
        lastError = error;
      }
    }
  }
  if (foundDefinition && lastError) throw lastError;

  // Portable KWP builds can ship only the two executables. Discovery remains
  // restricted to an explicit or default installation root, and the state
  // directory must already exist so startup does not invent user configuration.
  for (const root of allowedRoots) {
    const binary = path.win32.join(root, 'gateway-daemon.exe');
    const companion = path.win32.join(root, 'KimiWorkPlus.exe');
    let inspection;
    try {
      inspection = await runner.inspectInstallation({ binary, companion, root });
    } catch {
      inspection = null;
    }
    if (inspection?.verified !== true) continue;
    for (const stateRoot of stateRoots) {
      const stateInfo = await lstatOrNull(stateRoot).catch(() => null);
      if (!stateInfo || !stateInfo.isDirectory() || stateInfo.isSymbolicLink()) continue;
      return {
        label: KWP_SERVICE_LABEL,
        officialService: false,
        buildId: '',
        binary,
        companion,
        root,
        stateDir: stateRoot,
        logPath: '',
        commandLine: '',
        loginStart: false,
        keepAlive: false,
        definitionPath: '',
      };
    }
  }
  throw fail('native_menu_supervisor_installation_unverified');
}

function validEndpoint(raw) {
  if (!isObject(raw) || !text(raw.url, 2048) || !text(raw.key, 8192)
      || !ENDPOINT_KEY.test(raw.key) || !Number.isSafeInteger(raw.pid) || raw.pid <= 0
      || !text(raw.version, 160) || !text(raw.buildId, 160) || !SAFE_BUILD_ID.test(raw.buildId)) {
    throw fail('native_menu_supervisor_endpoint_invalid');
  }
  let url;
  try { url = new URL(raw.url); }
  catch { throw fail('native_menu_supervisor_endpoint_invalid'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || url.origin !== raw.url) {
    throw fail('native_menu_supervisor_endpoint_invalid');
  }
  return {
    url: url.origin,
    key: raw.key,
    pid: raw.pid,
    version: raw.version,
    buildId: raw.buildId,
  };
}

function loopbackGatewayURL(value) {
  let parsed;
  try { parsed = new URL(value); }
  catch { return false; }
  return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'
    && Boolean(parsed.port) && parsed.pathname === '/v1'
    && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
}

function sortedTextList(value, maxLength) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const rows = value.map(entry => text(entry, maxLength));
  if (rows.some(entry => !entry)) return null;
  const sorted = rows.sort();
  return new Set(sorted).size === sorted.length ? sorted : null;
}

function routeRepairExpectation(payload) {
  const integration = isObject(payload?.integration) ? payload.integration : {};
  const nativeImport = isObject(integration.nativeImport) ? integration.nativeImport : {};
  const autoSync = isObject(integration.autoSync) ? integration.autoSync : {};
  const readback = isObject(integration.readback) ? integration.readback : {};
  const gateway = isObject(payload?.gateway) ? payload.gateway : {};
  const active = payload?.connections?.active;
  const accountDigest = text(readback.accountDigest, 256);
  const profileDigest = text(readback.profileDigest, 256);
  const credentialRef = text(readback.credentialRef, 8192);
  const aliases = sortedTextList(readback.aliases, 4096);
  const sameAccount = readback.accountVerified === true
    && Number.isSafeInteger(readback.models) && readback.models > 0
    && accountDigest && profileDigest && credentialRef
    && aliases?.length === readback.models;
  const changedPort = loopbackGatewayURL(gateway.url)
    && loopbackGatewayURL(readback.url)
    && new URL(gateway.url).port !== new URL(readback.url).port;
  const ownedConnections = Array.isArray(active) ? active.filter(row =>
    row?.id === MAGPIE_NATIVE_CONNECTION_ID && loopbackGatewayURL(row?.baseURL)) : [];
  if (!(gateway.state === 'running'
    && gateway.activeRequests === 0
    && readback.active === false
    && (nativeImport.reason === ROUTE_IDENTITY_REASON || autoSync.reason === ROUTE_IDENTITY_REASON)
    && sameAccount
    && changedPort
    && ownedConnections.length === 1)) return null;
  return { accountDigest, profileDigest, credentialRef, aliases };
}

function routeEvidenceMatches(payload, expected) {
  const integration = isObject(payload?.integration) ? payload.integration : {};
  const readback = isObject(integration.readback) ? integration.readback : {};
  const gateway = isObject(payload?.gateway) ? payload.gateway : {};
  const active = Array.isArray(payload?.connections?.active)
    ? payload.connections.active : [];
  const readbackAliases = sortedTextList(readback.aliases, 4096);
  const integrationAliases = isObject(integration.aliases)
    ? sortedTextList(Object.values(integration.aliases), 4096) : null;
  const sameURL = loopbackGatewayURL(gateway.url)
    && loopbackGatewayURL(readback.url)
    && new URL(gateway.url).href === new URL(readback.url).href;
  const ownedConnections = active.filter(row =>
    row?.id === MAGPIE_NATIVE_CONNECTION_ID && loopbackGatewayURL(row?.baseURL));
  const connectionMatches = sameURL && ownedConnections.length === 1
    && new URL(ownedConnections[0].baseURL).href === new URL(gateway.url).href;
  const modelCountMatches = Number.isSafeInteger(gateway.modelCount)
    && Number.isSafeInteger(readback.models)
    && gateway.modelCount === readback.models
    && readback.models > 0;
  const readbackReasonReady = readback.reason === undefined || readback.reason === '';
  return gateway.state === 'running'
    && integration.applied === true
    && ['ready', 'repaired'].includes(integration.state)
    && readbackReasonReady
    && readback.active === true
    && readback.accountVerified === true
    && text(readback.accountDigest, 256) === expected.accountDigest
    && text(readback.profileDigest, 256) === expected.profileDigest
    && readback.profilePresent === true
    && readback.storePresent === true
    && readback.configPresent === true
    && text(readback.credentialRef, 8192) === expected.credentialRef
    && readbackAliases?.length === expected.aliases.length
    && readbackAliases.every((alias, index) => alias === expected.aliases[index])
    && integrationAliases?.length === expected.aliases.length
    && integrationAliases.every((alias, index) => alias === expected.aliases[index])
    && connectionMatches
    && modelCountMatches
    && gateway.modelCount === expected.aliases.length;
}

function routeRepairReadbackExpectation(payload) {
  const readback = isObject(payload?.integration?.readback)
    ? payload.integration.readback : {};
  const accountDigest = text(readback.accountDigest, 256);
  const profileDigest = text(readback.profileDigest, 256);
  const credentialRef = text(readback.credentialRef, 8192);
  const aliases = sortedTextList(readback.aliases, 4096);
  if (!accountDigest || !profileDigest || !credentialRef
      || !Number.isSafeInteger(readback.models) || readback.models <= 0
      || aliases?.length !== readback.models) return null;
  return { accountDigest, profileDigest, credentialRef, aliases };
}

function routeRepairEvidenceKey(payload, expected) {
  const integration = isObject(payload?.integration) ? payload.integration : {};
  const nativeImport = isObject(integration.nativeImport) ? integration.nativeImport : {};
  const autoSync = isObject(integration.autoSync) ? integration.autoSync : {};
  const readback = isObject(integration.readback) ? integration.readback : {};
  const gateway = isObject(payload?.gateway) ? payload.gateway : {};
  const ownedConnection = Array.isArray(payload?.connections?.active)
    ? payload.connections.active.find(row =>
      row?.id === MAGPIE_NATIVE_CONNECTION_ID && loopbackGatewayURL(row?.baseURL))
    : null;
  const canonical = {
    schemaVersion: 1,
    reason: ROUTE_IDENTITY_REASON,
    accountDigest: expected.accountDigest,
    profileDigest: expected.profileDigest,
    credentialRef: expected.credentialRef,
    aliases: expected.aliases,
    gatewayUrl: new URL(gateway.url).href,
    readbackUrl: new URL(readback.url).href,
    connectionUrl: new URL(ownedConnection.baseURL).href,
    nativeImportReason: text(nativeImport.reason, 64),
    autoSyncReason: text(autoSync.reason, 64),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function remainingRequestTimeout(deadline, nowValue, requestTimeoutMs, code) {
  const remaining = deadline - nowValue();
  if (remaining <= 0) throw fail(code);
  return Math.max(1, Math.min(requestTimeoutMs, remaining));
}

async function runBeforeDeadline(task, deadline, nowValue, code) {
  const remaining = deadline - nowValue();
  if (remaining <= 0) throw fail(code);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail(code)), remaining);
  });
  try {
    return await Promise.race([Promise.resolve().then(task), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function dispatchNativeAction({ fetchImpl, requestTimeoutMs, endpoint, action }) {
  const payload = await responseJSON(fetchImpl, requestTimeoutMs, endpoint, '/api/actions', {
    method: 'POST',
    body: { action },
  });
  const operation = payload?.operation;
  if (!isObject(operation) || operation.action !== action || operation.state !== 'running'
      || !text(operation.id, 160)) {
    throw fail('native_menu_supervisor_action_rejected');
  }
  return operation.id;
}

async function waitNativeAction({
  fetchImpl,
  requestTimeoutMs,
  endpoint,
  operationId,
  deadline,
  pollIntervalMs,
  sleep,
  now,
}) {
  do {
    const remaining = deadline - now();
    if (remaining <= 0) throw fail('native_menu_supervisor_action_timeout');
    const payload = await responseJSON(
      fetchImpl,
      Math.max(1, Math.min(requestTimeoutMs, remaining)),
      endpoint,
      '/api/state',
    );
    const operation = payload?.operation;
    if (isObject(operation) && operation.id === operationId && operation.state !== 'running') {
      return operation;
    }
    if (now() >= deadline) break;
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
  } while (now() < deadline);
  throw fail('native_menu_supervisor_action_timeout');
}

async function readEndpoint(stateDir) {
  const loaded = await readSecureJSON(path.win32.join(stateDir, 'desktop-endpoint.json'), 16 * 1024);
  if (loaded.missing) return null;
  return validEndpoint(loaded.value);
}

async function readBoundedResponseText(response, limit) {
  const declaredLength = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    await Promise.resolve(response.body?.cancel?.()).catch(() => {});
    throw fail('native_menu_supervisor_response_invalid');
  }
  const body = response?.body;
  if (!body || typeof body.getReader !== 'function') {
    const raw = typeof response?.text === 'function' ? await response.text() : '';
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > limit) {
      throw fail('native_menu_supervisor_response_invalid');
    }
    return raw;
  }

  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw fail('native_menu_supervisor_response_invalid');
      }
      size += value.byteLength;
      if (size > limit) {
        throw fail('native_menu_supervisor_response_invalid');
      }
      chunks.push(value);
    }
  } catch (error) {
    await Promise.resolve(reader.cancel?.()).catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock?.(); } catch { /* The reader may already be closed. */ }
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

async function responseJSON(fetchImpl, requestTimeoutMs, endpoint, pathname, {
  method = 'GET',
  body,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  let rejectTimeout;
  const timeout = new Promise((_, reject) => {
    rejectTimeout = () => reject(fail('native_menu_supervisor_request_timeout'));
    controller.signal.addEventListener('abort', rejectTimeout, { once: true });
  });
  const headers = {
    Authorization: `Bearer ${endpoint.key}`,
    Accept: 'application/json',
  };
  const options = {
    method,
    headers,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'manual',
    signal: controller.signal,
  };
  if (body !== undefined) {
    headers.Origin = endpoint.url;
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response, raw;
  try {
    ({ response, raw } = await Promise.race([
      (async () => {
        const current = await fetchImpl(`${endpoint.url}${pathname}`, options);
        if (current && current.status >= 300 && current.status < 400) {
          await Promise.resolve(current.body?.cancel?.()).catch(() => {});
          return { response: current, raw: undefined };
        }
        const body = current
          ? await readBoundedResponseText(current, MAX_RESPONSE_BYTES)
          : undefined;
        return { response: current, raw: body };
      })(),
      timeout,
    ]));
  } catch (error) {
    if (typeof error?.code === 'string'
        && error.code.startsWith('native_menu_supervisor_')) throw error;
    throw fail(controller.signal.aborted
      ? 'native_menu_supervisor_request_timeout'
      : 'native_menu_supervisor_daemon_unavailable');
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', rejectTimeout);
  }
  if (!response || typeof response.status !== 'number') {
    throw fail('native_menu_supervisor_daemon_unavailable');
  }
  if (response.status >= 300 && response.status < 400) {
    throw fail('native_menu_supervisor_redirect_refused');
  }
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BYTES) {
    throw fail('native_menu_supervisor_response_invalid');
  }
  let payload = {};
  if (raw.trim()) {
    try { payload = JSON.parse(raw); }
    catch { throw fail('native_menu_supervisor_response_invalid'); }
  }
  if (response.status >= 200 && response.status < 300) return payload;
  if (response.status === 401 || payload?.error?.code === 'unauthorized') {
    throw fail('native_menu_supervisor_auth_failed');
  }
  if (response.status === 403 || payload?.error?.code === 'origin_refused') {
    throw fail('native_menu_supervisor_origin_refused');
  }
  throw fail('native_menu_supervisor_daemon_rejected');
}

function validateHealth(payload, endpoint, definition) {
  const expectedBuildId = definition.buildId || endpoint.buildId;
  if (!isObject(payload) || !HEALTH_STATES.has(payload.state)
      || payload.pid !== endpoint.pid || payload.buildId !== expectedBuildId
      || (definition.bundled && endpoint.buildId !== expectedBuildId)
      || payload.isolated !== true || (payload.version && payload.version !== endpoint.version)) {
    throw fail('native_menu_supervisor_service_conflict');
  }
}

function validateService(payload, endpoint, definition) {
  const service = payload?.service;
  if (!isObject(service) || service.label !== KWP_SERVICE_LABEL
      || service.running !== true || service.pid !== endpoint.pid
      || service.registeredBuildId !== definition.buildId
      || service.currentBuildId !== definition.buildId
      || !text(service.definitionPath, 32768)
      || !path.win32.isAbsolute(service.definitionPath)
      || !withinWindowsPath(service.definitionPath, definition.stateDir)
      || typeof service.registered !== 'boolean' || typeof service.enabled !== 'boolean') {
    throw fail('native_menu_supervisor_service_conflict');
  }
  return service;
}

async function inspectLive({
  fetchImpl,
  requestTimeoutMs,
  endpoint,
  definition,
}) {
  const health = await responseJSON(fetchImpl, requestTimeoutMs, endpoint, '/api/health');
  validateHealth(health, endpoint, definition);
  if (definition.officialService !== true) return { health, service: null };
  const service = await responseJSON(fetchImpl, requestTimeoutMs, endpoint, '/api/service');
  return { health, service: validateService(service, endpoint, definition) };
}

async function officialServiceAction({
  fetchImpl,
  requestTimeoutMs,
  operationTimeoutMs,
  pollIntervalMs,
  endpoint,
  action,
  sleep,
  now,
}) {
  let result = await responseJSON(fetchImpl, requestTimeoutMs, endpoint, '/api/service', {
    method: 'POST',
    body: { action },
  });
  let operation = result?.operation;
  if (!isObject(operation) || !operation.id) return result;
  const deadline = now() + operationTimeoutMs;
  while (operation.phase !== 'succeeded' && operation.phase !== 'failed' && now() < deadline) {
    await sleep(pollIntervalMs);
    result = await responseJSON(fetchImpl, requestTimeoutMs, endpoint, '/api/service', {
      method: 'POST',
      body: { action: 'read-service-operation', operationId: operation.id },
    });
    operation = result?.operation;
    if (!isObject(operation)) throw fail('native_menu_supervisor_startup_failed');
  }
  if (operation.phase !== 'succeeded') throw fail('native_menu_supervisor_startup_failed');
  return result;
}

async function ensureOfficialStartup({
  definition,
  endpoint,
  service,
  runner,
  fetchImpl,
  requestTimeoutMs,
  operationTimeoutMs,
  pollIntervalMs,
  sleep,
  now,
}) {
  // KWP 1.1.17 exposes these official service mutations as POST bodies and
  // records their progress through read-service-operation. The daemon owns the
  // HKCU Run value, so this module never writes that registry value directly.
  let runValue = await runner.queryStartup(KWP_SERVICE_LABEL);
  if (runValue && !validCommandForDefinition(runValue, definition)) {
    throw fail('native_menu_supervisor_startup_conflict');
  }
  const actions = [];
  if (!service.registered || !runValue) actions.push('register-service');
  if (!service.enabled || !runValue) actions.push('enable-login-service');
  for (const action of actions) {
    await officialServiceAction({
      fetchImpl,
      requestTimeoutMs,
      operationTimeoutMs,
      pollIntervalMs,
      endpoint,
      action,
      sleep,
      now,
    });
  }
  const servicePayload = await responseJSON(fetchImpl, requestTimeoutMs, endpoint, '/api/service');
  service = validateService(servicePayload, endpoint, definition);
  runValue = await runner.queryStartup(KWP_SERVICE_LABEL);
  if (!service.registered || !service.enabled || !runValue
      || !validCommandForDefinition(runValue, definition)) {
    throw fail('native_menu_supervisor_startup_failed');
  }
  return { service, runValue };
}

async function ensurePortableStartup({
  definition,
  runner,
  stateFile,
  persistManagedStartup,
}) {
  const expectedCommand = [
    quoteWindowsArgument(definition.binary),
    '--start-background',
    '--state-dir',
    quoteWindowsArgument(definition.stateDir),
    '--port',
    '0',
  ].join(' ');
  const loaded = await readSecureJSON(stateFile).catch(() => null);
  const recorded = loaded?.value?.managedStartup;
  if (recorded !== null && recorded !== undefined && !managedStartupIsValid(recorded)) {
    throw fail('native_menu_supervisor_startup_state_invalid');
  }
  if (managedStartupIsValid(recorded)
      && (recorded.command !== expectedCommand || recorded.valueName !== MAGPIE_MANAGED_STARTUP_VALUE)) {
    throw fail('native_menu_supervisor_startup_conflict');
  }

  let current = await runner.queryStartup(MAGPIE_MANAGED_STARTUP_VALUE);
  if (current !== null && current !== expectedCommand) {
    throw fail('native_menu_supervisor_startup_conflict');
  }
  if (current !== null && !managedStartupIsValid(recorded)) {
    // An exact same-name value without an ownership proof may belong to
    // another process. It is not safe to adopt or replace it.
    throw fail('native_menu_supervisor_startup_conflict');
  }

  if (typeof runner.listStartup !== 'function') {
    throw fail('native_menu_supervisor_startup_unavailable');
  }
  const entries = await runner.listStartup();
  if (!Array.isArray(entries)) throw fail('native_menu_supervisor_startup_unavailable');
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.name !== 'string' || typeof entry.command !== 'string') {
      throw fail('native_menu_supervisor_startup_unavailable');
    }
    if (entry.name.toLowerCase() === MAGPIE_MANAGED_STARTUP_VALUE.toLowerCase()) continue;
    if (commandReferencesDefinition(entry.command, definition)) {
      throw fail('native_menu_supervisor_startup_conflict');
    }
  }

  let added = false;
  if (current === null) {
    if (typeof runner.setStartup !== 'function') {
      throw fail('native_menu_supervisor_startup_unavailable');
    }
    try {
      await runner.setStartup(MAGPIE_MANAGED_STARTUP_VALUE, expectedCommand);
      added = true;
    } catch (error) {
      if (error?.code === 'native_menu_supervisor_startup_conflict') throw error;
      throw fail('native_menu_supervisor_startup_unavailable');
    }
    current = await runner.queryStartup(MAGPIE_MANAGED_STARTUP_VALUE);
    if (current !== expectedCommand) {
      if (added && current !== null) {
        await runner.deleteStartup(MAGPIE_MANAGED_STARTUP_VALUE).catch(() => {});
      }
      throw fail('native_menu_supervisor_startup_failed');
    }
  }

  const managedStartup = {
    owned: true,
    valueName: MAGPIE_MANAGED_STARTUP_VALUE,
    command: expectedCommand,
    commandSha256: createHash('sha256').update(expectedCommand).digest('hex'),
  };
  try {
    await persistManagedStartup(managedStartup);
  } catch {
    if (added) {
      const confirmed = await runner.queryStartup(MAGPIE_MANAGED_STARTUP_VALUE).catch(() => null);
      if (confirmed === expectedCommand) {
        await runner.deleteStartup(MAGPIE_MANAGED_STARTUP_VALUE).catch(() => {});
      }
    }
    throw fail('native_menu_supervisor_startup_failed');
  }
  return { runValue: current, managedStartup };
}

function defaultRunner({ launchTimeoutMs }) {
  return {
    async inspectInstallation({ binary, companion }) {
      const [daemon, app] = await Promise.all([lstatOrNull(binary), lstatOrNull(companion)]);
      const valid = daemon && app && daemon.isFile() && app.isFile()
        && !daemon.isSymbolicLink() && !app.isSymbolicLink()
        && daemon.size >= 1024 * 1024 && app.size >= 1024 * 1024;
      return valid ? { verified: true } : { verified: false };
    },
    async processPath(pid) {
      const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; if ($p) { if (!$p.ExecutablePath) { exit 2 }; [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write($p.ExecutablePath) }`;
      try {
        const { stdout } = await execFileAsync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
        ], { windowsHide: true, timeout: DEFAULT_REQUEST_TIMEOUT_MS, maxBuffer: 64 * 1024 });
        return text(stdout.trim(), 32768) || null;
      } catch { throw fail('native_menu_supervisor_process_unavailable'); }
    },
    spawnOwnedDaemon({ binary, stateDir, root, env, connectionFile }) {
      const releaseModule = fileURLToPath(new URL('./native-menu-companion.mjs', import.meta.url));
      const launch = Buffer.from(JSON.stringify({
        binary, stateDir, owner: process.pid, bun: process.execPath, releaseModule, connectionFile,
      })).toString('base64');
      const setup = `$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${launch}')) | ConvertFrom-Json`;
      const command = Buffer.from(`${setup}\n${OWNED_DAEMON_SCRIPT}`, 'utf16le').toString('base64');
      return new Promise((resolve, reject) => {
        const owner = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
          cwd: root, env, windowsHide: true, stdio: 'ignore',
        });
        owner.once('error', () => reject(fail('native_menu_supervisor_spawn_failed')));
        owner.once('spawn', () => {
          owner.unref();
          resolve({ pid: owner.pid || 0 });
        });
      });
    },
    spawnBackground({ binary, args, cwd, env }) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let child;
        try {
          child = spawn(binary, args, {
            cwd,
            env,
            detached: true,
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch { reject(fail('native_menu_supervisor_spawn_failed')); return; }
        child.unref();
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill(); } catch { /* Best effort for the launch helper only. */ }
          reject(fail('native_menu_supervisor_launch_timeout'));
        }, launchTimeoutMs);
        child.once('error', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(fail('native_menu_supervisor_spawn_failed'));
        });
        child.once('exit', (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code === 0) resolve({ pid: child.pid || 0, code, signal });
          else reject(fail('native_menu_supervisor_spawn_failed'));
        });
      });
    },
    async queryStartup(valueName) {
      try {
        const { stdout } = await execFileAsync('reg.exe', [
          'QUERY', RUN_KEY, '/v', valueName,
        ], { windowsHide: true, timeout: DEFAULT_REQUEST_TIMEOUT_MS, maxBuffer: 64 * 1024 });
        const match = /^\s{4}\S+\s+REG_\w+\s+(.+)$/m.exec(stdout);
        return match ? match[1].trim() : null;
      } catch (error) {
        if (error?.code === 1) return null;
        throw fail('native_menu_supervisor_startup_unavailable');
      }
    },
    async listStartup() {
      try {
        const { stdout } = await execFileAsync('reg.exe', ['QUERY', RUN_KEY], {
          windowsHide: true,
          timeout: DEFAULT_REQUEST_TIMEOUT_MS,
          maxBuffer: MAX_RESPONSE_BYTES,
        });
        return parseStartupRows(stdout);
      } catch (error) {
        if (error?.code === 1) return [];
        throw fail('native_menu_supervisor_startup_unavailable');
      }
    },
    async setStartup(valueName, command) {
      try {
        await execFileAsync('reg.exe', [
          'ADD', RUN_KEY, '/v', valueName, '/t', 'REG_SZ', '/d', command,
        ], {
          windowsHide: true,
          timeout: DEFAULT_REQUEST_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
        });
      } catch {
        throw fail('native_menu_supervisor_startup_unavailable');
      }
    },
    async deleteStartup(valueName) {
      try {
        await execFileAsync('reg.exe', ['DELETE', RUN_KEY, '/v', valueName, '/f'], {
          windowsHide: true,
          timeout: DEFAULT_REQUEST_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
        });
      } catch (error) {
        if (error?.code !== 1) throw fail('native_menu_supervisor_startup_unavailable');
      }
    },
  };
}

export function createNativeMenuSupervisor({
  stateDir,
  platform = process.platform,
  env = process.env,
  fetch: fetchImpl = globalThis.fetch,
  runner: runnerOverrides = {},
  installationRoot,
  kwpStateDir,
  bundledDaemon,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  operationTimeoutMs = DEFAULT_OPERATION_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  launchTimeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  lockPollIntervalMs = DEFAULT_LOCK_POLL_INTERVAL_MS,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  now = Date.now,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  unlinkLeaseFile = file => fs.unlink(file),
} = {}) {
  if (!text(stateDir, 32768) || !path.isAbsolute(stateDir)) {
    throw fail('native_menu_supervisor_state_dir_required');
  }
  if (typeof fetchImpl !== 'function') throw fail('native_menu_supervisor_fetch_required');
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs <= 0
      || !Number.isSafeInteger(lockPollIntervalMs) || lockPollIntervalMs <= 0
      || !Number.isSafeInteger(lockStaleMs) || lockStaleMs <= 0) {
    throw fail('native_menu_supervisor_lock_config_invalid');
  }
  if (typeof unlinkLeaseFile !== 'function') {
    throw fail('native_menu_supervisor_lock_config_invalid');
  }
  const resolvedStateDir = path.resolve(stateDir);
  const stateFile = path.join(resolvedStateDir, NATIVE_MENU_SUPERVISOR_STATE_FILE);
  const lockFile = path.join(resolvedStateDir, NATIVE_MENU_SUPERVISOR_LOCK_FILE);
  const supervisorLeaseDurationMs = Math.max(
    lockStaleMs,
    startTimeoutMs * 4,
    operationTimeoutMs * 5,
    launchTimeoutMs * 4,
  );
  const defaultRunnerValue = defaultRunner({ launchTimeoutMs });
  const runner = { ...defaultRunnerValue, ...runnerOverrides };
  let lastStatus = status('native_menu_supervisor_not_checked', 'none');
  let inFlight;
  let released = false;
  let bundledDefinition;
  let recoveryPID;
  let localLeaseQueue = Promise.resolve();
  let activeLocalLease = null;
  const ownerToken = randomBytes(32).toString('hex');

  const publicStatus = () => copy(lastStatus);

  async function persistSupervisorState(value = lastStatus, bundledOwnership = undefined) {
    const existing = await readSecureJSON(stateFile).catch(() => ({ value: null }));
    const managedStartup = isObject(existing.value?.managedStartup)
      ? safeStatusExtra(existing.value.managedStartup) : null;
    const existingOwnership = bundledOwnershipIsValid(existing.value?.bundledOwnership)
      ? safeStatusExtra(existing.value.bundledOwnership) : null;
    await atomicJSON(stateFile, {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: now(),
      managedStartup,
      bundledOwnership: bundledOwnership === undefined ? existingOwnership : bundledOwnership,
      lastStatus: copy(value),
    });
  }

  async function persistManagedStartup(managedStartup) {
    const existing = await readSecureJSON(stateFile).catch(() => ({ value: null }));
    const bundledOwnership = bundledOwnershipIsValid(existing.value?.bundledOwnership)
      ? safeStatusExtra(existing.value.bundledOwnership) : null;
    await atomicJSON(stateFile, {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: now(),
      managedStartup: safeStatusExtra(managedStartup),
      bundledOwnership,
      lastStatus: copy(lastStatus),
    });
  }

  async function finish(value, { persist = true } = {}) {
    lastStatus = value;
    if (persist) await persistSupervisorState(value).catch(() => {});
    return publicStatus();
  }

  async function readBundledOwnership() {
    let existing;
    try {
      existing = await readSecureJSON(stateFile);
    } catch {
      return { state: 'unreadable' };
    }
    if (existing.missing) return { state: 'missing' };
    if (!isObject(existing.value)) return { state: 'unreadable' };
    const ownership = existing.value.bundledOwnership;
    if (ownership === undefined || ownership === null) return { state: 'missing' };
    if (!bundledOwnershipIsValid(ownership)) return { state: 'unreadable' };
    return { state: 'present', ownership: safeStatusExtra(ownership) };
  }

  async function processStatus(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return { state: 'dead' };
    try {
      const executable = await runner.processPath(pid);
      return executable ? { state: 'alive', executable } : { state: 'dead' };
    } catch {
      return { state: 'check_failed' };
    }
  }

  async function settledProcessStatus(pid) {
    const deadline = now() + startTimeoutMs;
    let result;
    do {
      result = await processStatus(pid);
      if (result.state !== 'check_failed' || now() >= deadline) return result;
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
    } while (now() < deadline);
    return result;
  }

  async function inspectSupervisorLease() {
    const info = await lstatOrNull(lockFile);
    if (!info) return { state: 'missing' };
    if (!info.isFile() || info.isSymbolicLink()) {
      return {
        state: 'invalid',
        key: `invalid-${Math.trunc(info.mtimeMs)}`,
        changedAt: info.mtimeMs,
      };
    }
    let value;
    try {
      const raw = await fs.readFile(lockFile, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_JSON_BYTES) throw new Error('too_large');
      value = JSON.parse(raw);
    } catch {
      return {
        state: 'invalid',
        key: `invalid-${Math.trunc(info.mtimeMs)}`,
        changedAt: info.mtimeMs,
      };
    }
    if (!supervisorLeaseIsValid(value)) {
      return {
        state: 'invalid',
        key: `invalid-${Math.trunc(info.mtimeMs)}`,
        changedAt: info.mtimeMs,
      };
    }
    return {
      state: 'valid',
      value: {
        schemaVersion: LOCK_SCHEMA_VERSION,
        ownerToken: value.ownerToken,
        hostPid: value.hostPid,
        createdAt: value.createdAt,
        expiresAt: value.expiresAt,
      },
      changedAt: info.mtimeMs,
    };
  }

  async function publishSupervisorLease(lease) {
    const temporary = `${lockFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(lease)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      await fs.link(temporary, lockFile);
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }

  async function leaseDisposition(inspected) {
    if (inspected.state === 'missing') return 'retry';
    if (inspected.state === 'invalid') {
      return now() - inspected.changedAt >= lockStaleMs ? 'stale' : 'wait';
    }
    if (inspected.value.ownerToken === ownerToken
        && inspected.value.hostPid === process.pid
        && !activeLocalLease) {
      return 'stale';
    }
    if (inspected.value.expiresAt <= now()) return 'stale';
    const host = await processStatus(inspected.value.hostPid);
    if (host.state === 'check_failed') return 'check_failed';
    if (host.state === 'dead') return 'stale';
    return 'active';
  }

  async function claimLeaseReclaim(inspected) {
    const key = inspected.state === 'valid' ? inspected.value.ownerToken : inspected.key;
    const guardFile = `${lockFile}.reclaim-${key}`;
    let handle;
    try {
      handle = await fs.open(guardFile, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      return { guardFile, claimed: true };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const guard = await lstatOrNull(guardFile).catch(() => null);
      if (guard && now() - guard.mtimeMs >= lockStaleMs) {
        await fs.unlink(guardFile).catch(() => {});
      }
      return { guardFile, claimed: false };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function reclaimStaleSupervisorLease(inspected) {
    const claim = await claimLeaseReclaim(inspected);
    if (!claim.claimed) return false;
    try {
      const current = await inspectSupervisorLease();
      const sameLease = current.state === inspected.state
        && (current.state === 'valid'
          ? current.value.ownerToken === inspected.value.ownerToken
          : current.state === 'invalid' && current.key === inspected.key);
      if (!sameLease || await leaseDisposition(current) !== 'stale') return false;
      await fs.unlink(lockFile).catch(error => {
        if (error?.code !== 'ENOENT') throw error;
      });
      return true;
    } finally {
      await fs.unlink(claim.guardFile).catch(() => {});
    }
  }

  async function acquireSupervisorLease() {
    const deadline = now() + lockTimeoutMs;
    for (;;) {
      const createdAt = now();
      const lease = {
        schemaVersion: LOCK_SCHEMA_VERSION,
        ownerToken,
        hostPid: process.pid,
        createdAt,
        expiresAt: createdAt + supervisorLeaseDurationMs,
      };
      try {
        await publishSupervisorLease(lease);
        return lease;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw fail('native_menu_supervisor_lock_unavailable');
        }
      }
      const inspected = await inspectSupervisorLease();
      const disposition = await leaseDisposition(inspected);
      if (disposition === 'retry') continue;
      if (disposition === 'stale') {
        if (await reclaimStaleSupervisorLease(inspected)) continue;
      }
      if (now() >= deadline) throw fail('native_menu_supervisor_lock_timeout');
      await sleep(Math.min(lockPollIntervalMs, Math.max(1, deadline - now())));
    }
  }

  async function releaseSupervisorLease(lease) {
    let inspected;
    try {
      inspected = await inspectSupervisorLease();
    } catch {
      throw fail('native_menu_supervisor_lock_release_failed');
    }
    if (inspected.state === 'missing') return;
    if (inspected.state !== 'valid'
        || inspected.value.ownerToken !== lease.ownerToken
        || inspected.value.hostPid !== lease.hostPid) {
      throw fail('native_menu_supervisor_lock_release_failed');
    }
    try {
      await unlinkLeaseFile(lockFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw fail('native_menu_supervisor_lock_release_failed');
      }
    }
  }

  function withSupervisorLease(task) {
    const result = localLeaseQueue.catch(() => {}).then(async () => {
      const lease = await acquireSupervisorLease();
      activeLocalLease = lease;
      try {
        return await task();
      } finally {
        activeLocalLease = null;
        await releaseSupervisorLease(lease);
      }
    });
    localLeaseQueue = result.catch(() => {});
    return result;
  }

  function ownershipBelongsToThisSupervisor(ownership) {
    return bundledOwnershipIsValid(ownership)
      && ownership.ownerToken === ownerToken
      && ownership.hostPid === process.pid;
  }

  function bundledOwnershipMatchesCandidate(ownership, candidate, definition) {
    return bundledOwnershipIsValid(ownership)
      && (candidate?.kind === 'ready' || candidate?.kind === 'unready')
      && ownership.daemonPid === candidate.endpoint.pid
      && ownership.buildId === definition.buildId;
  }

  async function bundledOwnershipOwnerState(ownership, candidate, definition) {
    if (!bundledOwnershipMatchesCandidate(ownership, candidate, definition)) {
      return 'unverified';
    }
    const [host, watcher] = await Promise.all([
      settledProcessStatus(ownership.hostPid),
      settledProcessStatus(ownership.watcherPid),
    ]);
    if (host.state === 'alive' || watcher.state === 'alive') return 'active';
    if (host.state === 'check_failed' || watcher.state === 'check_failed') return 'check_failed';
    return host.state === 'dead' && watcher.state === 'dead' ? 'inactive' : 'active';
  }

  function sameBundledOwnership(left, right) {
    return bundledOwnershipIsValid(left) && bundledOwnershipIsValid(right)
      && left.ownerToken === right.ownerToken
      && left.hostPid === right.hostPid
      && left.watcherPid === right.watcherPid
      && left.daemonPid === right.daemonPid
      && left.buildId === right.buildId;
  }

  async function bundledCandidateOwnershipState(candidate, definition, ownershipRead) {
    if (candidate?.kind !== 'ready') return 'not_owned';
    if (ownershipRead.state !== 'present') return 'unverified';
    const ownership = ownershipRead.ownership;
    if (!ownershipBelongsToThisSupervisor(ownership)
        || ownership.daemonPid !== candidate.endpoint.pid
        || ownership.buildId !== definition.buildId) {
      return 'not_owned';
    }
    const watcher = await settledProcessStatus(ownership.watcherPid);
    if (watcher.state === 'check_failed') return 'check_failed';
    return watcher.state === 'alive' ? 'owned' : 'not_owned';
  }

  async function inspectCandidate(definition) {
    let endpoint;
    try { endpoint = await readEndpoint(definition.stateDir); }
    catch (error) { return { kind: 'terminal', error }; }
    if (!endpoint) return { kind: 'missing' };
    const process = await settledProcessStatus(endpoint.pid);
    if (process.state === 'check_failed') {
      return {
        kind: 'check_failed',
        endpoint,
        error: fail('native_menu_supervisor_process_check_failed'),
      };
    }
    if (process.state === 'dead') return { kind: 'stale', endpoint };
    if (!sameWindowsPath(process.executable, definition.binary)) {
      return { kind: 'terminal', endpoint, error: fail('native_menu_supervisor_process_mismatch') };
    }
    try {
      const live = await inspectLive({
        fetchImpl,
        requestTimeoutMs,
        endpoint,
        definition,
      });
      return { kind: 'ready', endpoint, ...live };
    } catch (error) {
      return { kind: 'unready', endpoint, error };
    }
  }

  async function waitForReady(definition) {
    const deadline = now() + startTimeoutMs;
    let candidate;
    do {
      candidate = await inspectCandidate(definition);
      if (candidate.kind === 'ready' || candidate.kind === 'terminal') return candidate;
      if (now() >= deadline) return candidate;
      await sleep(pollIntervalMs);
    } while (now() < deadline);
    return candidate;
  }

  async function waitForExit(endpoint, definition) {
    const deadline = now() + startTimeoutMs;
    do {
      const process = await processStatus(endpoint.pid);
      if (process.state === 'dead') return;
      if (process.state === 'alive'
          && !sameWindowsPath(process.executable, definition.binary)) return;
      if (now() >= deadline) break;
      await sleep(pollIntervalMs);
    } while (now() < deadline);
    throw fail('native_menu_bundled_stop_pending');
  }

  async function stopReadyBundledDaemon(candidate, definition) {
    if (candidate?.kind !== 'ready') throw fail('native_menu_bundled_stop_pending');
    const result = await responseJSON(
      fetchImpl,
      requestTimeoutMs,
      candidate.endpoint,
      '/api/daemon/stop',
      { method: 'POST', body: {} },
    );
    if (result?.operation?.state !== 'stopping') throw fail('native_menu_bundled_stop_pending');
    await waitForExit(candidate.endpoint, definition)
      .catch(() => { throw fail('native_menu_bundled_stop_pending'); });
  }

  async function runEnsure() {
    if (released) return status('native_menu_supervisor_released', 'none');
    if (platform !== 'win32') {
      return finish(status('native_menu_supervisor_unsupported', 'none', 'windows_required'), { persist: false });
    }
    const stateInfo = await lstatOrNull(resolvedStateDir);
    if (stateInfo && (!stateInfo.isDirectory() || stateInfo.isSymbolicLink())) {
      return finish(status('native_menu_supervisor_state_dir_invalid', 'repair_state', 'state_dir_invalid'), { persist: false });
    }
    await fs.mkdir(resolvedStateDir, { recursive: true, mode: 0o700 });
    return withSupervisorLease(runEnsureExclusive);
  }

  async function runEnsureExclusive() {
    if (released) return status('native_menu_supervisor_released', 'none');
    let definition;
    try {
      definition = bundledDaemon ? (bundledDefinition ??= await bundledDaemon.prepare()) : await discoverInstallation({
        env,
        installationRoot,
        kwpStateDir,
        runner,
      });
    } catch (error) {
      return finish(status(
        'native_menu_supervisor_installation_unverified',
        'repair_installation',
        error?.code || 'installation_unverified',
      ));
    }

    let candidate = await inspectCandidate(definition);
    let reused = false;
    let spawned = false;
    let spawnedWatcherPid = 0;
    if (candidate.kind === 'check_failed') {
      return finish(status(
        'native_menu_supervisor_start_timeout',
        'retry',
        'native_menu_supervisor_process_check_failed',
        { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
      ));
    }
    if (candidate.kind === 'terminal') {
      return finish(status(
        candidate.error?.code === 'native_menu_supervisor_process_mismatch'
          ? 'native_menu_supervisor_process_mismatch' : 'native_menu_supervisor_endpoint_untrusted',
        'resolve_conflict',
        candidate.error?.code || 'endpoint_untrusted',
        { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
      ));
    }
    if (candidate.kind === 'unready' && [
      'native_menu_supervisor_auth_failed',
      'native_menu_supervisor_origin_refused',
      'native_menu_supervisor_endpoint_invalid',
      'native_menu_supervisor_service_conflict',
    ].includes(candidate.error?.code)) {
      return finish(status(
        candidate.error.code === 'native_menu_supervisor_auth_failed'
          ? 'native_menu_supervisor_auth_failed' : 'native_menu_supervisor_service_conflict',
        'resolve_conflict',
        candidate.error.code,
        { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
      ));
    }

    if (definition.bundled && candidate.kind === 'unready') {
      const ownershipRead = await readBundledOwnership();
      if (ownershipRead.state !== 'present'
          || !bundledOwnershipMatchesCandidate(
            ownershipRead.ownership,
            candidate,
            definition,
          )) {
        return finish(status(
          'native_menu_supervisor_ownership_unverified',
          'resolve_conflict',
          'native_menu_supervisor_ownership_unverified',
          { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
        ), { persist: false });
      }
      const ownerState = ownershipBelongsToThisSupervisor(ownershipRead.ownership)
        ? 'owned'
        : await bundledOwnershipOwnerState(
          ownershipRead.ownership,
          candidate,
          definition,
        );
      if (ownerState === 'check_failed') {
        return finish(status(
          'native_menu_supervisor_start_timeout',
          'retry',
          'native_menu_supervisor_process_check_failed',
          { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
        ));
      }
      if (ownerState === 'unverified') {
        return finish(status(
          'native_menu_supervisor_ownership_unverified',
          'resolve_conflict',
          'native_menu_supervisor_ownership_unverified',
          { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
        ), { persist: false });
      }
      if (ownerState === 'active') {
        return finish(status(
          'native_menu_supervisor_owner_active',
          'wait',
          'native_menu_supervisor_owner_active',
          { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
        ), { persist: false });
      }
    }

    if (definition.bundled && candidate.kind === 'ready') {
      const ownershipRead = await readBundledOwnership();
      const ownedState = await bundledCandidateOwnershipState(candidate, definition, ownershipRead);
      if (ownedState === 'check_failed') {
        return finish(status(
          'native_menu_supervisor_start_timeout',
          'retry',
          'native_menu_supervisor_process_check_failed',
          { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
        ));
      }
      if (ownedState === 'unverified') {
        return finish(status(
          'native_menu_supervisor_ownership_unverified',
          'resolve_conflict',
          'native_menu_supervisor_ownership_unverified',
          { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
        ), { persist: false });
      }
      if (ownedState !== 'owned') {
        const ownerState = await bundledOwnershipOwnerState(
          ownershipRead.ownership,
          candidate,
          definition,
        );
        if (ownerState === 'check_failed') {
          return finish(status(
            'native_menu_supervisor_start_timeout',
            'retry',
            'native_menu_supervisor_process_check_failed',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ));
        }
        if (ownerState === 'unverified') {
          return finish(status(
            'native_menu_supervisor_ownership_unverified',
            'resolve_conflict',
            'native_menu_supervisor_ownership_unverified',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ), { persist: false });
        }
        if (ownerState === 'active') {
          return finish(status(
            'native_menu_supervisor_owner_active',
            'wait',
            'native_menu_supervisor_owner_active',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ), { persist: false });
        }
        const ownershipBeforeStop = await readBundledOwnership();
        if (ownershipBeforeStop.state !== 'present'
            || !sameBundledOwnership(ownershipBeforeStop.ownership, ownershipRead.ownership)) {
          return finish(status(
            'native_menu_supervisor_ownership_unverified',
            'resolve_conflict',
            'native_menu_supervisor_ownership_unverified',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ), { persist: false });
        }
        try {
          await stopReadyBundledDaemon(candidate, definition);
          await persistSupervisorState(lastStatus, null);
          candidate = { kind: 'missing' };
        } catch (error) {
          return finish(status(
            'native_menu_supervisor_start_failed',
            'retry',
            error?.code || 'native_menu_bundled_stop_pending',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ));
        }
      } else {
        reused = true;
      }
    } else if (candidate.kind === 'ready') {
      reused = true;
    }

    if (candidate.kind !== 'ready' && candidate.kind !== 'unready') {
      const args = ['--start-background', '--state-dir', definition.stateDir];
      args.push('--port', '0');
      if (definition.logPath) args.push('--log-path', definition.logPath);
      try {
        if (definition.bundled) {
          await bundledDaemon.prepare();
          // Omit --port so the bundled daemon can reuse the previous address.
          const spawnedOwner = await runner.spawnOwnedDaemon({
            ...definition, env, connectionFile: path.join(resolvedStateDir, 'connection.json'),
          });
          spawnedWatcherPid = Number.isSafeInteger(spawnedOwner?.pid)
            ? spawnedOwner.pid : Number.isSafeInteger(spawnedOwner) ? spawnedOwner : 0;
          if (spawnedWatcherPid <= 0) throw fail('native_menu_supervisor_watcher_unavailable');
        } else {
          await runner.spawnBackground({
            binary: definition.binary, args, cwd: definition.root, env,
            detached: true, windowsHide: true, timeoutMs: launchTimeoutMs,
          });
        }
        spawned = true;
      } catch (error) {
        return finish(status(
          'native_menu_supervisor_start_failed',
          'retry',
          error?.code || 'spawn_failed',
          { installation: installationView(definition) },
        ));
      }
    }

    if (candidate.kind !== 'ready') candidate = await waitForReady(definition);
    if (candidate.kind !== 'ready') {
      if (definition.bundled && candidate.kind === 'unready'
          && candidate.endpoint.buildId === definition.buildId
          && RECOVERABLE_HEALTH_ERRORS.has(candidate.error?.code)) {
        const recoveryOwnership = await readBundledOwnership();
        if (recoveryOwnership.state !== 'present'
            || !bundledOwnershipMatchesCandidate(
              recoveryOwnership.ownership,
              candidate,
              definition,
            )) {
          return finish(status(
            'native_menu_supervisor_ownership_unverified',
            'resolve_conflict',
            'native_menu_supervisor_ownership_unverified',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ), { persist: false });
        }
        const ownerState = ownershipBelongsToThisSupervisor(recoveryOwnership.ownership)
          ? 'owned'
          : await bundledOwnershipOwnerState(
            recoveryOwnership.ownership,
            candidate,
            definition,
          );
        if (ownerState === 'check_failed') {
          return finish(status(
            'native_menu_supervisor_start_timeout',
            'retry',
            'native_menu_supervisor_process_check_failed',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ));
        }
        if (ownerState === 'unverified') {
          return finish(status(
            'native_menu_supervisor_ownership_unverified',
            'resolve_conflict',
            'native_menu_supervisor_ownership_unverified',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ), { persist: false });
        }
        if (ownerState === 'active') {
          return finish(status(
            'native_menu_supervisor_owner_active',
            'wait',
            'native_menu_supervisor_owner_active',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
          ), { persist: false });
        }
        if (recoveryPID === candidate.endpoint.pid) {
          return finish(status('native_menu_supervisor_failed', 'retry', 'native_menu_supervisor_restart_required'));
        }
        recoveryPID = candidate.endpoint.pid;
        try {
          await bundledDaemon.prepare();
          const ownershipBeforeTerminate = await readBundledOwnership();
          if (ownershipBeforeTerminate.state !== 'present'
              || !sameBundledOwnership(
                ownershipBeforeTerminate.ownership,
                recoveryOwnership.ownership,
              )) {
            return finish(status(
              'native_menu_supervisor_ownership_unverified',
              'resolve_conflict',
              'native_menu_supervisor_ownership_unverified',
              { installation: installationView(definition), endpoint: endpointView(candidate.endpoint) },
            ), { persist: false });
          }
          await runner.spawnBackground({
            binary: definition.binary, args: ['--terminate-daemon', '--state-dir', definition.stateDir],
            cwd: definition.root, env,
          });
          await waitForExit(candidate.endpoint, definition);
          return finish(status('native_menu_supervisor_recovering', 'retry', 'native_menu_supervisor_recovering'));
        } catch {
          return finish(status('native_menu_supervisor_failed', 'retry', 'native_menu_supervisor_restart_required'));
        }
      }
      return finish(status(
        candidate.kind === 'terminal' ? 'native_menu_supervisor_service_conflict'
          : 'native_menu_supervisor_start_timeout',
        candidate.kind === 'terminal' ? 'resolve_conflict' : 'retry',
        candidate.error?.code || 'daemon_not_ready',
        {
          installation: installationView(definition),
          endpoint: endpointView(candidate.endpoint),
          spawned,
        },
      ));
    }

    if (definition.bundled) {
      recoveryPID = undefined;
      if (spawned) {
        try {
          const watcher = await settledProcessStatus(spawnedWatcherPid);
          if (watcher.state === 'check_failed') {
            throw fail('native_menu_supervisor_process_check_failed');
          }
          if (watcher.state !== 'alive') {
            throw fail('native_menu_supervisor_watcher_unavailable');
          }
          const ownership = {
            owned: true,
            ownerToken,
            hostPid: process.pid,
            watcherPid: spawnedWatcherPid,
            daemonPid: candidate.endpoint.pid,
            buildId: definition.buildId,
          };
          await persistSupervisorState(lastStatus, ownership);
          const persistedRead = await readBundledOwnership();
          if (persistedRead.state !== 'present'
              || !sameBundledOwnership(persistedRead.ownership, ownership)) {
            throw fail('native_menu_supervisor_ownership_persist_failed');
          }
          const confirmed = await inspectCandidate(definition);
          if (confirmed.kind !== 'ready') {
            throw fail('native_menu_supervisor_daemon_unavailable');
          }
          const confirmedRead = await readBundledOwnership();
          const confirmedOwnership = await bundledCandidateOwnershipState(
            confirmed,
            definition,
            confirmedRead,
          );
          if (confirmedOwnership === 'check_failed') {
            throw fail('native_menu_supervisor_process_check_failed');
          }
          if (confirmedOwnership !== 'owned') {
            throw fail('native_menu_supervisor_watcher_unavailable');
          }
          candidate = confirmed;
        } catch (error) {
          await stopReadyBundledDaemon(candidate, definition).catch(() => {});
          await persistSupervisorState(lastStatus, null).catch(() => {});
          return finish(status(
            'native_menu_supervisor_start_failed',
            'retry',
            error?.code || 'native_menu_supervisor_ownership_persist_failed',
            { installation: installationView(definition), endpoint: endpointView(candidate.endpoint), spawned },
          ));
        }
      }
      return finish(status('native_menu_supervisor_ready', spawned ? 'start' : 'reuse', undefined, {
        ...liveView(definition, candidate.endpoint, candidate, startupView(definition)),
        spawned,
        reused,
      }), { persist: false });
    }

    let startup;
    const startupFallback = definition.officialService
      ? {
        mode: 'official_service',
        registered: candidate.service.registered,
        enabled: candidate.service.enabled,
        runValuePresent: false,
        loginStart: definition.loginStart,
      }
      : {
        mode: 'managed_run',
        registered: false,
        enabled: false,
        runValuePresent: false,
        loginStart: false,
      };
    try {
      startup = definition.officialService
        ? await ensureOfficialStartup({
          definition,
          endpoint: candidate.endpoint,
          service: candidate.service,
          runner,
          fetchImpl,
          requestTimeoutMs,
          operationTimeoutMs,
          pollIntervalMs,
          sleep,
          now,
        })
        : await ensurePortableStartup({
          definition,
          runner,
          stateFile,
          persistManagedStartup,
        });
    } catch (error) {
      return finish(status(
        error?.code === 'native_menu_supervisor_startup_conflict'
          ? 'native_menu_supervisor_startup_conflict' : 'native_menu_supervisor_startup_failed',
        error?.code === 'native_menu_supervisor_startup_conflict' ? 'resolve_conflict' : 'retry',
        error?.code || 'startup_failed',
        {
          ...liveView(definition, candidate.endpoint, candidate, startupFallback),
          spawned,
          reused,
        },
      ));
    }

    const run = startupView(definition, startup.service, startup.runValue);
    return finish(status('native_menu_supervisor_ready', 'reuse', undefined, {
      ...liveView(definition, candidate.endpoint, { service: startup.service }, run),
      spawned,
      reused,
    }));
  }

  return {
    ensureStarted() {
      if (inFlight) return inFlight;
      inFlight = runEnsure()
        .catch(error => {
          lastStatus = status(
            'native_menu_supervisor_failed',
            'retry',
            error?.code || 'unexpected_failure',
          );
          return publicStatus();
        })
        .finally(() => { inFlight = null; });
      return inFlight;
    },
    status: publicStatus,
    async stopBundled() {
      if (!bundledDaemon) return;
      await fs.mkdir(resolvedStateDir, { recursive: true, mode: 0o700 });
      return withSupervisorLease(async () => {
        const definition = bundledDefinition ?? await bundledDaemon.prepare();
        const ownershipRead = await readBundledOwnership();
        const candidate = await inspectCandidate(definition);
        if (candidate.kind !== 'missing' && candidate.kind !== 'stale') {
          if (ownershipRead.state !== 'present') {
            throw fail('native_menu_supervisor_ownership_unverified');
          }
          const ownership = ownershipRead.ownership;
          if (!ownershipBelongsToThisSupervisor(ownership)) {
            throw fail('native_menu_bundled_stop_owned_elsewhere');
          }
          if (candidate.kind !== 'ready') throw fail('native_menu_bundled_stop_pending');
          if (ownership.daemonPid !== candidate.endpoint.pid
              || ownership.buildId !== definition.buildId) {
            throw fail('native_menu_bundled_stop_owned_elsewhere');
          }
          await stopReadyBundledDaemon(candidate, definition);
        } else if (ownershipRead.state === 'unreadable') {
          throw fail('native_menu_supervisor_ownership_unverified');
        } else if (ownershipRead.state === 'present') {
          const ownership = ownershipRead.ownership;
          if (!ownershipBelongsToThisSupervisor(ownership)) {
            throw fail('native_menu_bundled_stop_owned_elsewhere');
          }
          if (ownership.buildId !== definition.buildId) {
            throw fail('native_menu_supervisor_ownership_unverified');
          }
          const ownedDaemon = await settledProcessStatus(ownership.daemonPid);
          if (ownedDaemon.state === 'check_failed') {
            throw fail('native_menu_supervisor_ownership_unverified');
          }
          if (ownedDaemon.state === 'alive') {
            throw fail('native_menu_bundled_stop_pending');
          }
        }
        lastStatus = status('native_menu_supervisor_stopped', 'none');
        await persistSupervisorState(lastStatus, null)
          .catch(() => { throw fail('native_menu_bundled_stop_pending'); });
      });
    },
    async prepareBundledNative() {
      if (!bundledDefinition) throw fail('native_menu_unavailable');
      const candidate = await inspectCandidate(bundledDefinition);
      if (candidate.kind !== 'ready') throw fail('native_menu_unavailable');
      const result = await responseJSON(fetchImpl, requestTimeoutMs, candidate.endpoint, '/api/actions', {
        method: 'POST',
        body: { action: 'connect-kimi' },
      });
      if (result?.operation?.action !== 'connect-kimi' || result.operation.state !== 'running') {
        throw fail('native_menu_preparation_required');
      }
    },
    async inspectBundledNativeRouteRepair() {
      if (!bundledDefinition) throw fail('native_menu_unavailable');
      const deadline = now() + operationTimeoutMs;
      const candidate = await runBeforeDeadline(
        () => inspectCandidate(bundledDefinition),
        deadline,
        now,
        'native_menu_supervisor_action_timeout',
      );
      if (candidate.kind !== 'ready') throw fail('native_menu_unavailable');
      const payload = await responseJSON(
        fetchImpl,
        remainingRequestTimeout(deadline, now, requestTimeoutMs,
          'native_menu_supervisor_action_timeout'),
        candidate.endpoint,
        '/api/state',
      );
      const readbackExpectation = routeRepairReadbackExpectation(payload);
      if (readbackExpectation && routeEvidenceMatches(payload, readbackExpectation)) {
        return {
          state: 'native_menu_supervisor_route_repaired',
          action: 'verify',
          verified: true,
          restartRequired: false,
          evidenceKey: routeRepairEvidenceKey(payload, readbackExpectation),
        };
      }
      const expected = routeRepairExpectation(payload);
      if (!expected) {
        return {
          state: 'native_menu_supervisor_route_repair_not_eligible',
          action: 'wait',
          verified: false,
          reason: 'native_menu_route_repair_not_eligible',
        };
      }
      return {
        state: 'native_menu_supervisor_route_repair_eligible',
        action: 'connect-kimi',
        verified: false,
        evidenceKey: routeRepairEvidenceKey(payload, expected),
      };
    },
    async repairBundledNativeRouteIdentity({ evidenceKey: expectedEvidenceKey } = {}) {
      if (!bundledDefinition) throw fail('native_menu_unavailable');
      const deadline = now() + ROUTE_IDENTITY_REPAIR_TIMEOUT_MS;
      const candidate = await runBeforeDeadline(
        () => inspectCandidate(bundledDefinition),
        deadline,
        now,
        'native_menu_supervisor_action_timeout',
      );
      if (candidate.kind !== 'ready') throw fail('native_menu_unavailable');

      const before = await responseJSON(
        fetchImpl,
        remainingRequestTimeout(deadline, now, requestTimeoutMs,
          'native_menu_supervisor_action_timeout'),
        candidate.endpoint,
        '/api/state',
      );
      const initialExpectation = routeRepairReadbackExpectation(before);
      if (initialExpectation && routeEvidenceMatches(before, initialExpectation)) {
        const currentEvidenceKey = routeRepairEvidenceKey(before, initialExpectation);
        if (expectedEvidenceKey !== undefined
            && (!/^[a-f0-9]{64}$/.test(expectedEvidenceKey)
              || expectedEvidenceKey !== currentEvidenceKey)) {
          throw fail('native_menu_route_repair_evidence_changed');
        }
        return {
          state: 'native_menu_supervisor_route_repaired',
          action: 'verify',
          verified: true,
          restartRequired: false,
          evidenceKey: currentEvidenceKey,
        };
      }
      const expected = routeRepairExpectation(before);
      if (!expected) {
        throw fail('native_menu_route_repair_not_eligible');
      }
      const currentEvidenceKey = routeRepairEvidenceKey(before, expected);
      if (expectedEvidenceKey !== undefined
          && (!/^[a-f0-9]{64}$/.test(expectedEvidenceKey)
            || expectedEvidenceKey !== currentEvidenceKey)) {
        throw fail('native_menu_route_repair_evidence_changed');
      }

      const existing = isObject(before.operation) ? before.operation : null;
      let operationId;
      if (existing?.action === 'connect-kimi' && existing.state === 'running'
          && text(existing.id, 160)) {
        operationId = existing.id;
      } else {
        if (existing?.state === 'running') throw fail('native_menu_route_repair_busy');
        operationId = await dispatchNativeAction({
          fetchImpl,
          requestTimeoutMs: remainingRequestTimeout(deadline, now, requestTimeoutMs,
            'native_menu_supervisor_action_timeout'),
          endpoint: candidate.endpoint,
          action: 'connect-kimi',
        });
      }

      const connected = await waitNativeAction({
        fetchImpl,
        requestTimeoutMs,
        endpoint: candidate.endpoint,
        operationId,
        deadline,
        pollIntervalMs,
        sleep,
        now,
      });
      if (connected.state === 'failed' || connected.result?.ok === false) {
        throw fail('native_menu_route_repair_connect_failed');
      }
      if (connected.state === 'requires-restart' || connected.result?.requiresRestart === true) {
        return {
          state: 'native_menu_supervisor_route_repair_restart_required',
          action: 'connect-kimi',
          verified: false,
          restartRequired: true,
        };
      }
      if (connected.result?.ok !== true || connected.result?.applied !== true) {
        throw fail('native_menu_route_repair_connect_not_applied');
      }

      do {
        const current = await responseJSON(
          fetchImpl,
          remainingRequestTimeout(deadline, now, requestTimeoutMs,
            'native_menu_route_repair_not_verified'),
          candidate.endpoint,
          '/api/state',
        );
        const currentAccountDigest = text(current?.integration?.readback?.accountDigest, 256);
        if (currentAccountDigest && currentAccountDigest !== expected.accountDigest) {
          throw fail('native_menu_route_repair_not_verified');
        }
        if (routeEvidenceMatches(current, expected)) {
          return {
            state: 'native_menu_supervisor_route_repaired',
            action: 'connect-kimi',
            verified: true,
            restartRequired: false,
          };
        }
        if (now() >= deadline) break;
        await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
      } while (now() < deadline);
      throw fail('native_menu_route_repair_not_verified');
    },
    async retryBundledNativeSync() {
      if (!bundledDefinition) throw fail('native_menu_unavailable');
      const deadline = now() + NATIVE_SYNC_RETRY_TIMEOUT_MS;
      const candidate = await runBeforeDeadline(
        () => inspectCandidate(bundledDefinition),
        deadline,
        now,
        'native_menu_supervisor_action_timeout',
      );
      if (candidate.kind !== 'ready') throw fail('native_menu_unavailable');

      const before = await responseJSON(
        fetchImpl,
        remainingRequestTimeout(deadline, now, requestTimeoutMs,
          'native_menu_supervisor_action_timeout'),
        candidate.endpoint,
        '/api/state',
      );
      const integration = isObject(before?.integration) ? before.integration : {};
      const autoSync = isObject(integration.autoSync) ? integration.autoSync : {};
      const desktop = isObject(integration.desktop) ? integration.desktop : {};
      const gateway = before?.gateway;
      const operation = isObject(before?.operation) ? before.operation : null;
      if (operation?.state === 'running') {
        return {
          state: 'native_menu_supervisor_auto_sync_waiting',
          action: operation.action,
          verified: false,
          reason: 'operation_busy',
        };
      }
      const deferred = autoSync.state === 'deferred_offline' && autoSync.reason === 'kimi_not_running';
      const connections = before.connections?.active;
      const stale = autoSync.state === 'synced' && autoSync.pending !== true
        && nativeCatalogHasStaleModels(integration, gateway?.modelCount)
        && gateway.state === 'running' && loopbackGatewayURL(gateway.url)
        && gateway.url === integration.readback.url
        && integration.autoTakeover?.enabled === true
        && Array.isArray(connections) && connections.some(row => row?.id === MAGPIE_NATIVE_CONNECTION_ID);
      if (!deferred && !stale) {
        return {
          state: 'native_menu_supervisor_auto_sync_not_required',
          action: 'verify',
          verified: false,
          reason: 'deferred_sync_not_observed',
        };
      }
      if (before?.kimiProcess?.running !== true || desktop.managed !== true) {
        return {
          state: 'native_menu_supervisor_auto_sync_waiting',
          action: 'verify',
          verified: false,
          reason: desktop.managed === true ? 'kimi_not_running' : 'kimi_not_managed',
        };
      }
      if (stale && gateway.activeRequests !== 0) {
        return {
          state: 'native_menu_supervisor_auto_sync_waiting',
          action: 'verify',
          verified: false,
          reason: 'gateway_busy',
        };
      }

      const operationId = await dispatchNativeAction({
        fetchImpl,
        requestTimeoutMs: remainingRequestTimeout(deadline, now, requestTimeoutMs,
          'native_menu_supervisor_action_timeout'),
        endpoint: candidate.endpoint,
        action: 'connect-kimi',
      });
      const connected = await waitNativeAction({
        fetchImpl,
        requestTimeoutMs,
        endpoint: candidate.endpoint,
        operationId,
        deadline,
        pollIntervalMs,
        sleep,
        now,
      });
      if (connected.state === 'failed' || connected.result?.ok === false) {
        return {
          state: 'native_menu_supervisor_auto_sync_failed',
          action: 'connect-kimi',
          verified: false,
          reason: text(connected.reason, 256) || 'connect_kimi_failed',
        };
      }
      if (connected.state === 'requires-restart' || connected.result?.requiresRestart === true) {
        return {
          state: 'native_menu_supervisor_auto_sync_restart_required',
          action: 'connect-kimi',
          verified: false,
          restartRequired: true,
        };
      }
      if (connected.result?.ok !== true || connected.result?.applied !== true) {
        return {
          state: 'native_menu_supervisor_auto_sync_not_applied',
          action: 'connect-kimi',
          verified: false,
          reason: 'connect_kimi_not_applied',
        };
      }
      return {
        state: 'native_menu_supervisor_auto_sync_dispatched',
        action: 'connect-kimi',
        verified: true,
        restartRequired: false,
      };
    },
    async release() {
      released = true;
      if (inFlight) await inFlight.catch(() => {});
      lastStatus = status('native_menu_supervisor_released', 'none', undefined, {
        ...(lastStatus.installation ? { installation: lastStatus.installation } : {}),
        ...(lastStatus.endpoint ? { endpoint: lastStatus.endpoint } : {}),
      });
      return publicStatus();
    },
    async removeManagedStartup() {
      await fs.mkdir(resolvedStateDir, { recursive: true, mode: 0o700 });
      return withSupervisorLease(async () => {
        let loaded;
        try { loaded = await readSecureJSON(stateFile); }
        catch { return { removed: false, reason: 'state_invalid' }; }
        if (loaded.missing || !isObject(loaded.value)) {
          return { removed: false, reason: 'state_missing' };
        }
        const managed = loaded.value.managedStartup;
        if (!managedStartupIsValid(managed)) return { removed: false, reason: 'not_owned' };
        let current;
        try { current = await runner.queryStartup(managed.valueName); }
        catch { return { removed: false, reason: 'startup_unavailable' }; }
        if (current === null) return { removed: false, reason: 'already_absent' };
        if (current !== managed.command) return { removed: false, reason: 'value_changed' };
        try { await runner.deleteStartup(managed.valueName); }
        catch { return { removed: false, reason: 'delete_failed' }; }
        let confirmed;
        try { confirmed = await runner.queryStartup(managed.valueName); }
        catch { return { removed: false, reason: 'startup_unavailable' }; }
        if (confirmed !== null) return { removed: false, reason: 'delete_failed' };

        let latest;
        try { latest = await readSecureJSON(stateFile); }
        catch { return { removed: false, reason: 'state_invalid' }; }
        if (latest.missing || !isObject(latest.value)) {
          return { removed: false, reason: 'state_missing' };
        }
        const latestManaged = latest.value.managedStartup;
        if (latestManaged !== null && latestManaged !== undefined
            && (!managedStartupIsValid(latestManaged)
              || latestManaged.valueName !== managed.valueName
              || latestManaged.command !== managed.command
              || latestManaged.commandSha256 !== managed.commandSha256)) {
          return { removed: false, reason: 'state_changed' };
        }
        const updated = {
          ...latest.value,
          updatedAt: now(),
          managedStartup: null,
        };
        try { await atomicJSON(stateFile, updated); }
        catch { return { removed: false, reason: 'state_update_failed' }; }
        return { removed: true, reason: 'removed' };
      });
    },
  };
}
