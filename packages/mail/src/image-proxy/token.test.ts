// SPDX-License-Identifier: AGPL-3.0-only

import { IMAGE_PROXY_TOKEN_TTL_HOURS, parseImageProxyToken } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  imageProxyExpiry,
  imageProxyKey,
  mintImageProxyToken,
  verifyImageProxyToken,
} from './token.ts';

const KEY = randomBytes(32);
const USER = newId('usr');
const OTHER = newId('usr');
const URL_A = 'https://images.example.com/a.png?x=1&y=2';
const NOW = 1_800_000_000;
const TTL = IMAGE_PROXY_TOKEN_TTL_HOURS * 3600;

const mint = (overrides: { userId?: typeof USER; expiresAt?: number; url?: string } = {}) =>
  mintImageProxyToken(KEY, {
    userId: overrides.userId ?? USER,
    expiresAt: overrides.expiresAt ?? imageProxyExpiry(NOW),
    url: overrides.url ?? URL_A,
  });

describe('image proxy tokens', () => {
  it('verifies a token for its user and URL', () => {
    expect(verifyImageProxyToken(KEY, mint(), URL_A, NOW)).toEqual({
      ok: true,
      userId: USER,
      expiresAt: imageProxyExpiry(NOW),
    });
  });

  it('expires 24 to 25 hours after minting, on the hour', () => {
    const expiry = imageProxyExpiry(NOW);
    expect(expiry % 3600).toBe(0);
    expect(expiry - NOW).toBeGreaterThan(TTL);
    expect(expiry - NOW).toBeLessThanOrEqual(TTL + 3600);
    expect(verifyImageProxyToken(KEY, mint(), URL_A, expiry - 1).ok).toBe(true);
    expect(verifyImageProxyToken(KEY, mint(), URL_A, expiry)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('refuses missing and malformed tokens', () => {
    for (const token of ['', 'v1', 'v2.x.1.y', `v1.${USER}.abc.${'a'.repeat(43)}`]) {
      expect(verifyImageProxyToken(KEY, token, URL_A, NOW)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it("refuses another user's token with the user swapped in", () => {
    const parts = parseImageProxyToken(mint())!;
    const forged = `v1.${OTHER}.${parts.expiresAt}.${parts.mac}`;
    expect(verifyImageProxyToken(KEY, forged, URL_A, NOW)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('refuses tampered URLs, expiries and MACs, and other keys', () => {
    const token = mint();
    const parts = parseImageProxyToken(token)!;
    expect(verifyImageProxyToken(KEY, token, `${URL_A}&z=3`, NOW).ok).toBe(false);
    expect(verifyImageProxyToken(KEY, token, 'https://images.example.com/b.png', NOW).ok).toBe(
      false,
    );
    const later = `v1.${USER}.${parts.expiresAt + 3600}.${parts.mac}`;
    expect(verifyImageProxyToken(KEY, later, URL_A, NOW).ok).toBe(false);
    const flipped = parts.mac.startsWith('A') ? `B${parts.mac.slice(1)}` : `A${parts.mac.slice(1)}`;
    expect(
      verifyImageProxyToken(KEY, `v1.${USER}.${parts.expiresAt}.${flipped}`, URL_A, NOW).ok,
    ).toBe(false);
    expect(verifyImageProxyToken(randomBytes(32), token, URL_A, NOW).ok).toBe(false);
  });

  it('refuses a valid MAC whose expiry is beyond what the server mints', () => {
    const far = mint({ expiresAt: NOW + 30 * 24 * 3600 });
    expect(verifyImageProxyToken(KEY, far, URL_A, NOW)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('decodes only 32-byte keys', () => {
    expect(imageProxyKey(KEY.toString('base64')).equals(KEY)).toBe(true);
    expect(() => imageProxyKey(randomBytes(16).toString('base64'))).toThrow();
  });
});
