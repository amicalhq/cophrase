// SPDX-License-Identifier: AGPL-3.0-only

// The `avatars` capability: the lookup endpoint is reported only where each user's choice of
// where lookups go is followed (`avatars.userUpstream`) and an upstream is configured.
import { describe, expect, it } from 'vitest';
import { composeCapabilities, type ComposeDeps } from '../compose.ts';
import type { MailModuleOptions } from '../options.ts';
import type { AvatarUpstream, PublicAvatarLookup } from './source.ts';

const lookup = (upstream: AvatarUpstream): PublicAvatarLookup => ({
  lookup: () => Promise.resolve({ status: 'none' }),
  organizationalDomain: (domain) => domain,
  isConsumerMailDomain: () => false,
  publicImageBase: '/v1/public/avatars/i/',
  upstream,
});

const avatarsOf = (avatars: MailModuleOptions['avatars']) =>
  composeCapabilities({ options: { avatars } } as unknown as ComposeDeps, 'embedded').avatars;

const remote: AvatarUpstream = { mode: 'remote', url: 'https://lookup.example.org' };

describe('the avatars capability', () => {
  it('reports the lookup endpoint where the user chooses where lookups go', () => {
    expect(avatarsOf({ public: lookup(remote), userUpstream: true })).toEqual({
      version: 1,
      publicImageBase: '/v1/public/avatars/i/',
      lookupUpstream: 'https://lookup.example.org',
    });
  });

  it('reports none without an upstream or without the choice', () => {
    for (const avatars of [
      { public: lookup({ mode: 'self' }), userUpstream: true },
      { public: lookup(remote) },
      { userUpstream: true },
    ]) {
      expect(avatarsOf(avatars)).not.toHaveProperty('lookupUpstream');
    }
  });
});
