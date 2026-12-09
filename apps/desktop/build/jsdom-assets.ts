// SPDX-License-Identifier: AGPL-3.0-only

// jsdom (used by the HTML sanitizer) reads files next to its own sources: the default
// stylesheet at module load and the synchronous-XHR worker path. Bundling moves the code, so
// this plugin inlines the stylesheet and replaces the worker path (the sanitizer never makes a
// synchronous XHR). The build fails if jsdom changes these lines or a rewrite does not run,
// rather than the packaged app failing at startup.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Plugin } from 'vite';

const STYLESHEET =
  /fs\.readFileSync\(\s*path\.resolve\(__dirname,\s*"\.\.\/\.\.\/\.\.\/browser\/default-stylesheet\.css"\),\s*\{\s*encoding:\s*"utf-8"\s*\}\s*\)/;
const SYNC_WORKER = /require\.resolve\("\.\/xhr-sync-worker\.js"\)/;

/** File names a rewritten bundle no longer holds. */
const ASSETS = ['default-stylesheet.css', 'xhr-sync-worker.js'];

export function jsdomAssets(): Plugin {
  return {
    name: 'cophrase:jsdom-assets',
    enforce: 'pre',
    transform(code, id) {
      // Vite module ids use `/` on every platform, Windows included.
      if (!id.includes('/jsdom/lib/')) return undefined;
      if (id.endsWith('/computed-style.js')) {
        if (!STYLESHEET.test(code)) throw new Error('jsdom default stylesheet load changed');
        const css = readFileSync(
          resolve(dirname(id), '../../../browser/default-stylesheet.css'),
          'utf8',
        );
        return code.replace(STYLESHEET, JSON.stringify(css));
      }
      if (id.endsWith('/XMLHttpRequest-impl.js')) {
        if (!SYNC_WORKER.test(code)) throw new Error('jsdom sync XHR worker path changed');
        return code.replace(SYNC_WORKER, JSON.stringify('xhr-sync-worker-unavailable.js'));
      }
      return undefined;
    },
    // A rewrite that did not run (jsdom moved the file, or its module id did not match) leaves
    // the file name in the output.
    renderChunk(code) {
      const left = ASSETS.find((asset) => code.includes(asset));
      if (left) throw new Error(`jsdom assets: the bundle still loads ${left} from disk`);
      return null;
    },
  };
}

const CREATE_REQUIRE = /createRequire\(\s*import\.meta\.url\s*\)/;
const REQUIRE_JSON = /\brequire\(\s*(['"])([^'"]+\.json)\1\s*\)/g;

/**
 * ES modules that load JSON with `createRequire(import.meta.url)` (css-tree loads its syntax
 * data this way) break once bundled: the paths are relative to the original file. This turns
 * each literal `require('….json')` into a static JSON import that the bundle inlines, and
 * points the remaining `createRequire` at the bundle file.
 */
export function createRequireJson(): Plugin {
  return {
    name: 'cophrase:create-require-json',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('/node_modules/') || !CREATE_REQUIRE.test(code)) return undefined;
      const imports: string[] = [];
      const result = code.replace(REQUIRE_JSON, (_match, _quote, specifier: string) => {
        const name = `__cophraseJson${imports.length}`;
        imports.push(`import ${name} from ${JSON.stringify(specifier)};`);
        return name;
      });
      // The bundle is CommonJS, where `import.meta.url` is undefined; any require left over
      // resolves from the bundle.
      const rest = result.replace(CREATE_REQUIRE, 'createRequire(__filename)');
      return `${imports.join('\n')}\n${rest}`;
    },
  };
}
