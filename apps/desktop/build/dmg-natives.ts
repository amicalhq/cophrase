// SPDX-License-Identifier: AGPL-3.0-only

// The DMG maker (appdmg) loads two native addons, macos-alias (`build/Release/volume.node`) and
// fs-xattr. pnpm builds them on install where `onlyBuiltDependencies` allows it, but an install
// made before that (or with scripts off) leaves them uncompiled and `make` fails late. Before
// the makers run, each one missing its `.node` file is compiled with node-gyp.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ADDONS = ['macos-alias', 'fs-xattr'] as const;

/** The packages from the DMG maker down to appdmg, each resolved from the one before. */
const CHAIN = ['@electron-forge/maker-dmg', 'electron-installer-dmg', 'appdmg'] as const;

/** The package directory holding `entry` (a resolved file): the nearest one named `name`. */
function packageDirOf(entry: string, name: string): string {
  let dir = dirname(entry);
  while (dir !== dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (
      existsSync(manifest) &&
      (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name === name
    )
      return dir;
    dir = dirname(dir);
  }
  throw new Error(`No package directory for ${name} above ${entry}`);
}

/** The directory of `name` as appdmg (under the DMG maker) resolves it. Throws if not found. */
function addonDir(projectDir: string, name: string): string {
  let dir = projectDir;
  for (const next of [...CHAIN, name]) {
    const entry = createRequire(join(dir, 'package.json')).resolve(next);
    dir = realpathSync(packageDirOf(entry, next));
  }
  return dir;
}

/** Whether the addon in `dir` has a compiled `.node` file. */
export function addonBuilt(dir: string): boolean {
  const release = join(dir, 'build', 'Release');
  return existsSync(release) && readdirSync(release).some((file) => file.endsWith('.node'));
}

/** node-gyp: the one pnpm or npm names, else the one bundled with npm next to this Node. */
function nodeGyp(): string {
  const named = process.env.npm_config_node_gyp;
  if (named && existsSync(named)) return named;
  const bundled = join(
    dirname(process.execPath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'node_modules',
    'node-gyp',
    'bin',
    'node-gyp.js',
  );
  if (existsSync(bundled)) return bundled;
  throw new Error('node-gyp not found: install npm, or set npm_config_node_gyp');
}

/** Compiles the DMG maker's native addons that aren't yet (macOS only). Bounded per addon. */
export async function ensureDmgNatives(projectDir: string, platform = process.platform) {
  if (platform !== 'darwin') return;
  for (const name of ADDONS) {
    const dir = addonDir(projectDir, name);
    if (addonBuilt(dir)) continue;
    await run(process.execPath, [nodeGyp(), 'rebuild'], { cwd: dir, timeout: 300_000 });
    if (!addonBuilt(dir)) throw new Error(`${name} did not build in ${dir}`);
  }
}
