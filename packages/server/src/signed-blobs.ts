// SPDX-License-Identifier: AGPL-3.0-only

// Signed blob URLs (the format is @cophrase/contracts' blobs.ts): a body served to a client
// session links its inline images with `?workspace=&st=` instead of relying on a bearer header,
// which an embedded web view rendering the body cannot send. The MAC (HMAC-SHA256) binds the
// user, the client session, the expiry, the path and the workspace; the session must still be
// live when the URL is used. The key is derived from the server's image proxy key (HKDF, its own
// label), so it needs no secret of its own and never equals the proxy's key. Which sessions are
// live is the identity provider's to say (`ServerIdentity.liveSession`); without it no URL is
// signed.
import {
  SIGNED_BLOB_PARAM,
  SIGNED_BLOB_TTL_HOURS,
  formatSignedBlobToken,
  parseSignedBlobToken,
  signedBlobMacInput,
  signedBlobPath,
} from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { LiveClientSession } from './identity.ts';
import type { ClientTraits } from './module.ts';

/** Looks up a client session still live at `now` (`ServerIdentity.liveSession`). */
export type LiveSessionLookup = (
  db: Executor,
  sessionId: Id<'ses'>,
  now: Date,
) => Promise<LiveClientSession | null>;

const TTL_SECONDS = SIGNED_BLOB_TTL_HOURS * 3600;
/** Expiries are rounded up to the hour, so one rendering of a body serves a whole hour. */
const BUCKET_SECONDS = 3600;
const KEY_LABEL = 'cophrase-signed-blob-key:s1';

/** The signed-URL key, derived from the host's signed file key (32 bytes, base64). */
export function signedBlobKey(signedFileKeyBase64: string): Buffer {
  const ikm = Buffer.from(signedFileKeyBase64, 'base64');
  if (ikm.length !== 32) throw new Error('The signed file key must be 32 bytes, base64-encoded');
  return Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), KEY_LABEL, 32));
}

/** The expiry for URLs minted at `nowSeconds`: the lifetime away, rounded up to the hour. */
export function signedBlobExpiry(nowSeconds: number): number {
  return (Math.floor(nowSeconds / BUCKET_SECONDS) + 1) * BUCKET_SECONDS + TTL_SECONDS;
}

export interface SignedBlobClaims {
  userId: Id<'usr'>;
  sessionId: Id<'ses'>;
  expiresAt: number;
  path: string;
  workspaceId: Id<'org'>;
}

function mac(key: Uint8Array, claims: SignedBlobClaims): string {
  return createHmac('sha256', key).update(signedBlobMacInput(claims), 'utf8').digest('base64url');
}

export function mintSignedBlobToken(key: Uint8Array, claims: SignedBlobClaims): string {
  return formatSignedBlobToken(claims.sessionId, claims.expiresAt, mac(key, claims));
}

/** Mints signed paths for one client session in one workspace (one body rendering). */
export interface SignedBlobMinter {
  /** Changes once an hour: a cached rendering is keyed by session and expiry. */
  expiresAt: number;
  sessionId: Id<'ses'>;
  /** `path` with `workspace=` and `st=` added (see `signedBlobPath`). */
  sign: (path: string) => string;
}

export function signedBlobMinter(
  key: Uint8Array,
  input: { userId: Id<'usr'>; sessionId: Id<'ses'>; workspaceId: Id<'org'>; nowSeconds: number },
): SignedBlobMinter {
  const expiresAt = signedBlobExpiry(input.nowSeconds);
  return {
    expiresAt,
    sessionId: input.sessionId,
    sign: (path) =>
      signedBlobPath(
        path,
        input.workspaceId,
        mintSignedBlobToken(key, { ...input, expiresAt, path }),
      ),
  };
}

export type SignedBlobCheck =
  | {
      ok: true;
      userId: Id<'usr'>;
      sessionId: Id<'ses'>;
      expiresAt: number;
      /** What the identity provider says about the session's client. */
      client?: ClientTraits;
    }
  | { ok: false; reason: 'malformed' | 'invalid' | 'expired' | 'session_ended' };

/**
 * Checks a token for `path` in `workspace` at `now`: well formed, not expired (nor beyond what
 * this server mints), its client session live (`liveSession`), and its MAC (constant-time) over
 * that session's user, the session, the expiry, the path and the workspace. Membership in the
 * workspace is the caller's check.
 */
export async function verifySignedBlobToken(
  db: Executor,
  key: Uint8Array,
  liveSession: LiveSessionLookup,
  input: { token: string; path: string; workspace: string; now: Date },
): Promise<SignedBlobCheck> {
  const parsed = parseSignedBlobToken(input.token);
  const workspace = idSchema('org').safeParse(input.workspace);
  if (!parsed || !workspace.success) return { ok: false, reason: 'malformed' };
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  // A valid MAC with an expiry beyond what this server mints means a key shared elsewhere.
  if (parsed.expiresAt > signedBlobExpiry(nowSeconds)) return { ok: false, reason: 'invalid' };
  if (parsed.expiresAt <= nowSeconds) return { ok: false, reason: 'expired' };
  const session = await liveSession(db, parsed.sessionId, input.now);
  if (!session) return { ok: false, reason: 'session_ended' };
  const expected = Buffer.from(
    mac(key, {
      userId: session.userId,
      sessionId: parsed.sessionId,
      expiresAt: parsed.expiresAt,
      path: input.path,
      workspaceId: workspace.data,
    }),
    'ascii',
  );
  const given = Buffer.from(parsed.mac, 'ascii');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    userId: session.userId,
    sessionId: parsed.sessionId,
    expiresAt: parsed.expiresAt,
    ...(session.client ? { client: session.client } : {}),
  };
}

/** The `st` and `workspace` query values of a request, when it carries a signed blob token. */
export function signedBlobQuery(query: unknown): { token: string; workspace: string } | null {
  const fields = (query ?? {}) as Record<string, unknown>;
  const token = fields[SIGNED_BLOB_PARAM];
  if (token === undefined) return null;
  const workspace = fields.workspace;
  return {
    token: typeof token === 'string' ? token : '',
    workspace: typeof workspace === 'string' ? workspace : '',
  };
}
