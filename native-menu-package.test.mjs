import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  await readFile(path.join(packageDirectory, 'package.json'), 'utf8'),
);

function packageFile(relativePath) {
  assert.equal(typeof relativePath, 'string');
  assert.notEqual(relativePath.trim(), '');
  return path.resolve(packageDirectory, relativePath);
}

function assertSingleLine(value, maximumBytes, label) {
  assert.equal(typeof value, 'string', `${label} must be a string`);
  assert.notEqual(value.trim(), '', `${label} must not be empty`);
  assert.doesNotMatch(value, /[\r\n]/, `${label} must be one line`);
  assert.ok(
    Buffer.byteLength(value, 'utf8') <= maximumBytes,
    `${label} must be at most ${maximumBytes} bytes`,
  );
}

function isCoveredByPackageFiles(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/');
  return manifest.files.some(entry =>
    normalized === entry || normalized.startsWith(`${entry}/`));
}

async function collectManifestArtifacts() {
  const files = new Set(['package.json', 'README.md', 'LICENSE']);
  const visit = async relativePath => {
    const absolutePath = packageFile(relativePath);
    const info = await stat(absolutePath);
    if (info.isFile()) {
      files.add(relativePath.replaceAll('\\', '/'));
      return;
    }
    assert.equal(info.isDirectory(), true, `${relativePath} must be a file or directory`);
    const entries = await readdir(absolutePath, { withFileTypes: true });
    for (const entry of entries) {
      await visit(path.posix.join(relativePath, entry.name));
    }
  };
  for (const entry of manifest.files) await visit(entry);
  return [...files].sort();
}

test('package entry files and page service match the manifest', async () => {
  assert.equal(manifest.version, '0.1.8-native-menu.18');

  const files = {
    main: packageFile(manifest.main),
    agent: packageFile(manifest.magpie.agent),
    page: packageFile(manifest.magpie.page.file),
  };
  await Promise.all(Object.values(files).map(async file => {
    assert.equal((await stat(file)).isFile(), true, `${file} must be a file`);
  }));

  assert.deepEqual(manifest.magpie.page.service, {
    port: 3491,
    option: 'settingsPort',
  });
  assert.equal(
    manifest.magpie.options[manifest.magpie.page.service.option],
    manifest.magpie.page.service.port,
  );
  assert.deepEqual(manifest.repository, {
    type: 'git',
    url: 'git+https://github.com/A11en4z/magpie-kimiwork-plus-public.git',
  });
});

test('package artifact inventory contains only the expected files', async () => {
  const expected = [
    'COMPATIBILITY.md',
    'LICENSE',
    'README.md',
    'TECHNICAL.md',
    'adapter.mjs',
    'agent-profiles.mjs',
    'agent-routing.mjs',
    'catalog.mjs',
    'context-budget.mjs',
    'index.mjs',
    'kimi-compatibility.mjs',
    'kimi-desktop.agent.js',
    'library.mjs',
    'model-options.mjs',
    'model-pool-config.mjs',
    'native-menu-bridge.mjs',
    'native-menu-bundled.mjs',
    'native-menu-catalog.mjs',
    'native-menu-companion.mjs',
    'native-menu-controller.mjs',
    'native-menu-handoff.mjs',
    'native-menu-legacy.mjs',
    'native-menu-supervisor.mjs',
    'package.json',
    'page/boot.js',
    'page/index.html',
    'plugin-conflict.mjs',
    'primary-model.mjs',
    'proc.mjs',
    'role-plugin-state.mjs',
    'rpc.mjs',
    'runtime-family.mjs',
    'secondary-config.mjs',
    'settings.html',
    'settings.mjs',
    'vendor/kimiwork-plus/1.1.24/windows-amd64/LICENSE',
    'vendor/kimiwork-plus/1.1.24/windows-amd64/THIRD_PARTY_NOTICES.txt',
    'vendor/kimiwork-plus/1.1.24/windows-amd64/gateway-daemon.exe',
    'vendor/kimiwork-plus/README.md',
  ].sort();

  assert.deepEqual(await collectManifestArtifacts(), expected);
  assert.equal(expected.filter(file => /\.(?:mjs|js)$/.test(file)).length, 28);
});

test('every static relative import from the runtime entry is included in the package files', async () => {
  const queue = [packageFile(manifest.main), packageFile(manifest.magpie.agent)];
  const visited = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const relative = path.relative(packageDirectory, file).replaceAll('\\', '/');
    assert.equal(isCoveredByPackageFiles(relative), true,
      `${relative} must be covered by package.json files`);
    assert.equal((await stat(file)).isFile(), true, `${relative} must be a file`);
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(
      /(?:import\s+(?:[^'"]+?\s+from\s+)?|export\s+(?:[^'"]+?\s+from\s+)?)['"](\.[^'"]+)['"]/g,
    )) {
      const target = path.resolve(path.dirname(file), match[1]);
      assert.equal(
        target === packageDirectory || target.startsWith(packageDirectory + path.sep),
        true,
        `${relative} must not import outside the package`,
      );
      queue.push(target);
    }
  }
  assert.ok(visited.size > 10);
});

test('the default entry exports only its default handler', async () => {
  const entry = await import(pathToFileURL(packageFile(manifest.main)).href);

  assert.deepEqual(Object.keys(entry), ['default']);
  assert.equal(typeof entry.default, 'function');
});

test('the Agent descriptor uses a single User-Agent token that names its id', async () => {
  const { agent } = await import(pathToFileURL(packageFile(manifest.magpie.agent)).href);

  assert.equal(agent.id, 'kimi-desktop');
  assert.deepEqual(agent.ua, ['kimi-desktop']);
});

test('plugin name and localized summaries stay within manifest limits', () => {
  assertSingleLine(manifest.magpie.name, 80, 'magpie.name');

  assert.deepEqual(
    Object.keys(manifest.magpie.summary).sort(),
    ['en', 'zh'],
  );
  assertSingleLine(manifest.magpie.summary.zh, 300, 'magpie.summary.zh');
  assertSingleLine(manifest.magpie.summary.en, 300, 'magpie.summary.en');
  assert.equal(manifest.magpie.page.titles.zh, 'Kimi Work 模型');
  assert.equal(typeof manifest.magpie.icon, 'string');
  assert.match(manifest.magpie.icon, /^data:image\/png;base64,/);
  assert.ok(Buffer.byteLength(manifest.magpie.icon, 'utf8') <= 1024 * 1024);
});

test('the bundled Windows daemon and its notices are pinned to the reviewed bytes', async () => {
  const root = packageFile('vendor/kimiwork-plus/1.1.24/windows-amd64');
  const binary = path.join(root, 'gateway-daemon.exe');
  const bytes = await readFile(binary);

  assert.equal(bytes.length, 24_016_896);
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    '9a09ef452bb61aa2cc2687f23a7f9b69fc9a3e10f6d5a25792400eb67f7ffc05',
  );
  await Promise.all(['LICENSE', 'THIRD_PARTY_NOTICES.txt'].map(async name => {
    assert.equal((await stat(path.join(root, name))).isFile(), true, `${name} must be a file`);
  }));
});
