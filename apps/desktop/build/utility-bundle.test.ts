// SPDX-License-Identifier: AGPL-3.0-only

// The utility bundle must run away from node_modules: packaged apps only have the bundle (plus
// the PGlite externals). This bundles the sanitizer the way the utility build does, moves the
// output to an empty directory and runs it in a separate Node process.
import { execFile } from 'node:child_process';
import { builtinModules } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { jsdomAssets } from './jsdom-assets.ts';
import { utilityPlugins } from './utility-plugins.ts';

const run = promisify(execFile);

describe('utility bundle', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('runs the bundled sanitizer (jsdom) without its source files', async () => {
    const work = await mkdtemp(join(tmpdir(), 'cophrase-bundle-'));
    dirs.push(work);
    const entry = join(import.meta.dirname, 'fixtures', 'sanitize-entry.ts');
    const outDir = join(work, 'out');
    await build({
      configFile: false,
      logLevel: 'silent',
      root: import.meta.dirname,
      // The utility build's own plugins, so this test cannot drift from it.
      plugins: utilityPlugins(),
      // As Electron Forge builds the utility: a CommonJS library bundle for Node.
      resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
      build: {
        lib: { entry, formats: ['cjs'], fileName: () => 'entry.cjs' },
        outDir,
        emptyOutDir: true,
        minify: false,
        rollupOptions: {
          external: [
            'electron',
            ...builtinModules,
            ...builtinModules.map((name) => `node:${name}`),
          ],
        },
      },
    });
    const runner = join(work, 'run.cjs');
    await writeFile(
      runner,
      `const { check } = require(${JSON.stringify(join(outDir, 'entry.cjs'))});\nprocess.stdout.write(check());\n`,
    );
    const { stdout } = await run(process.execPath, [runner], { cwd: work });
    expect(stdout).toContain('<b>bold</b>');
    expect(stdout).not.toContain('onerror');
  }, 120_000);

  it('fails the build when the bundle still loads a jsdom asset from disk', async () => {
    const work = await mkdtemp(join(tmpdir(), 'cophrase-bundle-'));
    dirs.push(work);
    // As jsdom's own line would stay if its rewrite did not run.
    const entry = join(work, 'entry.js');
    await writeFile(entry, `export const sheet = '../../../browser/default-stylesheet.css';\n`);
    await expect(
      build({
        configFile: false,
        logLevel: 'silent',
        root: work,
        plugins: [jsdomAssets()],
        build: {
          lib: { entry, formats: ['cjs'], fileName: () => 'entry.cjs' },
          outDir: join(work, 'out'),
          minify: false,
        },
      }),
    ).rejects.toThrow('the bundle still loads default-stylesheet.css from disk');
  }, 120_000);
});
