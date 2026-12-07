// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  createMainViteConfig,
  createPreloadViteConfig,
  createRendererViteConfig,
  createUtilityViteConfig,
} from './index.ts';
import { oauthClientDefines } from './oauth-defines.ts';

const env = {
  GOOGLE_DESKTOP_CLIENT_ID: 'test-id.apps.googleusercontent.example',
  GOOGLE_DESKTOP_CLIENT_SECRET: 'test-secret',
  MICROSOFT_DEFAULT_CLIENT_ID: 'test-microsoft-id',
};

const empty = {
  COPHRASE_GOOGLE_DESKTOP_CLIENT_ID: '""',
  COPHRASE_GOOGLE_DESKTOP_CLIENT_SECRET: '""',
  COPHRASE_MICROSOFT_DEFAULT_CLIENT_ID: '""',
};

describe('oauthClientDefines', () => {
  it('bakes the clients the build environment names', () => {
    expect(oauthClientDefines(env, { e2e: false })).toEqual({
      COPHRASE_GOOGLE_DESKTOP_CLIENT_ID: '"test-id.apps.googleusercontent.example"',
      COPHRASE_GOOGLE_DESKTOP_CLIENT_SECRET: '"test-secret"',
      COPHRASE_MICROSOFT_DEFAULT_CLIENT_ID: '"test-microsoft-id"',
    });
  });

  it('bakes empty strings for unset variables', () => {
    expect(oauthClientDefines({}, { e2e: false })).toEqual(empty);
    expect(oauthClientDefines({ GOOGLE_DESKTOP_CLIENT_ID: 'only-id' }, { e2e: false })).toEqual({
      ...empty,
      COPHRASE_GOOGLE_DESKTOP_CLIENT_ID: '"only-id"',
    });
  });

  it('bakes nothing into a build for end-to-end tests', () => {
    expect(oauthClientDefines(env, { e2e: true })).toEqual(empty);
  });
});

describe('where the clients are baked', () => {
  it('into the utility bundle only, never the main process, preload or renderer', () => {
    const utility = createUtilityViteConfig().define ?? {};
    const others = [createMainViteConfig(), createPreloadViteConfig(), createRendererViteConfig()];
    for (const name of Object.keys(empty)) {
      expect(utility).toHaveProperty(name);
      for (const config of others) expect(config.define ?? {}).not.toHaveProperty(name);
    }
  });
});
