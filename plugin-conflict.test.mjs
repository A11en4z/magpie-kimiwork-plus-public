import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { detectKimiAgentConflicts } from './plugin-conflict.mjs';

async function writePlugin(root, name, agentId, { relative = name } = {}) {
  const dir = path.join(root, 'plugins', 'node_modules', ...name.split('/'));
  await mkdir(path.join(dir, relative), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name, version: '1.0.0', magpie: { agent: './agent.js' },
  }));
  await writeFile(path.join(dir, 'agent.js'), `export const agent = { id: '${agentId}', name: 'Fixture' };\n`);
  return dir;
}

test('detects another loaded plugin that claims the kimi-desktop agent identity', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'magpie-plugin-conflict-'));
  try {
    const configDir = path.join(root, 'magpie');
    await mkdir(configDir, { recursive: true });
    const selfDir = path.join(root, 'magpie-kimiwork-plus-public');
    await mkdir(selfDir, { recursive: true });
    await writePlugin(configDir, '@magpie-community/kimi-desktop', 'kimi-desktop');
    await writePlugin(configDir, 'other-plugin', 'other-agent');
    await writeFile(path.join(configDir, 'plugin-loaded.json'), JSON.stringify({
      plugins: [
        { spec: '@magpie-community/kimi-desktop@latest' },
        { spec: 'other-plugin@latest' },
        { spec: selfDir },
      ],
    }));
    const result = detectKimiAgentConflicts({ configDir, selfDir });
    expect(result.conflict).toBe(true);
    expect(result.plugins).toEqual([expect.objectContaining({
      name: '@magpie-community/kimi-desktop', agentId: 'kimi-desktop',
    })]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ignores the plugin itself and malformed or absent registries', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'magpie-plugin-self-'));
  try {
    const configDir = path.join(root, 'magpie');
    const selfDir = path.join(root, 'self');
    await mkdir(configDir, { recursive: true });
    await mkdir(selfDir, { recursive: true });
    await writeFile(path.join(selfDir, 'package.json'), JSON.stringify({
      name: 'magpie-kimiwork-plus-preview', version: '1.0.0', magpie: { agent: './agent.js' },
    }));
    await writeFile(path.join(selfDir, 'agent.js'), "export const agent = { id: 'kimi-desktop' };\n");
    await writeFile(path.join(configDir, 'plugin-loaded.json'), JSON.stringify({ plugins: [{ spec: selfDir }] }));
    expect(detectKimiAgentConflicts({ configDir, selfDir })).toEqual({ conflict: false, plugins: [] });
    expect(detectKimiAgentConflicts({ configDir: path.join(root, 'missing'), selfDir })).toEqual({
      conflict: false, plugins: [], unavailable: true,
    });
    await writeFile(path.join(configDir, 'plugin-loaded.json'), '{invalid');
    await writeFile(path.join(configDir, 'plugins.json'), JSON.stringify({ plugins: [{ spec: 42 }] }));
    expect(detectKimiAgentConflicts({ configDir, selfDir }).conflict).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
