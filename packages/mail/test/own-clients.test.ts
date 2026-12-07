// SPDX-License-Identifier: AGPL-3.0-only

// The `mailLinking` capability: which built-in OAuth client counts per deployment, and where a
// person may save their own.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createKeyCipher } from '../src/broker/secrets.ts';
import { createSelfBroker } from '../src/broker/self-broker.ts';
import { mailLinkingCapability } from '../src/linking/own-clients.ts';
import { OAuthClientResolver, type BuiltInClients } from '../src/oauth/clients.ts';

function linking(builtIn: BuiltInClients) {
  const cipher = createKeyCipher(randomBytes(32));
  return {
    broker: createSelfBroker({ cipher, clients: new OAuthClientResolver({ builtIn, cipher }) }),
  };
}

describe('mailLinking capability', () => {
  it('an embedded server without a Google desktop client links Gmail with own clients only', () => {
    // The web-application client does not count: an embedded server signs in through a loopback
    // redirect.
    const options = linking({ 'google-web': { clientId: 'web' }, microsoft: { clientId: 'ms' } });
    expect(mailLinkingCapability(options, 'embedded')).toEqual({
      version: 1,
      builtIn: { gmail: false, microsoft: true },
      ownClients: true,
    });
  });

  it('an embedded server with a Google desktop client still takes own clients', () => {
    const options = linking({ 'google-desktop': { clientId: 'desktop' } });
    expect(mailLinkingCapability(options, 'embedded')).toEqual({
      version: 1,
      builtIn: { gmail: true, microsoft: false },
      ownClients: true,
    });
  });

  it('a server outside the app reports its web-application clients and no own clients', () => {
    const options = linking({ 'google-desktop': { clientId: 'desktop' } });
    expect(mailLinkingCapability(options, 'remote')).toEqual({
      version: 1,
      builtIn: { gmail: false, microsoft: false },
      ownClients: false,
    });
    expect(
      mailLinkingCapability(linking({ 'google-web': { clientId: 'web' } }), 'remote').builtIn.gmail,
    ).toBe(true);
  });
});
