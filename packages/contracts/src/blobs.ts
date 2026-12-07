// SPDX-License-Identifier: Apache-2.0

// Blob access for clients that cannot send a bearer header (a WebView rendering a message body),
// body prefetch, and byte ranges on the blob routes.
//
//   GET /v1/mail/blobs/attachments/:id?workspace=<org>&st=<token>
//   GET /v1/mail/blobs/messages/:messageId/cid/:cid?workspace=<org>&st=<token>
//   GET /v1/image-proxy?u=<remote URL>&workspace=<org>&st=<token>   (a proxied image, no `t`)
//   token = "s1." + <session id> + "." + <expiry, unix seconds> + "." + base64url(HMAC-SHA256(key, macInput))
//   macInput = "cophrase-blob:s1\n" + userId + "\n" + sessionId + "\n" + expiry + "\n" + path + "\n" + workspaceId
//
// Minted only when a body is served to a client session. The token binds the path, the workspace,
// the user, the client session and an expiry, and is refused once the session ends. It is a
// credential for that one blob: clients never share such a URL outside themselves.
import type { Id } from '@cophrase/ids';
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { IMAGE_PROXY_PATH } from './image-proxy.ts';
import { MessageBody } from './mail.ts';

export const SIGNED_BLOB_TOKEN_VERSION = 's1';
/** Hours a signed blob URL is valid. */
export const SIGNED_BLOB_TTL_HOURS = 24;
/** The query parameter that carries the token. */
export const SIGNED_BLOB_PARAM = 'st';

const TOKEN = /^s1\.(ses_[0-9a-z]{26})\.([1-9]\d{9,11})\.([A-Za-z0-9_-]{43})$/;
export const SignedBlobToken = z.string().regex(TOKEN, 'Expected a signed blob token');

/**
 * The exact bytes (as UTF-8) the MAC covers. `path` is the blob route's path without a query,
 * or for a proxied image the proxy path with its `u` query (`signedImageProxyPath`).
 */
export function signedBlobMacInput(input: {
  userId: Id<'usr'>;
  sessionId: Id<'ses'>;
  expiresAt: number;
  path: string;
  workspaceId: Id<'org'>;
}): string {
  return `cophrase-blob:${SIGNED_BLOB_TOKEN_VERSION}\n${input.userId}\n${input.sessionId}\n${input.expiresAt}\n${input.path}\n${input.workspaceId}`;
}

export function formatSignedBlobToken(
  sessionId: Id<'ses'>,
  expiresAt: number,
  mac: string,
): string {
  const token = `${SIGNED_BLOB_TOKEN_VERSION}.${sessionId}.${expiresAt}.${mac}`;
  if (!TOKEN.test(token)) throw new Error('Invalid signed blob token parts');
  return token;
}

/** Null when malformed. The caller checks the MAC, expiry, and that the session is live. */
export function parseSignedBlobToken(
  token: string,
): { sessionId: Id<'ses'>; expiresAt: number; mac: string } | null {
  const match = TOKEN.exec(token);
  if (!match) return null;
  return { sessionId: match[1] as Id<'ses'>, expiresAt: Number(match[2]), mac: match[3]! };
}

/** `path?workspace=&st=` for a signed path and its token (`&` when the path has a query). */
export function signedBlobPath(path: string, workspaceId: Id<'org'>, token: string): string {
  const query = new URLSearchParams({ workspace: workspaceId, [SIGNED_BLOB_PARAM]: token });
  return `${path}${path.includes('?') ? '&' : '?'}${query.toString()}`;
}

/** The signed path of a proxied image: the proxy path with only its `u` query. */
export function signedImageProxyPath(url: string): string {
  return `${IMAGE_PROXY_PATH}?${new URLSearchParams({ u: url }).toString()}`;
}

/**
 * Blob routes answer `HEAD` (size and type) and single `Range: bytes=` requests with `206`,
 * sending `Accept-Ranges: bytes`, `ETag`, `Content-Length` and `Content-Type`; an unsatisfiable
 * range answers `416` with `Content-Range: bytes * /<size>`. Multi-range requests get the whole
 * body (`200`).
 */
export const BLOB_RANGE_UNIT = 'bytes';

// ---------------------------------------------------------------------------------------------
// Body prefetch

export const BODY_PREFETCH_MAX = 50;
/**
 * About the most body bytes (HTML and text) one prefetch answers: once reached, the remaining
 * messages are listed in `missing` (unfetched, to ask for again), so one answer stays bounded.
 */
export const BODY_PREFETCH_MAX_BYTES = 8 * 1024 * 1024;
/**
 * About the longest one prefetch spends: messages not reached by then (bodies still to fetch
 * from the provider) are listed in `missing`, so a slow provider never holds the answer.
 */
export const BODY_PREFETCH_MAX_MS = 10_000;

/**
 * `POST /v1/mail/bodies`: sanitized bodies for up to 50 messages, for prefetching. Same
 * rendering as `GET /v1/mail/messages/:id/body` with remote images blocked unless the sender is
 * allowed; for a client session, `cid:` and proxied image URLs in the HTML are signed blob URLs.
 * Messages the caller can't read, and those past `BODY_PREFETCH_MAX_BYTES` or
 * `BODY_PREFETCH_MAX_MS`, are listed in `missing`, not an error.
 */
export const BodyPrefetchRequest = z.strictObject({
  messageIds: z.array(idSchema('msg')).min(1).max(BODY_PREFETCH_MAX),
});
export type BodyPrefetchRequest = z.infer<typeof BodyPrefetchRequest>;

export const BodyPrefetchResponse = z.object({
  bodies: z.array(z.object({ messageId: idSchema('msg'), body: MessageBody })),
  missing: z.array(idSchema('msg')),
});
export type BodyPrefetchResponse = z.infer<typeof BodyPrefetchResponse>;
