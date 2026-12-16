import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { KimiAdapter } from './adapter.mjs';

test('fixed mode keeps ordinary Kimi flows while native mode pauses on conflicts and versions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'magpie-adapter-gates-'));
  try {
    const home = path.join(root, 'home');
    const appData = path.join(home, 'AppData', 'Roaming');
    const stateDir = path.join(home, '.config', 'magpie-kimi');
    const kimiDir = path.join(root, 'kimi-share');
    const configDir = path.join(home, '.config', 'magpie');
    const pluginDir = path.join(configDir, 'plugins', 'node_modules', '@magpie-community', 'kimi-desktop');
    await mkdir(pluginDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@magpie-community/kimi-desktop', magpie: { agent: './agent.js' },
    }));
    await writeFile(path.join(pluginDir, 'agent.js'), "export const agent = { id: 'kimi-desktop' };\n");
    await writeFile(path.join(configDir, 'plugin-loaded.json'), JSON.stringify({
      plugins: [{ spec: '@magpie-community/kimi-desktop@latest' }],
    }));

    const fixedWithConflict = new KimiAdapter({ home, stateDir, kimiDir, appData });
    let fixedBootstrapped = false;
    fixedWithConflict.bootstrap = () => { fixedBootstrapped = true; return false; };
    expect(fixedWithConflict.pluginConflict().conflict).toBe(true);
    await fixedWithConflict.tick();
    expect(fixedBootstrapped).toBe(true);
    expect(fixedWithConflict.status.code).not.toBe('native_menu_plugin_conflict');

    const nativeWithConflict = new KimiAdapter({ home, stateDir, kimiDir, appData, nativeMenuMode: true });
    let nativeBootstrapped = false;
    nativeWithConflict.bootstrap = () => { nativeBootstrapped = true; return false; };
    await nativeWithConflict.tick();
    expect(nativeBootstrapped).toBe(false);
    expect(nativeWithConflict.status.code).toBe('native_menu_plugin_conflict');

    await rm(path.join(configDir, 'plugin-loaded.json'));
    const logs = path.join(appData, 'kimi-desktop', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(logs, 'main.log'),
      '[SessionStart] {"schemaVersion":1,"app":{"version":"3.2.33","buildFlavor":"release"}}\n');
    await mkdir(path.join(root, 'daimon-bundle', 'release'), { recursive: true });
    await writeFile(path.join(root, 'daimon-bundle', 'release', 'manifest.json'),
      JSON.stringify({ releaseVersion: '2.0.0' }));

    const fixedIncompatible = new KimiAdapter({ home, stateDir, kimiDir, appData });
    let fixedIncompatibleBootstrapped = false;
    fixedIncompatible.bootstrap = () => { fixedIncompatibleBootstrapped = true; return false; };
    expect(fixedIncompatible.nativeMenuEnvironment().runtimeVersion).toBe('2.0.0');
    await fixedIncompatible.tick();
    expect(fixedIncompatibleBootstrapped).toBe(true);
    expect(fixedIncompatible.status.code).not.toBe('native_menu_kimi_incompatible');

    const nativeIncompatible = new KimiAdapter({
      home, stateDir, kimiDir, appData, nativeMenuMode: true,
    });
    let nativeIncompatibleBootstrapped = false;
    nativeIncompatible.bootstrap = () => { nativeIncompatibleBootstrapped = true; return false; };
    await nativeIncompatible.tick();
    expect(nativeIncompatibleBootstrapped).toBe(false);
    expect(nativeIncompatible.status.code).toBe('native_menu_kimi_incompatible');
    expect(nativeIncompatible.status.reason).toBe('kimi_runtime_version_unsupported');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('forwarding probe checks the dedicated model endpoint and its model set', async () => {
  let mode = 'ok', authorization = '';
  const server = http.createServer((req, res) => {
    authorization = req.headers.authorization || '';
    if (req.url !== '/v1/models') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: mode === 'mismatch'
      ? [{ id: 'vendor/other' }] : [{ id: 'group/a' }, { id: 'vendor/b' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const adapter = new KimiAdapter({ home: path.join(os.tmpdir(), 'magpie-adapter-forwarding') });
    adapter.nativeMenuMode = true;
    adapter.nativeMenuConfig = {
      enabled: true, apiKey: 'a'.repeat(64), modelIds: ['group/a', 'vendor/b'],
    };
    adapter.nativeMenuURL = `http://127.0.0.1:${server.address().port}/v1`;
    expect(await adapter.verifyNativeMenuForwarding()).toEqual({ ready: true, models: 2 });
    expect(authorization).toBe('Bearer ' + 'a'.repeat(64));
    mode = 'mismatch';
    expect((await adapter.verifyNativeMenuForwarding()).ready).toBe(false);
    adapter.nativeMenuConfig.modelIds = [];
    expect((await adapter.verifyNativeMenuForwarding()).ready).toBe(false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
