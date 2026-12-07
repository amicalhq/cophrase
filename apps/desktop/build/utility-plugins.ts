// SPDX-License-Identifier: AGPL-3.0-only

// Vite plugins of the utility-process build, shared with the bundle test.
import type { Plugin } from 'vite';
import { createRequireJson, jsdomAssets } from './jsdom-assets.ts';
import { urlDirectories } from './url-directories.ts';

export function utilityPlugins(): Plugin[] {
  return [urlDirectories(), jsdomAssets(), createRequireJson()];
}
