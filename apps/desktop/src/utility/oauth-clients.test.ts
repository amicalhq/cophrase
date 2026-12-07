// SPDX-License-Identifier: AGPL-3.0-only

import { loadServerConfig } from '@cophrase/config';
import { createKeyCipher, linkingFromConfig } from '@cophrase/mail';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { builtInOAuthClients, type OAuthClientValues } from './oauth-clients.ts';

const fromEnv = {
  GOOGLE_DESKTOP_CLIENT_ID: 'env-id',
  GOOGLE_DESKTOP_CLIENT_SECRET: 'env-secret',
  MICROSOFT_DEFAULT_CLIENT_ID: 'env-microsoft',
};
const baked = {
  GOOGLE_DESKTOP_CLIENT_ID: 'baked-id',
  GOOGLE_DESKTOP_CLIENT_SECRET: 'baked-secret',
  MICROSOFT_DEFAULT_CLIENT_ID: 'baked-microsoft',
};
const unbaked = {
  GOOGLE_DESKTOP_CLIENT_ID: '',
  GOOGLE_DESKTOP_CLIENT_SECRET: '',
  MICROSOFT_DEFAULT_CLIENT_ID: '',
};
const none = {
  GOOGLE_DESKTOP_CLIENT_ID: undefined,
  GOOGLE_DESKTOP_CLIENT_SECRET: undefined,
  MICROSOFT_DEFAULT_CLIENT_ID: undefined,
};

describe('builtInOAuthClients', () => {
  it('takes the clients the environment names over the baked ones', () => {
    expect(builtInOAuthClients(fromEnv, baked)).toEqual(fromEnv);
  });

  it('uses the baked clients where the environment names none', () => {
    expect(builtInOAuthClients({}, baked)).toEqual(baked);
    expect(builtInOAuthClients(unbaked, baked)).toEqual(baked);
  });

  it('has no clients when neither names any', () => {
    expect(builtInOAuthClients({}, unbaked)).toEqual(none);
    expect(builtInOAuthClients(unbaked, {})).toEqual(none);
  });

  it('takes Google’s ID and secret from the same place', () => {
    // An ID from the environment never pairs with a baked secret.
    expect(builtInOAuthClients({ GOOGLE_DESKTOP_CLIENT_ID: 'env-id' }, baked)).toEqual({
      GOOGLE_DESKTOP_CLIENT_ID: 'env-id',
      GOOGLE_DESKTOP_CLIENT_SECRET: undefined,
      MICROSOFT_DEFAULT_CLIENT_ID: 'baked-microsoft',
    });
    // A secret alone is not a client.
    expect(builtInOAuthClients({ GOOGLE_DESKTOP_CLIENT_SECRET: 'env-secret' }, unbaked)).toEqual(
      none,
    );
    expect(
      builtInOAuthClients({ GOOGLE_DESKTOP_CLIENT_SECRET: 'env-secret' }, baked)
        .GOOGLE_DESKTOP_CLIENT_SECRET,
    ).toBe('baked-secret');
  });

  it('takes the Microsoft client separately from Google’s', () => {
    expect(builtInOAuthClients({ MICROSOFT_DEFAULT_CLIENT_ID: 'env-microsoft' }, baked)).toEqual({
      ...baked,
      MICROSOFT_DEFAULT_CLIENT_ID: 'env-microsoft',
    });
  });
});

// The server reports `mailLinking.builtIn.gmail` from `hasBuiltIn('gmail', 'desktop')`; without
// it, the app offers "Use your own Google app" as the way to connect Gmail.
describe('Gmail linking of a build', () => {
  /** Whether the embedded server has a Google client, configured as `modules.ts` does. */
  function builtInGoogle(env: OAuthClientValues, built: OAuthClientValues) {
    const config = loadServerConfig({ NODE_ENV: 'production', ...builtInOAuthClients(env, built) });
    const linking = linkingFromConfig(config, { cipher: createKeyCipher(randomBytes(32)) });
    return linking?.broker.clients.hasBuiltIn('gmail', 'desktop');
  }

  it('has no Google client of its own when built and started without one', () => {
    expect(builtInGoogle({}, unbaked)).toBe(false);
  });

  it('signs in with the baked Google client', () => {
    expect(builtInGoogle({}, baked)).toBe(true);
  });

  it('signs in with a Google client named at start', () => {
    expect(builtInGoogle(fromEnv, unbaked)).toBe(true);
  });
});
