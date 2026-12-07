// SPDX-License-Identifier: AGPL-3.0-only

// jsdom (used by the HTML sanitizer) reads files next to its own sources: the default
// stylesheet at module load and the synchronous-XHR worker path. Bundling moves the code, so
// this plugin inlines the stylesheet and replaces the worker path (the sanitizer never makes a
// synchronous XHR). The build fails if jsdom changes these lines, rather than the packaged app
// failing at startup.
import { readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';

const STYLESHEET =
  /fs\.readFileSync\(\s*path\.resolve\(__dirname,\s*"\.\.\/\.\.\/\.\.\/browser\/default-stylesheet\.css"\),\s*\{\s*encoding:\s*"utf-8"\s*\}\s*\)/;
const SYNC_WORKER = /require\.resolve\("\.\/xhr-sync-worker\.js"\)/;

export function jsdomAssets(): Plugin {
  let seen = 0;
  return {
    name: 'cophrase:jsdom-assets',
    enforce: 'pre',
    buildStart() {
      seen = 0;
    },
    transform(code, id) {
      if (!id.includes(`${sep}jsdom${sep}lib${sep}`)) return undefined;
      if (id.endsWith(`${sep}computed-style.js`)) {
        if (!STYLESHEET.test(code)) throw new Error('jsdom default stylesheet load changed');
        const css = readFileSync(
          resolve(dirname(id), '../../../browser/default-stylesheet.css'),
          'utf8',
        );
        seen += 1;
        return code.replace(STYLESHEET, JSON.stringify(css));
      }
      if (id.endsWith(`${sep}XMLHttpRequest-impl.js`)) {
        if (!SYNC_WORKER.test(code)) throw new Error('jsdom sync XHR worker path changed');
        seen += 1;
        return code.replace(SYNC_WORKER, JSON.stringify('xhr-sync-worker-unavailable.js'));
      }
      return undefined;
    },
    buildEnd(error) {
      if (!error && seen > 0 && seen < 2) throw new Error('jsdom assets: expected both rewrites');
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
      if (!id.includes(`${sep}node_modules${sep}`) || !CREATE_REQUIRE.test(code)) return undefined;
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
