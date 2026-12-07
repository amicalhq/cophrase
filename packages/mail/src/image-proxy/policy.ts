// SPDX-License-Identifier: AGPL-3.0-only

// The image proxy's policy, in one module so it can be reviewed as a whole. When the host
// enables the proxy, a remote image the user allowed loads through
// `GET /v1/image-proxy?u=…&t=…`; this decides where the server may fetch it from and what it
// serves back. The fetch itself goes through the shared SSRF-safe client
// (src/net/safe-request.ts), which applies the address rules of src/unsubscribe/policy.ts.
//
// 1. Who: only URLs the server minted a token for, while serving a sanitized body with remote
//    images allowed (token.ts): the MAC binds the user, the URL and an expiry, and the user must
//    still exist. The route needs no cookie: the body renders in a sandboxed frame.
// 2. Where (`checkImageUrl`, then `checkResolvedAddresses` per hop): `https:` on 443 or `http:`
//    on 80, a DNS hostname (no IP literals, no credentials, no names that resolve locally).
//    EVERY resolved address must be public, and the connection is pinned to the checked address
//    (no second lookup, so DNS rebinding between check and connect cannot redirect it).
// 3. How: a GET with a fixed user agent and `accept`; no cookies, referrer, or any header of the
//    client's request. GET redirects (301, 302, 303, 307, 308), at most 3, each re-checked from
//    step 2. 10 s for the whole exchange; a body over 10 MB is refused.
// 4. What is served: only PNG, JPEG, GIF and WebP whose bytes sniff as such (the remote
//    content type is ignored; no SVG), byte for byte (never re-encoded), with `nosniff` and a
//    CSP that sandboxes the response if it is ever opened as a document.
// 5. How often: per user, `perUserPerMinute` requests (cache hits count) and
//    `maxConcurrentPerUser` fetches at a time; across users `maxConcurrent`. More wait, at most
//    `maxQueueWaitMs` and only while the client is still connected; concurrent requests for one
//    URL share one fetch.
// 6. What is kept: fetched images in the proxy's own blob cache (its own directory, capped at
//    `cacheMaxBytes`) for `cacheTtlMs`, keyed by URL in memory; a blob is deleted when its last
//    entry expires or is evicted. Logs carry neither URLs nor addresses.
import { IMAGE_PROXY_CONTENT_TYPES, IMAGE_PROXY_LIMITS } from '@cophrase/contracts';
import { checkHostname, type UrlRefusal } from '../unsubscribe/policy.ts';

export type ImageContentType = (typeof IMAGE_PROXY_CONTENT_TYPES)[number];

export const IMAGE_PROXY_POLICY = {
  ...IMAGE_PROXY_LIMITS,
  followStatuses: [301, 302, 303, 307, 308] as readonly number[],
  maxUrlLength: 4096,
  perUserPerMinute: 300,
  maxConcurrentPerUser: 6,
  maxWaitingPerUser: 200,
  /** Fetches at once across every user, and requests queued behind them. */
  maxConcurrent: 32,
  maxWaiting: 1000,
  /** A request waits at most this long for a fetch slot, then is refused. */
  maxQueueWaitMs: IMAGE_PROXY_LIMITS.timeoutMs,
  /** The proxy's own cache directory is capped at this (`FilesystemBlobCache.maxBytes`). */
  cacheMaxBytes: 256 * 1024 * 1024,
  cacheTtlMs: 60 * 60 * 1000,
  /** URLs remembered in the cache index (the bytes live in the blob cache). */
  maxCacheEntries: 5000,
  userAgent: 'CoPhrase image proxy',
  accept: IMAGE_PROXY_CONTENT_TYPES.join(', '),
  /** Sandboxes the response if it is ever opened as a document. */
  contentSecurityPolicy: "default-src 'none'; sandbox",
} as const;

const DEFAULT_PORTS: Record<string, string> = { 'https:': '443', 'http:': '80' };

/** Whether a URL (the first or a redirect hop) may be fetched: step 2 of the policy. */
export function checkImageUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; reason: UrlRefusal } {
  if (raw.length > IMAGE_PROXY_POLICY.maxUrlLength) return { ok: false, reason: 'invalid_url' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  const port = DEFAULT_PORTS[url.protocol];
  if (port === undefined) return { ok: false, reason: 'not_https' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' };
  const host = checkHostname(url.hostname);
  if (host) return { ok: false, reason: host };
  if (url.port !== '' && url.port !== port) return { ok: false, reason: 'port' };
  return { ok: true, url };
}

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) =>
  bytes.length >= at + prefix.length && prefix.every((byte, i) => bytes[at + i] === byte);
const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

/** The image type the bytes are, or null: step 4 of the policy. Headers are never trusted. */
export function sniffImage(bytes: Uint8Array): ImageContentType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBPVP8'), 8)) {
    return 'image/webp';
  }
  return null;
}
