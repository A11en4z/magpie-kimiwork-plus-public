import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseKimiVersion, evaluateKimiCompatibility, readKimiDesktopVersion, readKimiRuntimeVersion,
} from './kimi-compatibility.mjs';

test('parses four-part Kimi desktop versions by their three-part base', () => {
  expect(parseKimiVersion('3.2.33.50')).toEqual({
    major: 3, minor: 2, patch: 33, build: 50, normalized: '3.2.33',
  });
  expect(parseKimiVersion('v3.2.30')).toEqual({
    major: 3, minor: 2, patch: 30, build: null, normalized: '3.2.30',
  });
  expect(parseKimiVersion('unknown')).toBeNull();
  expect(parseKimiVersion('')).toBeNull();
});

test('verified Kimi desktop versions allow writes while older ones are blocked', () => {
  expect(evaluateKimiCompatibility({ version: '3.2.33.50', runtimeVersion: '1.0.22' }))
    .toMatchObject({ state: 'supported', reason: '', allowWrites: true, desktopVersion: '3.2.33.50' });
  expect(evaluateKimiCompatibility({ version: '3.2.30', runtimeVersion: '1.0.22' }))
    .toMatchObject({ state: 'supported', allowWrites: true });
  expect(evaluateKimiCompatibility({ version: '3.2.29', runtimeVersion: '1.0.22' }))
    .toMatchObject({ state: 'unverified', reason: 'kimi_version_unverified', allowWrites: true });
  expect(evaluateKimiCompatibility({ version: '3.2.29', probeFailed: true }))
    .toMatchObject({ state: 'incompatible', reason: 'kimi_runtime_unverified', allowWrites: false });
  expect(evaluateKimiCompatibility({ version: '3.2.33', runtimeVersion: '2.0.0' }))
    .toMatchObject({ state: 'incompatible', reason: 'kimi_runtime_version_unsupported', allowWrites: false });
});

test('unknown or newer Kimi desktop versions require runtime verification and pause after a probe failure', () => {
  expect(evaluateKimiCompatibility({ version: '3.2.40' }))
    .toMatchObject({ state: 'unverified', reason: 'kimi_version_unverified', allowWrites: true });
  expect(evaluateKimiCompatibility({ version: '3.2.40', runtimeVerified: true }))
    .toMatchObject({ state: 'verified_runtime', reason: '', allowWrites: true });
  expect(evaluateKimiCompatibility({ version: '3.2.40', probeFailed: true }))
    .toMatchObject({ state: 'incompatible', reason: 'kimi_runtime_unverified', allowWrites: false });
  expect(evaluateKimiCompatibility({ version: '' }))
    .toMatchObject({ state: 'unverified', reason: 'kimi_version_unavailable', allowWrites: true });
  expect(evaluateKimiCompatibility({ version: '', probeFailed: true }))
    .toMatchObject({ state: 'incompatible', reason: 'kimi_runtime_unverified', allowWrites: false });
});

test('reads the latest desktop version from the Kimi log tail and the bundled runtime manifest', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'magpie-kimi-compat-'));
  try {
    const appData = path.join(root, 'Roaming');
    const logs = path.join(appData, 'kimi-desktop', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(logs, 'main.log'), [
      '[SessionStart] {"app":{"version":"3.2.30","buildFlavor":"release"}}',
      'other line',
      '[SessionStart] {"app":{"version":"3.2.33","buildFlavor":"release"}}',
      'x'.repeat(300 * 1024),
      '[SessionStart] {"app":{"version":"3.2.32","buildFlavor":"release"}}',
      'recent shutdown line',
    ].join('\n'));
    const shareDir = path.join(root, 'KimiData', 'daimon-share');
    await mkdir(path.join(root, 'KimiData', 'daimon-bundle', 'release'), { recursive: true });
    await writeFile(path.join(root, 'KimiData', 'daimon-bundle', 'release', 'manifest.json'),
      JSON.stringify({ schemaVersion: 2, releaseVersion: '1.0.22' }));
    expect(readKimiDesktopVersion({ appData, home: root })).toBe('3.2.32');
    expect(readKimiRuntimeVersion({ kimiDir: shareDir })).toBe('1.0.22');
    expect(readKimiRuntimeVersion({ kimiDir: path.join(shareDir, 'daimon') })).toBe('1.0.22');
    expect(readKimiDesktopVersion({ appData: path.join(root, 'missing'), home: root })).toBe('');
    expect(readKimiRuntimeVersion({ kimiDir: path.join(root, 'missing') })).toBe('');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
