import fs from 'node:fs';
import path from 'node:path';

export const VERIFIED_KIMI_DESKTOP_MIN_VERSION = '3.2.30';
export const VERIFIED_KIMI_DESKTOP_MAX_VERSION = '3.2.33';
export const SUPPORTED_RUNTIME_MAJOR = 1;
const MAX_LOG_TAIL_BYTES = 2 * 1024 * 1024;

export function parseKimiVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?\s*$/.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map(part => part === undefined ? null : Number(part));
  const major = parts[0], minor = parts[1], patch = parts[2];
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return {
    major, minor, patch,
    build: parts[3],
    normalized: major + '.' + minor + '.' + patch,
  };
}

function compareBase(left, right) {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

export function evaluateKimiCompatibility({
  version = '', runtimeVersion = '', runtimeVerified = false, probeFailed = false,
} = {}) {
  const desktopVersion = typeof version === 'string' ? version.trim().slice(0, 64) : '';
  const runtime = typeof runtimeVersion === 'string' ? runtimeVersion.trim().slice(0, 64) : '';
  const result = (state, reason, allowWrites) => ({
    state, reason, allowWrites, desktopVersion, runtimeVersion: runtime,
  });
  const runtimeParsed = parseKimiVersion(runtime);
  if (runtime && (!runtimeParsed || runtimeParsed.major !== SUPPORTED_RUNTIME_MAJOR)) {
    return result('incompatible', 'kimi_runtime_version_unsupported', false);
  }
  const desktop = parseKimiVersion(desktopVersion);
  if (!desktop) {
    return probeFailed
      ? result('incompatible', 'kimi_runtime_unverified', false)
      : result('unverified', 'kimi_version_unavailable', true);
  }
  const minimum = parseKimiVersion(VERIFIED_KIMI_DESKTOP_MIN_VERSION);
  const maximum = parseKimiVersion(VERIFIED_KIMI_DESKTOP_MAX_VERSION);
  if (compareBase(desktop, minimum) >= 0 && compareBase(desktop, maximum) <= 0) {
    return result('supported', '', true);
  }
  if (runtimeVerified) return result('verified_runtime', '', true);
  if (probeFailed) return result('incompatible', 'kimi_runtime_unverified', false);
  return result('unverified', 'kimi_version_unverified', true);
}

function defaultAppData({ home, platform, env }) {
  if (platform === 'win32') {
    return env?.APPDATA || path.join(home || '', 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(home || '', 'Library', 'Application Support');
  }
  return env?.XDG_CONFIG_HOME || path.join(home || '', '.config');
}

function readLogTail(file, fsImpl) {
  let fd;
  try {
    const stat = fsImpl.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return '';
    const length = Math.min(stat.size, MAX_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fd = fsImpl.openSync(file, 'r');
    fsImpl.readSync(fd, buffer, 0, length, stat.size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch { /* Already closed. */ }
    }
  }
}

export function readKimiDesktopVersion({
  appData, home = '', platform = process.platform, env = process.env, fsImpl = fs,
} = {}) {
  const root = typeof appData === 'string' && appData ? appData : defaultAppData({ home, platform, env });
  if (!root) return '';
  const log = readLogTail(path.join(root, 'kimi-desktop', 'logs', 'main.log'), fsImpl);
  if (!log) return '';
  const pattern = /"app"\s*:\s*\{[^{}]*"version"\s*:\s*"([0-9][0-9A-Za-z._-]{0,31})"/g;
  let match, latest = '';
  while ((match = pattern.exec(log)) !== null) {
    if (parseKimiVersion(match[1])) latest = match[1];
  }
  return latest;
}

export function readKimiRuntimeVersion({ kimiDir = '', fsImpl = fs } = {}) {
  if (typeof kimiDir !== 'string' || !kimiDir) return '';
  const resolved = path.resolve(kimiDir);
  const parent = path.dirname(resolved);
  const candidates = [
    path.join(parent, 'daimon-bundle', 'release', 'manifest.json'),
    path.join(resolved, 'daimon-bundle', 'release', 'manifest.json'),
    path.join(path.dirname(parent), 'daimon-bundle', 'release', 'manifest.json'),
  ];
  for (const file of candidates) {
    try {
      const manifest = JSON.parse(fsImpl.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const version = typeof manifest?.releaseVersion === 'string' ? manifest.releaseVersion.trim() : '';
      if (parseKimiVersion(version)) return version.slice(0, 64);
    } catch { /* Try the next known layout. */ }
  }
  return '';
}

export function detectKimiEnvironment({
  appData, home = '', kimiDir = '', platform = process.platform, env = process.env, fsImpl = fs,
} = {}) {
  return {
    desktopVersion: readKimiDesktopVersion({ appData, home, platform, env, fsImpl }),
    runtimeVersion: readKimiRuntimeVersion({ kimiDir, fsImpl }),
  };
}
