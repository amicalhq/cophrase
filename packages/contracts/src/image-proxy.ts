// SPDX-License-Identifier: Apache-2.0

// Image proxy URL and token format, shared
// by the sanitizer that writes proxied image URLs and the proxy route that checks them.
//
//   GET /v1/image-proxy?u=<remote URL>&t=<token>
//   token = "v1." + <user id> + "." + <expiry, unix seconds> + "." + base64url(HMAC-SHA256(key, macInput))
//   macInput = "cophrase-image-proxy:v1\n" + userId + "\n" + expiry + "\n" + remote URL
//
// The key is the server's image proxy key. The token carries the user it was minted for, because
// the proxy is reached without a cookie (the body renders in a sandboxed frame); the MAC binds
// that user, the URL and the expiry, so the proxy fetches only URLs minted for a user (and can
// rate-limit per user) and a copied link stops working when it expires. Computing and checking
// the MAC is the server's job.
import type { Id } from '@cophrase/ids';
import { z } from 'zod';

export const IMAGE_PROXY_PATH = '/v1/image-proxy';
export const IMAGE_PROXY_TOKEN_VERSION = 'v1';
/** Hours a minted token is valid. */
export const IMAGE_PROXY_TOKEN_TTL_HOURS = 24;
/** Fetch limits the proxy applies. */
export const IMAGE_PROXY_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  timeoutMs: 10_000,
  maxRedirects: 3,
} as const;
/** The only content types served (sniffed, never trusted from headers). No SVG. */
export const IMAGE_PROXY_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

/** Remote image URLs the proxy accepts: `https:` (port 443) or `http:` (port 80). */
export const ImageProxyRemoteUrl = z
  .url({ protocol: /^https?$/ })
  .max(4096)
  .refine((value) => {
    // Refinements run even when the URL check above failed: never throw on a non-URL.
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    const port = url.port === '' ? null : url.port;
    const defaultPort = url.protocol === 'https:' ? '443' : '80';
    return (port === null || port === defaultPort) && !url.username && !url.password;
  }, 'Expected an http(s) URL on the default port, without credentials');

// Expiry: unix seconds without leading zeros (10 to 12 digits), so one expiry has one spelling.
const TOKEN = /^v1\.(usr_[0-9a-z]{26})\.([1-9]\d{9,11})\.([A-Za-z0-9_-]{43})$/;

export const ImageProxyToken = z.string().regex(TOKEN, 'Expected an image proxy token');

/** The proxy route's query. */
export const ImageProxyQuery = z.object({ u: ImageProxyRemoteUrl, t: ImageProxyToken });
export type ImageProxyQuery = z.infer<typeof ImageProxyQuery>;

/** The exact bytes (as UTF-8) the MAC covers. */
export function imageProxyMacInput(input: {
  userId: Id<'usr'>;
  expiresAt: number;
  url: string;
}): string {
  return `cophrase-image-proxy:${IMAGE_PROXY_TOKEN_VERSION}\n${input.userId}\n${input.expiresAt}\n${input.url}`;
}

/** Joins the user, an expiry (unix seconds) and a base64url MAC into a token. */
export function formatImageProxyToken(userId: Id<'usr'>, expiresAt: number, mac: string): string {
  const token = `${IMAGE_PROXY_TOKEN_VERSION}.${userId}.${expiresAt}.${mac}`;
  if (!TOKEN.test(token)) throw new Error('Invalid image proxy token parts');
  return token;
}

/**
 * Splits a token; null when malformed. The caller still checks the MAC (over the user, expiry
 * and URL), the expiry, and that the user still exists.
 */
export function parseImageProxyToken(
  token: string,
): { userId: Id<'usr'>; expiresAt: number; mac: string } | null {
  const match = TOKEN.exec(token);
  if (!match) return null;
  return { userId: match[1] as Id<'usr'>, expiresAt: Number(match[2]), mac: match[3]! };
}

/** The proxied path for a remote URL and its token (relative to the server). */
export function imageProxyPath(url: string, token: string): string {
  const query = new URLSearchParams({ u: url, t: token });
  return `${IMAGE_PROXY_PATH}?${query.toString()}`;
}
