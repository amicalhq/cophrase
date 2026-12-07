// SPDX-License-Identifier: AGPL-3.0-only

// Minting and checking image proxy tokens (the format is @cophrase/contracts' image-proxy.ts):
// HMAC-SHA256 under the server's image proxy key over the user, the expiry and the URL.
import {
  IMAGE_PROXY_TOKEN_TTL_HOURS,
  formatImageProxyToken,
  imageProxyMacInput,
  parseImageProxyToken,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { createHmac, timingSafeEqual } from 'node:crypto';

const TTL_SECONDS = IMAGE_PROXY_TOKEN_TTL_HOURS * 3600;
/** Expiries are rounded up to the hour, so a token minted now is valid 24 to 25 hours. */
const BUCKET_SECONDS = 3600;

/** Decodes the image proxy key (32 bytes, base64). */
export function imageProxyKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('The image proxy key must be 32 bytes, base64-encoded');
  return key;
}

function mac(key: Uint8Array, userId: Id<'usr'>, expiresAt: number, url: string): string {
  return createHmac('sha256', key)
    .update(imageProxyMacInput({ userId, expiresAt, url }), 'utf8')
    .digest('base64url');
}

export function mintImageProxyToken(
  key: Uint8Array,
  input: { userId: Id<'usr'>; expiresAt: number; url: string },
): string {
  return formatImageProxyToken(
    input.userId,
    input.expiresAt,
    mac(key, input.userId, input.expiresAt, input.url),
  );
}

/**
 * The expiry for tokens minted at `nowSeconds`: at least the token lifetime away, rounded up to
 * the hour so one rendering of a body (and its cache entry) serves a whole hour.
 */
export function imageProxyExpiry(nowSeconds: number): number {
  return (Math.floor(nowSeconds / BUCKET_SECONDS) + 1) * BUCKET_SECONDS + TTL_SECONDS;
}

export type TokenCheck =
  | { ok: true; userId: Id<'usr'>; expiresAt: number }
  | { ok: false; reason: 'malformed' | 'expired' | 'invalid' };

/**
 * Checks a token for `url` at `nowSeconds`: well formed, its MAC (constant-time) over the
 * user, expiry and URL, and not expired. Whether the user still exists is the caller's check.
 */
export function verifyImageProxyToken(
  key: Uint8Array,
  token: string,
  url: string,
  nowSeconds: number,
): TokenCheck {
  const parsed = parseImageProxyToken(token);
  if (!parsed) return { ok: false, reason: 'malformed' };
  const expected = Buffer.from(mac(key, parsed.userId, parsed.expiresAt, url), 'ascii');
  const given = Buffer.from(parsed.mac, 'ascii');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'invalid' };
  }
  // A valid MAC with an expiry beyond what this server mints means a key shared elsewhere.
  if (parsed.expiresAt > imageProxyExpiry(nowSeconds)) return { ok: false, reason: 'invalid' };
  if (parsed.expiresAt <= nowSeconds) return { ok: false, reason: 'expired' };
  return { ok: true, userId: parsed.userId, expiresAt: parsed.expiresAt };
}
