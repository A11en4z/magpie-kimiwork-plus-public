import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createNativeMenuCompanion,
  NATIVE_MENU_ENDPOINT_FILE,
  NATIVE_MENU_OWNERSHIP_FILE,
} from './native-menu-companion.mjs';

const execFileAsync = promisify(execFile);
const CONTROL_PATTERN = /[\x00-\x1f]/;
const INSTALLATION_NAMES = ['Kimi Work+', 'Kimi Work+ Preview'];
const MAX_ENDPOINT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

export const NATIVE_MENU_LEGACY_ERROR = Object.freeze({
  OPTIONS_INVALID: 'native_menu_legacy_options_invalid',
  OWNERSHIP_UNVERIFIED: 'native_menu_legacy_ownership_unverified',
  ENDPOINT_UNVERIFIED: 'native_menu_legacy_endpoint_unverified',
  TAKEOVER_ACTIVE: 'native_menu_legacy_takeover_active',
  RELEASE_FAILED: 'native_menu_legacy_release_failed',
  RELEASE_PENDING: 'native_menu_legacy_release_pending',
  STATUS_UNVERIFIED: 'native_menu_legacy_status_unverified',
  PREPARE_FAILED: 'native_menu_legacy_prepare_failed',
});

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeText = (value, max = 2048) => typeof value === 'string'
  && value.length > 0 && value.length <= max && !CONTROL_PATTERN.test(value);

function legacyError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function normalizeWindowsPath(value) {
  const text = safeText(value, 32768) ? path.win32.normalize(value) : '';
  if (!text || !path.win32.isAbsolute(text)) return '';
  return text.replace(/^\\\\\?\\/, '');
}

function sameWindowsPath(left, right) {
  const normalizedLeft = normalizeWindowsPath(left);
  const normalizedRight = normalizeWindowsPath(right);
  return Boolean(normalizedLeft && normalizedRight)
    && normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
}

function pathForMatching(value) {
  return normalizeWindowsPath(value).replaceAll('/', '\\').toLowerCase();
}

function stateDirFromEnv(env) {
  if (!isRecord(env) || !safeText(env.APPDATA, 32768)) return '';
  const appData = normalizeWindowsPath(env.APPDATA);
  return appData ? path.win32.join(appData, 'kimi-work-plus') : '';
}

function uniqueWindowsPaths(values) {
  const output = [];
  const seen = new Set();
  for (const value of values) {
    const normalized = normalizeWindowsPath(value);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    output.push(normalized);
  }
  return output;
}

function installationRootsFromEnv(env, platform, explicitRoots) {
  if (platform !== 'win32') return [];
  if (explicitRoots !== undefined) {
    if (!Array.isArray(explicitRoots)) {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.OPTIONS_INVALID);
    }
    return uniqueWindowsPaths(explicitRoots);
  }

  const roots = [];
  if (isRecord(env)) {
    roots.push(env.KIMI_WORK_PLUS_INSTALL_DIR);
    roots.push(env.KIMI_WORK_PLUS_PREVIEW_INSTALL_DIR);

    let localAppData = normalizeWindowsPath(env.LOCALAPPDATA);
    if (!localAppData && normalizeWindowsPath(env.USERPROFILE)) {
      localAppData = path.win32.join(env.USERPROFILE, 'AppData', 'Local');
    }
    if (localAppData) {
      for (const name of INSTALLATION_NAMES) {
        roots.push(path.win32.join(localAppData, 'Programs', name));
      }
    }

    for (const envName of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
      const base = normalizeWindowsPath(env[envName]);
      if (!base) continue;
      for (const name of INSTALLATION_NAMES) roots.push(path.win32.join(base, name));
    }
  }
  return uniqueWindowsPaths(roots);
}

async function lstatOrNull(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function readRegularFile(file, maxBytes) {
  const info = await lstatOrNull(file);
  if (!info) return { state: 'missing' };
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    return { state: 'invalid' };
  }
  try {
    return { state: 'present', value: await fs.readFile(file) };
  } catch {
    return { state: 'unreadable' };
  }
}

function parseEndpoint(payload) {
  if (!isRecord(payload) || !safeText(payload.url, 2048)) return null;
  let url;
  try {
    url = new URL(payload.url);
  } catch {
    return null;
  }
  if (payload.url !== url.origin
      || url.protocol !== 'http:'
      || url.hostname !== '127.0.0.1'
      || !url.port
      || url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash) {
    return null;
  }
  if (!/^[a-f0-9]{64}$/i.test(payload.key || '')
      || !safeText(payload.version, 128)
      || !safeText(payload.buildId, 512)
      || !Number.isSafeInteger(payload.pid)
      || payload.pid <= 0) {
    return null;
  }
  return {
    url: url.origin,
    key: payload.key,
    version: payload.version,
    buildId: payload.buildId,
    pid: payload.pid,
  };
}

async function readEndpoint(stateDir) {
  const loaded = await readRegularFile(
    path.win32.join(stateDir, NATIVE_MENU_ENDPOINT_FILE),
    MAX_ENDPOINT_BYTES,
  ).catch(() => ({ state: 'unreadable' }));
  if (loaded.state !== 'present') return { state: loaded.state, endpoint: null };
  let payload;
  try {
    payload = JSON.parse(loaded.value.toString('utf8'));
  } catch {
    return { state: 'invalid', endpoint: null };
  }
  const endpoint = parseEndpoint(payload);
  return { state: endpoint ? 'valid' : 'invalid', endpoint };
}

async function inspectOwnershipFile(stateDir) {
  let info;
  try {
    info = await lstatOrNull(path.win32.join(stateDir, NATIVE_MENU_OWNERSHIP_FILE));
  } catch {
    return { state: 'invalid', present: false };
  }
  if (!info) return { state: 'missing', present: false };
  if (!info.isFile() || info.isSymbolicLink()) {
    return { state: 'invalid', present: false };
  }
  return { state: 'present', present: true };
}

async function defaultInspectInstallation({ binary, companion }) {
  const [daemon, app] = await Promise.all([lstatOrNull(binary), lstatOrNull(companion)]);
  return {
    verified: Boolean(
      daemon
      && app
      && daemon.isFile()
      && app.isFile()
      && !daemon.isSymbolicLink()
      && !app.isSymbolicLink(),
    ),
  };
}

async function discoverInstallations({ roots, inspectInstallation }) {
  const inspections = await Promise.all(roots.map(async root => {
    const binary = path.win32.join(root, 'gateway-daemon.exe');
    const companion = path.win32.join(root, 'KimiWorkPlus.exe');
    let result;
    try {
      result = await inspectInstallation({ root, binary, companion });
    } catch {
      result = null;
    }
    const verified = result === true || result?.verified === true;
    return verified ? { root, binary, companion } : null;
  }));
  return inspections.filter(Boolean);
}

const PROCESS_INSPECTION_SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
  "$p = Get-CimInstance Win32_Process -Filter 'ProcessId = %PID%' -ErrorAction Stop;",
  'if ($p) {',
  "  [Console]::Out.Write((ConvertTo-Json -Compress @{",
  '    pid = $p.ProcessId;',
  '    path = $p.ExecutablePath;',
  '    commandLine = $p.CommandLine',
  '  }))',
  '}',
].join(' ');

async function defaultInspectProcess(pid, timeoutMs) {
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      PROCESS_INSPECTION_SCRIPT.replace('%PID%', String(pid)),
    ], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
    });
    if (!stdout.trim()) return { known: true, found: false, path: '', commandLine: '' };
    const value = JSON.parse(stdout);
    return {
      known: true,
      found: Number(value?.pid) === pid,
      path: normalizeWindowsPath(value?.path),
      commandLine: safeText(value?.commandLine, 32768) ? value.commandLine : '',
    };
  } catch {
    return { known: false, found: false, path: '', commandLine: '' };
  }
}

const PROCESS_LIST_SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
  "$items = @(Get-CimInstance Win32_Process -Filter \"Name = 'gateway-daemon.exe'\"",
  '  -ErrorAction Stop | Select-Object ProcessId, ExecutablePath, CommandLine);',
  'if ($items.Count -gt 0) { [Console]::Out.Write((ConvertTo-Json -Compress $items)) }',
].join(' ');

async function defaultFindLegacyProcesses({ timeoutMs }) {
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      PROCESS_LIST_SCRIPT,
    ], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    });
    if (!stdout.trim()) return { known: true, processes: [] };
    const parsed = JSON.parse(stdout);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return {
      known: true,
      processes: rows.flatMap(row => {
        const value = {
          pid: Number(row?.ProcessId),
          path: normalizeWindowsPath(row?.ExecutablePath),
          commandLine: safeText(row?.CommandLine, 32768) ? row.CommandLine : '',
        };
        return Number.isSafeInteger(value.pid) && value.pid > 0 ? [value] : [];
      }),
    };
  } catch {
    return { known: false, processes: [] };
  }
}

async function defaultProbeEndpoint(endpoint, timeoutMs) {
  let url;
  try {
    url = new URL(endpoint.url);
  } catch {
    return false;
  }
  return new Promise(resolve => {
    const socket = net.createConnection({
      host: url.hostname,
      port: Number(url.port),
    });
    let settled = false;
    const finish = reachable => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function processUsesStateDir(process, stateDir) {
  const expected = pathForMatching(stateDir);
  if (!expected) return false;
  const commandLine = process?.commandLine || '';
  const normalizedCommand = commandLine.replaceAll('/', '\\').toLowerCase();
  if (!normalizedCommand.includes(expected)) return false;
  return /(?:^|["'\s])--state-dir(?:=|\s+)/i.test(commandLine);
}

function verifiedCompanionStatus(status, endpoint) {
  if (!isRecord(status)
      || !isRecord(status.endpoint)
      || status.endpoint.pid !== endpoint.pid
      || status.endpoint.buildId !== endpoint.buildId
      || status.endpoint.url !== endpoint.url
      || typeof status.autoTakeover !== 'boolean'
      || status.sync === 'unavailable'
      || status.guards?.endpointTrusted === false
      || status.guards?.authVerified === false) {
    return false;
  }
  return true;
}

function caveatList(initial = []) {
  return [...new Set(initial.filter(Boolean))];
}

function successResult({
  state,
  cleanupOnly,
  legacyStateDir,
  ownership,
  daemon,
  released = false,
  autoTakeover = null,
  caveats = [],
}) {
  return Object.freeze({
    allowed: true,
    state,
    cleanupOnly,
    legacyStateDir,
    ownership: ownership ? { ...ownership } : { state: 'missing', valid: false },
    daemon: daemon ? { ...daemon } : {
      verified: false,
      appearsLive: false,
      processKnown: false,
    },
    released,
    autoTakeover,
    caveats: Object.freeze(caveatList(caveats)),
  });
}

export function createNativeMenuLegacyGuard({
  env = process.env,
  platform = process.platform,
  legacyStateDir,
  companion = null,
  createCompanion = createNativeMenuCompanion,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  inspectProcess = defaultInspectProcess,
  findLegacyProcesses = defaultFindLegacyProcesses,
  probeEndpoint = defaultProbeEndpoint,
  inspectInstallation = defaultInspectInstallation,
  installationRoots,
} = {}) {
  if (!isRecord(env)
      || !['win32', 'darwin', 'linux'].includes(platform)
      || !Number.isSafeInteger(timeoutMs)
      || timeoutMs <= 0
      || timeoutMs > 60000
      || typeof inspectProcess !== 'function'
      || typeof findLegacyProcesses !== 'function'
      || typeof probeEndpoint !== 'function'
      || typeof inspectInstallation !== 'function'
      || (companion !== null && (!isRecord(companion) || typeof companion.release !== 'function'))
      || (companion === null && typeof createCompanion !== 'function')) {
    throw legacyError(NATIVE_MENU_LEGACY_ERROR.OPTIONS_INVALID);
  }

  const resolvedLegacyStateDir = legacyStateDir === undefined
    ? stateDirFromEnv(env)
    : normalizeWindowsPath(legacyStateDir);
  if (legacyStateDir !== undefined
      && (!safeText(legacyStateDir, 32768) || !resolvedLegacyStateDir)) {
    throw legacyError(NATIVE_MENU_LEGACY_ERROR.OPTIONS_INVALID);
  }
  const roots = installationRootsFromEnv(env, platform, installationRoots);
  let createdCompanion;
  let createdForStateDir = '';
  let queue = Promise.resolve();
  const inFlight = new Map();

  async function companionFor(stateDir) {
    if (companion) return companion;
    if (createdCompanion && createdForStateDir === stateDir) return createdCompanion;
    const value = await createCompanion({
      stateDir,
      fetch: fetchImpl,
      timeoutMs,
    });
    if (!isRecord(value) || typeof value.release !== 'function') {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.OPTIONS_INVALID);
    }
    createdCompanion = value;
    createdForStateDir = stateDir;
    return value;
  }

  async function readVerifiedStatus(stateDir, endpoint) {
    try {
      const value = await companionFor(stateDir);
      if (typeof value.readStatus !== 'function') {
        return { verified: false, status: null };
      }
      const status = await value.readStatus();
      return { verified: verifiedCompanionStatus(status, endpoint), status };
    } catch {
      return { verified: false, status: null };
    }
  }

  async function inspectDaemon({ stateDir, endpoint, installations }) {
    let process = { known: false, found: false, path: '', commandLine: '' };
    if (endpoint) {
      try {
        const value = await inspectProcess(endpoint.pid, timeoutMs);
        if (isRecord(value)) {
          process = {
            known: value.known === true,
            found: value.found === true,
            path: normalizeWindowsPath(value.path),
            commandLine: safeText(value.commandLine, 32768) ? value.commandLine : '',
          };
        }
      } catch {
        process = { known: false, found: false, path: '', commandLine: '' };
      }
    }

    let endpointReachable = false;
    if (endpoint) {
      try {
        endpointReachable = (await probeEndpoint(endpoint, timeoutMs)) === true;
      } catch {
        endpointReachable = false;
      }
    }

    const daemonProcess = process.found
      && (!process.path || path.win32.basename(process.path).toLowerCase() === 'gateway-daemon.exe');
    let processScan = { known: false, processes: [] };
    if (!daemonProcess) {
      try {
        const value = await findLegacyProcesses({ stateDir, timeoutMs });
        if (Array.isArray(value)) {
          processScan = { known: true, processes: value };
        } else if (isRecord(value)) {
          processScan = {
            known: value.known === true,
            processes: Array.isArray(value.processes) ? value.processes : [],
          };
        }
      } catch {
        processScan = { known: false, processes: [] };
      }
    }
    const matchingProcess = processScan.processes.find(process => processUsesStateDir(process, stateDir));
    const appearsLive = daemonProcess || endpointReachable || Boolean(matchingProcess);

    const processRoot = process.found ? path.win32.dirname(process.path) : '';
    const installation = process.found
      ? installations.find(row => sameWindowsPath(row.root, processRoot)
        && sameWindowsPath(row.binary, process.path))
      : null;
    const status = endpoint && process.found && installation
      ? await readVerifiedStatus(stateDir, endpoint)
      : { verified: false, status: null };
    const verified = Boolean(endpoint && process.found && installation && status.verified);
    const endpointLooksAbsent = !endpoint || !endpointReachable;
    const scansLookAbsent = processScan.known && !matchingProcess;
    // A removed installation is not proof that its daemon stopped. If process
    // inventory is unavailable, activation must retain the conservative block.
    const notLiveVerified = !appearsLive && endpointLooksAbsent && scansLookAbsent;

    return {
      daemon: {
        verified,
        appearsLive,
        notLiveVerified,
        processKnown: process.known,
        processScanKnown: processScan.known,
        endpointReachable,
        installationVerified: Boolean(installation),
      },
      status: status.status,
    };
  }

  async function runPrepare(cleanupOnly) {
    if (platform !== 'win32' || !resolvedLegacyStateDir) {
      return successResult({
        state: 'not_applicable',
        cleanupOnly,
        legacyStateDir: resolvedLegacyStateDir,
        ownership: { state: 'missing', present: false },
        daemon: null,
        caveats: ['legacy_state_not_applicable'],
      });
    }

    const stateInfo = await lstatOrNull(resolvedLegacyStateDir);
    if (!stateInfo) {
      return successResult({
        state: 'absent',
        cleanupOnly,
        legacyStateDir: resolvedLegacyStateDir,
        ownership: { state: 'missing', present: false },
        daemon: null,
      });
    }

    const directoryValid = stateInfo.isDirectory() && !stateInfo.isSymbolicLink();
    // Companion owns the ownership schema. This file check is only a second
    // proof that the companion-reported manifest still has a physical source.
    const ownershipFile = directoryValid
      ? await inspectOwnershipFile(resolvedLegacyStateDir)
      : { state: 'invalid', present: false };
    const endpointEvidence = directoryValid
      ? await readEndpoint(resolvedLegacyStateDir)
      : { state: 'invalid', endpoint: null };
    const installations = await discoverInstallations({ roots, inspectInstallation });
    const inspection = await inspectDaemon({
      stateDir: resolvedLegacyStateDir,
      endpoint: endpointEvidence.endpoint,
      installations,
    });

    const daemonView = {
      verified: inspection.daemon.verified,
      appearsLive: inspection.daemon.appearsLive,
      notLiveVerified: inspection.daemon.notLiveVerified,
      processKnown: inspection.daemon.processKnown,
      endpointReachable: inspection.daemon.endpointReachable,
      installationVerified: inspection.daemon.installationVerified,
    };
    const staleCaveats = ['legacy_state_preserved'];
    if (!directoryValid) staleCaveats.push('legacy_state_invalid');
    if (ownershipFile.state === 'invalid') {
      staleCaveats.push('legacy_ownership_file_invalid');
    }
    if (endpointEvidence.state === 'missing') {
      staleCaveats.push('legacy_endpoint_missing');
    } else if (endpointEvidence.state === 'invalid' || endpointEvidence.state === 'unreadable') {
      staleCaveats.push('legacy_endpoint_invalid');
    }
    if (!installations.length) staleCaveats.push('legacy_installation_missing');

    if (!inspection.daemon.verified) {
      if (inspection.daemon.appearsLive) {
        throw legacyError(NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED);
      }
      if (!inspection.daemon.notLiveVerified) {
        if (cleanupOnly && !ownershipFile.present) {
          return successResult({
            state: 'stale_preserved',
            cleanupOnly,
            legacyStateDir: resolvedLegacyStateDir,
            ownership: ownershipFile,
            daemon: daemonView,
            caveats: [...staleCaveats, 'legacy_liveness_unverified'],
          });
        }
        throw legacyError(NATIVE_MENU_LEGACY_ERROR.ENDPOINT_UNVERIFIED);
      }

      return successResult({
        state: 'stale_preserved',
        cleanupOnly,
        legacyStateDir: resolvedLegacyStateDir,
        ownership: ownershipFile,
        daemon: daemonView,
        caveats: staleCaveats,
      });
    }

    const status = inspection.status;
    const autoTakeover = typeof status?.autoTakeover === 'boolean'
      ? status.autoTakeover
      : null;
    const statusOwnership = status?.ownership?.state;
    const liveOwnershipFile = await inspectOwnershipFile(resolvedLegacyStateDir);

    if (!['present', 'pending', 'missing', 'invalid'].includes(statusOwnership)) {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.STATUS_UNVERIFIED);
    }
    if (statusOwnership === 'invalid'
        || (statusOwnership !== 'missing' && !liveOwnershipFile.present)
        || (statusOwnership === 'missing' && liveOwnershipFile.present)) {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.OWNERSHIP_UNVERIFIED);
    }

    if (statusOwnership === 'missing') {
      if (autoTakeover === null) {
        throw legacyError(NATIVE_MENU_LEGACY_ERROR.STATUS_UNVERIFIED);
      }
      if (!cleanupOnly && autoTakeover) {
        throw legacyError(NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE);
      }
      return successResult({
        state: 'live_preserved',
        cleanupOnly,
        legacyStateDir: resolvedLegacyStateDir,
        ownership: liveOwnershipFile,
        daemon: daemonView,
        autoTakeover,
        caveats: cleanupOnly && autoTakeover
          ? ['legacy_foreign_takeover_preserved']
          : [],
      });
    }

    const legacyCompanion = await companionFor(resolvedLegacyStateDir);
    let released;
    try {
      released = await legacyCompanion.release();
    } catch {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.RELEASE_FAILED);
    }
    if (!isRecord(released) || released.released !== true) {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.RELEASE_PENDING);
    }

    const remainingTakeover = typeof released.autoTakeover === 'boolean'
      ? released.autoTakeover
      : autoTakeover;
    if (remainingTakeover === null) {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.STATUS_UNVERIFIED);
    }
    // cleanupOnly exists for switching to fixed mode. It does not bypass live
    // endpoint verification, and it still runs the companion's owned release.
    if (!cleanupOnly && remainingTakeover) {
      throw legacyError(NATIVE_MENU_LEGACY_ERROR.TAKEOVER_ACTIVE);
    }

    return successResult({
      state: 'released',
      cleanupOnly,
      legacyStateDir: resolvedLegacyStateDir,
      ownership: { state: 'released', present: false },
      daemon: daemonView,
      released: true,
      autoTakeover: remainingTakeover,
      caveats: [
        'legacy_state_preserved',
        cleanupOnly && remainingTakeover ? 'legacy_foreign_takeover_preserved' : '',
      ],
    });
  }

  return {
    prepare({ cleanupOnly = false } = {}) {
      if (typeof cleanupOnly !== 'boolean') {
        return Promise.reject(legacyError(NATIVE_MENU_LEGACY_ERROR.OPTIONS_INVALID));
      }
      const key = cleanupOnly ? 'cleanup' : 'activation';
      if (inFlight.has(key)) return inFlight.get(key);
      const result = queue.then(() => runPrepare(cleanupOnly)).catch(error => {
        if (typeof error?.code === 'string'
            && error.code.startsWith('native_menu_legacy_')) {
          throw error;
        }
        throw legacyError(NATIVE_MENU_LEGACY_ERROR.PREPARE_FAILED);
      });
      queue = result.catch(() => {});
      const settled = result.finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, settled);
      return settled;
    },
  };
}
