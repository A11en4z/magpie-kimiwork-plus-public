import fs from 'node:fs';
import path from 'node:path';

const AGENT_ID = 'kimi-desktop';
const MAX_PLUGIN_FILE_BYTES = 1024 * 1024;

function samePath(left, right) {
  const normalize = value => {
    let resolved = value;
    try { resolved = fs.realpathSync.native(value); } catch { /* Use the original path. */ }
    resolved = path.resolve(resolved);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function packageNameFromSpec(spec) {
  if (typeof spec !== 'string') return '';
  const trimmed = spec.trim();
  if (!trimmed || path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('.')) return '';
  if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/');
    if (slash < 0) return '';
    const versionAt = trimmed.indexOf('@', slash + 1);
    return versionAt < 0 ? trimmed : trimmed.slice(0, versionAt);
  }
  const versionAt = trimmed.indexOf('@');
  return versionAt <= 0 ? trimmed : trimmed.slice(0, versionAt);
}

function resolvePluginDirectory(spec, configDir) {
  if (typeof spec !== 'string' || !spec.trim()) return '';
  const trimmed = spec.trim();
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('.')) {
    return path.resolve(trimmed);
  }
  const name = packageNameFromSpec(trimmed);
  if (!name || name.includes('..')) return '';
  return path.join(configDir, 'plugins', 'node_modules', ...name.split('/'));
}

function readPluginList(file, fsImpl) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const rows = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
    return rows.map(row => ({ spec: typeof row === 'string' ? row : row?.spec })).filter(row => typeof row.spec === 'string');
  } catch { return null; }
}

function agentIdFromManifest(packageDir, manifest, fsImpl) {
  const declared = manifest?.magpie?.agent;
  if (typeof declared !== 'string' || !declared) return '';
  const agentFile = path.resolve(packageDir, declared);
  const root = path.resolve(packageDir);
  if (process.platform === 'win32'
    ? !agentFile.toLowerCase().startsWith(root.toLowerCase() + path.sep)
    : !agentFile.startsWith(root + path.sep)) return '';
  try {
    const stat = fsImpl.statSync(agentFile);
    if (!stat.isFile() || stat.size > MAX_PLUGIN_FILE_BYTES) return '';
    const text = fsImpl.readFileSync(agentFile, 'utf8');
    const match = /\bid\s*:\s*['"]([^'"]{1,80})['"]/.exec(text);
    return match ? match[1] : '';
  } catch { return ''; }
}

export function detectKimiAgentConflicts({ configDir, selfDir, fsImpl = fs } = {}) {
  if (typeof configDir !== 'string' || !configDir || typeof selfDir !== 'string' || !selfDir) {
    return { conflict: false, plugins: [], unavailable: true };
  }
  const loaded = readPluginList(path.join(configDir, 'plugin-loaded.json'), fsImpl)
    || readPluginList(path.join(configDir, 'plugins.json'), fsImpl);
  if (!loaded) return { conflict: false, plugins: [], unavailable: true };
  const plugins = [];
  for (const row of loaded) {
    const dir = resolvePluginDirectory(row.spec, configDir);
    if (!dir) continue;
    try {
      if (samePath(dir, selfDir)) continue;
      const manifestFile = path.join(dir, 'package.json');
      const manifest = JSON.parse(fsImpl.readFileSync(manifestFile, 'utf8').replace(/^\uFEFF/, ''));
      const name = typeof manifest?.name === 'string' ? manifest.name : '';
      const agentId = agentIdFromManifest(dir, manifest, fsImpl);
      const exactPackage = /^(?:@[^/]+\/)?kimi-desktop$/i.test(name);
      if (agentId !== AGENT_ID && !(exactPackage && !agentId)) continue;
      plugins.push({
        name: (name || row.spec).slice(0, 120),
        spec: row.spec.slice(0, 240),
        agentId: agentId || AGENT_ID,
      });
    } catch { /* An unreadable unrelated plugin cannot be identified as a conflict. */ }
  }
  return { conflict: plugins.length > 0, plugins };
}
