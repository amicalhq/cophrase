// SPDX-License-Identifier: AGPL-3.0-only

// Workspace packages locate their migration folders with `new URL('<dir>', import.meta.url)`.
// Bundling moves the code, so this plugin copies each referenced directory next to the bundle
// (`.vite/build/url-dirs/<name>/…`) and rewrites the expression to point at the copy. The
// bundle is CommonJS, where `import.meta.url` does not exist, so the base is `__filename`.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';

export const URL_DIRS = 'url-dirs';

const BASE = '__cophraseBundleUrl';

const PATTERN = /new\s+URL\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((entry) => statSync(join(dir, entry)).isFile())
    .map((entry) => entry.split(sep).join('/'));
}

/** The nearest directory with a package.json and the package's name. */
function owningPackage(path: string): { dir: string; name: string } {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
      return { dir, name: name ?? 'package' };
    }
  }
  throw new Error(`No package.json above ${path}`);
}

/** `@cophrase/db` + `migrations/core` → `cophrase-db-migrations-core`. */
function directoryName(absolute: string): string {
  const { dir, name } = owningPackage(absolute);
  return [name, relative(dir, absolute)]
    .join('/')
    .replace(/^@/, '')
    .split(/[\\/]+/)
    .join('-');
}

export function urlDirectories(): Plugin {
  const directories = new Map<string, string>();
  return {
    name: 'cophrase:url-directories',
    enforce: 'pre',
    transform(code, id) {
      // Vite module ids use `/` on every platform, Windows included.
      if (id.includes('/node_modules/') || !code.includes('import.meta.url')) return;
      let changed = false;
      const result = code.replace(PATTERN, (match, _quote, target: string) => {
        const absolute = resolve(dirname(id), target);
        if (!existsSync(absolute) || !statSync(absolute).isDirectory()) return match;
        const name = directoryName(absolute);
        directories.set(absolute, name);
        this.addWatchFile(absolute);
        changed = true;
        return `new URL(${JSON.stringify(`./${URL_DIRS}/${name}/`)}, ${BASE}(__filename))`;
      });
      if (!changed) return undefined;
      return { code: `import { pathToFileURL as ${BASE} } from 'node:url';\n${result}`, map: null };
    },
    generateBundle() {
      for (const [absolute, name] of directories) {
        for (const file of listFiles(absolute)) {
          this.emitFile({
            type: 'asset',
            fileName: `${URL_DIRS}/${name}/${file}`,
            source: readFileSync(join(absolute, file)),
          });
        }
      }
    },
  };
}
