// SPDX-License-Identifier: AGPL-3.0-only

// Signed blob tokens: a token verifies only for the path, workspace and user it was minted for,
// before its expiry, and while the identity provider says its client session is live; a remote
// server without that lookup signs no links at all.
import { newId, type Id } from '@cophrase/ids';
import { ensureLocalIdentity, type Executor } from '@cophrase/db';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bootServer } from '../src/boot.ts';
import { actorFor } from '../src/context.ts';
import type { IdentityProvider, LiveClientSession } from '../src/identity.ts';
import { defineModule, type RequestContext } from '../src/module.ts';
import {
  mintSignedBlobToken,
  signedBlobExpiry,
  signedBlobKey,
  verifySignedBlobToken,
  type LiveSessionLookup,
} from '../src/signed-blobs.ts';
import { DEMO_MODULES, DRIVERS, createTestDatabase, testConfig } from './helpers.ts';

const KEY = signedBlobKey(randomBytes(32).toString('base64'));
const db = {} as Executor;

describe('signed blob tokens', () => {
  const userId = newId('usr');
  const sessionId = newId('ses');
  const workspaceId = newId('org');
  const path = '/v1/blobs/a';
  const now = new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const claims = { userId, sessionId, workspaceId, path, expiresAt: signedBlobExpiry(nowSeconds) };
  const live = new Map<Id<'ses'>, LiveClientSession>([
    [sessionId, { userId, client: { signedFileLinks: true } }],
  ]);
  const lookup: LiveSessionLookup = (_db, id) => Promise.resolve(live.get(id) ?? null);
  const verify = (token: string, input: { path?: string; workspace?: string; at?: Date } = {}) =>
    verifySignedBlobToken(db, KEY, lookup, {
      token,
      path: input.path ?? path,
      workspace: input.workspace ?? workspaceId,
      now: input.at ?? now,
    });

  it('verifies a minted token while its session is live', async () => {
    expect(await verify(mintSignedBlobToken(KEY, claims))).toEqual({
      ok: true,
      userId,
      sessionId,
      expiresAt: claims.expiresAt,
      client: { signedFileLinks: true },
    });
  });

  it('refuses another path, workspace or user, and a malformed token', async () => {
    const token = mintSignedBlobToken(KEY, claims);
    expect(await verify(token, { path: '/v1/blobs/b' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await verify(token, { workspace: newId('org') })).toEqual({
      ok: false,
      reason: 'invalid',
    });
    const otherUser = mintSignedBlobToken(KEY, { ...claims, userId: newId('usr') });
    expect(await verify(otherUser)).toEqual({ ok: false, reason: 'invalid' });
    expect(await verify('not-a-token')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an expired token and one past what the server mints', async () => {
    const expired = mintSignedBlobToken(KEY, { ...claims, expiresAt: nowSeconds - 1 });
    expect(await verify(expired)).toEqual({ ok: false, reason: 'expired' });
    const tooLong = mintSignedBlobToken(KEY, { ...claims, expiresAt: claims.expiresAt + 3600 });
    expect(await verify(tooLong)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses once the provider no longer reports the session live', async () => {
    const token = mintSignedBlobToken(KEY, claims);
    live.delete(sessionId);
    expect(await verify(token)).toEqual({ ok: false, reason: 'session_ended' });
  });
});

// A networked server signs blob links only when its identity provider can say which client
// sessions are live (`ServerIdentity.liveSession`): without it, nothing is minted and no signed
// link is accepted, so no link can outlive its session.
describe('signed blob links on a networked server', () => {
  const PROXY_KEY = randomBytes(32).toString('base64');
  const CALLER_HEADER = 'x-signed-test-caller';
  const sessionId = newId('ses');
  const blobPath = '/v1/signed-probe/blob';

  async function probe(withLiveSession: boolean, linkedFiles = true) {
    const database = await createTestDatabase(DRIVERS[0]!);
    const local = await ensureLocalIdentity(database.db);
    const caller: RequestContext = {
      deployment: 'remote',
      userId: local.userId,
      organizationId: local.organizationId,
      actor: actorFor(local.userId),
      authMethod: 'bearer',
      role: 'owner',
      sessionId,
      ...(linkedFiles ? { client: { signedFileLinks: true } } : {}),
    };
    const token = mintSignedBlobToken(signedBlobKey(PROXY_KEY), {
      userId: local.userId,
      sessionId,
      workspaceId: local.organizationId,
      path: blobPath,
      expiresAt: signedBlobExpiry(Math.floor(Date.now() / 1000)),
    });
    const liveSession: LiveSessionLookup = (_db, id) =>
      Promise.resolve(
        id === sessionId ? { userId: local.userId, client: { signedFileLinks: true } } : null,
      );
    const probeModule = defineModule({
      id: 'signed-probe',
      routes(api) {
        api.blob(blobPath, () =>
          Promise.resolve({ contentType: 'text/plain', body: Buffer.from('ok'), length: 2 }),
        );
        api.fastify.get('/v1/signed-probe', { config: { apiScope: 'read' } }, async (request) => {
          const ctx = api.context(request);
          const check = await api.verifySignedBlob({
            token,
            path: blobPath,
            workspace: local.organizationId,
          });
          return { minted: api.signedBlobs(ctx) !== null, accepted: check.ok };
        });
      },
    });
    const provider: IdentityProvider = {
      start: () =>
        Promise.resolve({
          resolve: (request) =>
            Promise.resolve(request.headers[CALLER_HEADER] === 'yes' ? caller : null),
          modules: [probeModule],
          ...(withLiveSession ? { liveSession } : {}),
        }),
    };
    const server = await bootServer({
      config: testConfig(),
      network: { signedFileKey: PROXY_KEY },
      deployment: 'remote',
      modules: DEMO_MODULES,
      database,
      listen: false,
      jobRunner: false,
      identity: provider,
    });
    try {
      const probed = await server.app.inject({
        method: 'GET',
        url: '/v1/signed-probe',
        headers: { [CALLER_HEADER]: 'yes' },
      });
      expect(probed.statusCode).toBe(200);
      const signed = await server.app.inject({
        method: 'GET',
        url: `${blobPath}?workspace=${local.organizationId}&st=${encodeURIComponent(token)}`,
      });
      return { ...probed.json<{ minted: boolean; accepted: boolean }>(), blob: signed.statusCode };
    } finally {
      await server.close();
      await database.close();
    }
  }

  it('neither mints nor accepts signed links when the provider has no live-session lookup', async () => {
    expect(await probe(false)).toEqual({ minted: false, accepted: false, blob: 401 });
  });

  it('mints and accepts them when it has one', async () => {
    expect(await probe(true)).toEqual({ minted: true, accepted: true, blob: 200 });
  });

  it('mints none for a client that sends its credential with each request', async () => {
    expect(await probe(true, false)).toEqual({ minted: false, accepted: true, blob: 200 });
  });
});
