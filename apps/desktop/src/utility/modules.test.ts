// SPDX-License-Identifier: AGPL-3.0-only

// The built-in server's module list: with no options it is the platform module, the app's own
// modules and the desktop module; extra modules from `UtilityOptions.modules` join after the
// app's own, before the desktop module, built with the server's storage.
import { vendorAdapters } from '@cophrase/ai';
import { loadServerConfig } from '@cophrase/config';
import type { SecretCipher } from '@cophrase/mail';
import {
  BlobService,
  defineModule,
  FilesystemBlobStore,
  type ServerModule,
} from '@cophrase/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { utilityModules, type UtilityModulesInput } from './modules.ts';
import type { UtilityModuleContext } from './options.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const cipher: SecretCipher = {
  encrypt: () => Promise.reject(new Error('not used')),
  decrypt: () => Promise.reject(new Error('not used')),
};

function input(options?: UtilityModulesInput['options']): UtilityModulesInput {
  const root = mkdtempSync(join(tmpdir(), 'cophrase-modules-'));
  dirs.push(root);
  const dataDir = join(root, 'pglite');
  const blobStore = new FilesystemBlobStore({ root: join(root, 'blob-store') });
  return {
    dataDir,
    config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: dataDir }),
    cipher,
    blobStore,
    blobs: new BlobService({ store: blobStore }),
    aiAdapters: vendorAdapters(),
    secretsAvailable: true,
    ...(options ? { options } : {}),
  };
}

const ids = (modules: readonly ServerModule[]) => modules.map((module) => module.id);

describe('utilityModules', () => {
  it('without options: the platform module, the app’s own modules, then the desktop module', () => {
    const { modules, product } = utilityModules(input());
    expect(modules[0]!.id).toBe('platform');
    expect(modules.at(-1)!.id).toBe('desktop');
    expect(ids(modules.slice(1, -1))).toEqual(ids(product));
  });

  it('adds the options’ modules after the app’s own, built with the server’s storage', () => {
    const contexts: UtilityModuleContext[] = [];
    const reports = defineModule({ id: 'reports' });
    const built = input({
      modules: (context) => {
        contexts.push(context);
        return [reports];
      },
    });
    const { modules, product } = utilityModules(built);
    expect(ids(modules)).toEqual(['platform', ...ids(product), 'reports', 'desktop']);
    expect(ids(product)).not.toContain('reports');
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      dataDir: built.dataDir,
      blobStore: built.blobStore,
      blobs: built.blobs,
      config: built.config,
    });
  });
});
