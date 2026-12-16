import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '1.1.24';
const BUILD_ID = '1.1.24-9d83201';
const SHA256 = '9a09ef452bb61aa2cc2687f23a7f9b69fc9a3e10f6d5a25792400eb67f7ffc05';
const BINARY_NAME = 'gateway-daemon.exe';
const SIZE = 24_016_896;
const PAYLOAD = fileURLToPath(new URL(
  `./vendor/kimiwork-plus/${VERSION}/windows-amd64/${BINARY_NAME}`, import.meta.url,
));

const fail = code => Object.assign(new Error(code), { code });

async function readVerifiedBinary(file) {
  const info = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size !== SIZE) {
    throw fail('native_menu_bundled_binary_invalid');
  }
  const content = await fs.readFile(file);
  if (createHash('sha256').update(content).digest('hex') !== SHA256) {
    throw fail('native_menu_bundled_binary_invalid');
  }
  return content;
}

async function ensureDirectory(directory) {
  await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail('native_menu_bundled_path_invalid');
}

export function createBundledNativeMenuDaemon({
  stateDir, platform = process.platform, arch = process.arch,
} = {}) {
  const root = path.join(stateDir, 'native-menu-runtime');
  const binaryDir = path.join(root, VERSION);
  const binary = path.join(binaryDir, BINARY_NAME);
  const runtimeState = path.join(root, 'state');

  async function prepare() {
    if (platform !== 'win32' || arch !== 'x64') throw fail('native_menu_bundled_platform_unsupported');
    await ensureDirectory(root);
    await ensureDirectory(binaryDir);
    await ensureDirectory(runtimeState);
    if (!await readVerifiedBinary(binary)) {
      const payload = await readVerifiedBinary(PAYLOAD);
      if (!payload) throw fail('native_menu_bundled_binary_missing');
      const temp = path.join(binaryDir, `${BINARY_NAME}.${randomBytes(8).toString('hex')}.tmp`);
      try {
        await fs.writeFile(temp, payload, { flag: 'wx', mode: 0o700 });
        // Publish a complete image without replacing a file another host may be using.
        await fs.link(temp, binary).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
      if (!await readVerifiedBinary(binary)) throw fail('native_menu_bundled_binary_missing');
    }
    return { binary, root: binaryDir, stateDir: runtimeState, buildId: BUILD_ID, bundled: true };
  }

  return { stateDir: runtimeState, prepare };
}
