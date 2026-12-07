// SPDX-License-Identifier: AGPL-3.0-only

// Mailbox linking: PKCE and state rules, OAuth flows against the Gmail and Graph fakes, the
// `self` broker (refresh, single-flight, rotation, revocation), bring-your-own clients and the
// web callback route.
import { loadServerConfig } from '@cophrase/config';
import type { CommandResponse } from '@cophrase/contracts';
import {
  CapabilitiesResponse,
  MailLinkingCapability,
  OAuthClientsResponse,
  OAuthStartResponse,
  type Mailbox,
} from '@cophrase/contracts';
import {
  commands,
  jobs,
  secrets,
  type DatabaseHandle,
  type LocalIdentity,
  ensureLocalIdentity,
  organizations,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ProviderError, REQUESTED_SCOPES, type MailAdapter } from '@cophrase/mail-providers';
import { GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { GraphFake } from '@cophrase/mail-providers/graph/fake';
import {
  createEnvKeyProvider,
  createFeatureFlags,
  createServer,
  KeyUnavailableError,
  setFeatureFlagOverride,
  unsetFeatureFlagOverride,
  OrganizationKeys,
  type RequestContext,
  localServerIdentity,
} from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEnvelopeCipher,
  createKeyCipher,
  DIRECT_FORMAT,
  ENVELOPE_FORMAT,
  isEnvelopeCipher,
  openSecret,
  SECRET_KIND,
  SecretUnreadableError,
  type EnvelopeCipher,
  type OAuthGrantSecret,
  type SecretCipher,
} from '../src/broker/secrets.ts';
import {
  countDirectFormatSecrets,
  resealDirectFormatSecrets,
} from '../src/broker/secrets-sweep.ts';
import { createSelfBroker, type SelfBroker } from '../src/broker/self-broker.ts';
import { isLoopbackRedirect, OAuthLinking } from '../src/linking/oauth-flow.ts';
import type { LinkingOptions } from '../src/linking/options.ts';
import { createMailModule } from '../src/module.ts';
import { OAuthClientResolver } from '../src/oauth/clients.ts';
import {
  codeChallengeS256,
  createCodeVerifier,
  createState,
  hashState,
} from '../src/oauth/pkce.ts';
import { oauthClients, oauthFlows } from '../src/oauth-schema.ts';
import { mailboxes } from '../src/schema.ts';
import { CredentialFailure, instrument } from '../src/sync/adapters.ts';
import type { TokenBucket } from '../src/sync/token-bucket.ts';
import { DRIVERS, allChanges, createMailDatabase, otherIdentity, syncStateOf } from './helpers.ts';

describe('PKCE and state', () => {
  it('matches the RFC 7636 appendix B vector', () => {
    expect(codeChallengeS256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('creates 43-character unreserved verifiers and distinct states', () => {
    const verifiers = new Set(Array.from({ length: 50 }, createCodeVerifier));
    expect(verifiers.size).toBe(50);
    for (const verifier of verifiers) expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createState()).not.toBe(createState());
    expect(hashState('abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(() => codeChallengeS256('short')).toThrow();
  });

  it('accepts exactly the loopback callback redirect', () => {
    expect(isLoopbackRedirect('http://127.0.0.1:53111/callback')).toBe(true);
    for (const uri of [
      'http://localhost:53111/callback',
      'http://[::1]:53111/callback',
      'https://127.0.0.1:53111/callback',
      'http://127.0.0.1/callback',
      'http://127.0.0.1:80/callback',
      'http://127.0.0.1:53111/callback/',
      'http://127.0.0.1:53111/callback?x=1',
      'http://127.0.0.1:53111/other',
      'http://127.0.0.1:99999/callback',
      'http://127.0.0.1.evil.test:53111/callback',
    ]) {
      expect(isLoopbackRedirect(uri)).toBe(false);
    }
  });
});

describe('secret cipher', () => {
  it('round-trips and refuses tampered or foreign ciphertext', async () => {
    const cipher = createKeyCipher(randomBytes(32));
    const binding = { organizationId: newId('org'), context: 'row-context' };
    const { ciphertext: sealed, keyVersion } = await cipher.encrypt('refresh-token-value', binding);
    expect(keyVersion).toBe(2);
    expect(Buffer.from(sealed).toString('utf8')).not.toContain('refresh-token-value');
    await expect(cipher.decrypt(sealed, { ...binding, keyVersion })).resolves.toEqual({
      plaintext: 'refresh-token-value',
      shouldReEncrypt: false,
    });
    const tampered = Uint8Array.from(sealed);
    tampered[tampered.length - 1]! ^= 1;
    await expect(cipher.decrypt(tampered, { ...binding, keyVersion })).rejects.toThrow(
      'A stored credential cannot be read',
    );
    await expect(
      cipher.decrypt(sealed, { ...binding, context: 'other-row', keyVersion }),
    ).rejects.toThrow();
    await expect(
      createKeyCipher(randomBytes(32)).decrypt(sealed, { ...binding, keyVersion }),
    ).rejects.toThrow();
    expect(() => createKeyCipher(randomBytes(16))).toThrow();
  });
});

const DESKTOP_CLIENT = { clientId: 'desktop-client.apps.test', clientSecret: 'desktop-not-secret' };
const WEB_CLIENT = { clientId: 'web-client.apps.test', clientSecret: 'web-secret' };
const MS_CLIENT = { clientId: 'ms-public-client' };
const PUBLIC_URL = 'http://localhost:8080';
const REDIRECT = 'http://127.0.0.1:53111/callback';

interface Harness {
  gmail: GmailFake;
  graph: GraphFake;
  broker: SelfBroker;
  linking: LinkingOptions;
  clock: { now: number };
  /** The key of `broker`'s cipher (version 2). */
  key: Buffer;
  /** Bodies of requests to Google's revocation endpoint (answered 200). */
  revocations: string[];
  /** The status Google's revocation endpoint answers (200 by default). */
  revokeStatus: { value: number };
  /** Another broker (another server process) on the same providers and clock. */
  makeBroker: (cipher?: SecretCipher) => SelfBroker;
}

function harness(options: { crossProcessLock?: boolean } = {}): Harness {
  const gmail = new GmailFake({
    oauth: {
      clients: [
        { ...DESKTOP_CLIENT, redirectUris: 'loopback' },
        { ...WEB_CLIENT, redirectUris: [`${PUBLIC_URL}/connect/callback/google`] },
      ],
    },
  });
  const graph = new GraphFake({ oauth: { clients: [{ ...MS_CLIENT, redirectUris: 'loopback' }] } });
  const revocations: string[] = [];
  const revokeStatus = { value: 200 };
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://oauth2.googleapis.com/revoke') {
      revocations.push(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(new Response(null, { status: revokeStatus.value }));
    }
    const host = new URL(url).hostname;
    return host === 'login.microsoftonline.com' || host === new URL(graph.baseUrl).hostname
      ? graph.fetch(input, init)
      : gmail.fetch(input, init);
  };
  const clock = { now: Date.parse('2026-11-03T12:00:00Z') };
  const key = randomBytes(32);
  const makeBroker = (cipher: SecretCipher = createKeyCipher(key)) =>
    createSelfBroker({
      cipher,
      clients: new OAuthClientResolver({
        builtIn: {
          'google-desktop': DESKTOP_CLIENT,
          'google-web': WEB_CLIENT,
          microsoft: MS_CLIENT,
        },
        cipher,
      }),
      fetch,
      now: () => clock.now,
      ...options,
    });
  const broker = makeBroker();
  return {
    key,
    revocations,
    revokeStatus,
    makeBroker,
    gmail,
    graph,
    broker,
    clock,
    linking: {
      broker,
      publicUrl: PUBLIC_URL,
      appReturnUrl: '/settings/accounts',
      graphBaseUrl: graph.baseUrl,
      now: () => clock.now,
    },
  };
}

async function post<T>(app: FastifyInstance, url: string, payload: unknown) {
  const response = await app.inject({ method: 'POST', url, payload: payload as object });
  return {
    status: response.statusCode,
    body: response.json<T & { code?: string; details?: { reason?: string } }>(),
  };
}

/** Simulates the browser: consent on the fake, then the loopback query. */
function consent(fake: GmailFake | GraphFake, authorizeUrl: string, deny = false) {
  const back = new URL(fake.oauth.authorize(authorizeUrl, { deny }));
  return {
    code: back.searchParams.get('code') ?? undefined,
    state: back.searchParams.get('state')!,
    error: back.searchParams.get('error') ?? undefined,
    redirect: `${back.origin}${back.pathname}`,
  };
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mailbox linking on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let h: Harness;

    const start = async (provider: 'gmail' | 'microsoft', body: Record<string, unknown> = {}) => {
      const response = await post<{ flowId: Id<'oaf'>; authorizeUrl: string }>(
        app,
        `/v1/mail/oauth/${provider}/start`,
        { client: 'desktop', redirectUri: REDIRECT, ...body },
      );
      return response;
    };

    const link = async (provider: 'gmail' | 'microsoft' = 'gmail', body = {}) => {
      const started = await start(provider, body);
      expect(started.status).toBe(200);
      const fake = provider === 'gmail' ? h.gmail : h.graph;
      const callback = consent(fake, started.body.authorizeUrl);
      expect(callback.redirect).toBe(REDIRECT);
      return post<{ mailboxId: Id<'mbx'> }>(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: callback.state,
        code: callback.code,
      });
    };

    const mailboxRow = async (id: Id<'mbx'>) =>
      (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id)))[0]!;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      identity = await ensureLocalIdentity(handle.db);
    });
    const boot = async (options?: Parameters<typeof harness>[0]) => {
      await app?.close();
      await handle.db.delete(mailboxes);
      await handle.db.delete(oauthFlows);
      await handle.db.delete(jobs);
      h = harness(options);
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      app = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [createMailModule({ linking: h.linking })],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, identity),
        featureFlags: createFeatureFlags(handle.db, { ttlMs: 0 }),
      });
    };

    beforeEach(() => boot());
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    it('starts a desktop flow with PKCE S256 and a single-use state', async () => {
      const { status, body } = await start('gmail', { loginHint: 'user@cophrase.test' });
      expect(status).toBe(200);
      OAuthStartResponse.parse(body);
      const url = new URL(body.authorizeUrl);
      expect(`${url.origin}${url.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
      const q = url.searchParams;
      expect(q.get('client_id')).toBe(DESKTOP_CLIENT.clientId);
      expect(q.get('redirect_uri')).toBe(REDIRECT);
      expect(q.get('code_challenge_method')).toBe('S256');
      expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(q.get('scope')).toBe(REQUESTED_SCOPES.gmail.join(' '));
      expect(q.get('include_granted_scopes')).toBe('true');
      expect(q.get('access_type')).toBe('offline');
      expect(q.get('login_hint')).toBe('user@cophrase.test');
      expect(q.get('client_secret')).toBeNull();
      const state = q.get('state')!;
      expect(state.length).toBeGreaterThanOrEqual(43);
      const [flow] = await handle.db.select().from(oauthFlows);
      expect(flow!.stateHash).toBe(hashState(state));
      expect(JSON.stringify(flow)).not.toContain(state);
      expect(codeChallengeS256(flow!.codeVerifier)).toBe(q.get('code_challenge'));
      expect(flow!.userId).toBe(identity.userId);
      expect(flow!.expiresAt.getTime()).toBe(h.clock.now + 10 * 60_000);
    });

    it('derives capabilities.write from the grant scope; a re-consent flips it', async () => {
      // The user unticks the write scope: the grant is read-only.
      const started = await start('gmail');
      const readOnly = new URL(started.body.authorizeUrl);
      readOnly.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.readonly');
      const first = consent(h.gmail, readOnly.href);
      const linked = await post<{ mailboxId: Id<'mbx'> }>(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: first.state,
        code: first.code,
      });
      expect(linked.status).toBe(200);
      const mailboxId = linked.body.mailboxId;
      expect((await mailboxRow(mailboxId)).capabilities).toMatchObject({
        write: false,
        send: false,
        draftSync: 'local',
      });
      const before = (await allChanges(app)).length;
      // "Allow changes": the same account again, now with gmail.modify granted (which also
      // covers drafts and sending).
      const again = await link('gmail');
      expect(again.body.mailboxId).toBe(mailboxId);
      const row = await mailboxRow(mailboxId);
      expect(row.capabilities).toMatchObject({ write: true, send: true, draftSync: 'provider' });
      const upserts = (await allChanges(app))
        .slice(before)
        .filter((change) => change.entity === 'mailbox' && change.entityId === mailboxId);
      expect((upserts.at(-1)?.data as Mailbox).capabilities).toMatchObject({
        write: true,
        send: true,
      });
    });

    it('derives capabilities.send for Outlook from Mail.Send; "Allow sending" flips it', async () => {
      const started = await start('microsoft');
      expect(new URL(started.body.authorizeUrl).searchParams.get('scope')).toContain(
        'https://graph.microsoft.com/Mail.Send',
      );
      // The grant comes back without Mail.Send (the user left it out).
      const withoutSend = new URL(started.body.authorizeUrl);
      withoutSend.searchParams.set(
        'scope',
        'offline_access https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/User.Read',
      );
      const first = consent(h.graph, withoutSend.href);
      const linked = await post<{ mailboxId: Id<'mbx'> }>(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: first.state,
        code: first.code,
      });
      expect(linked.status).toBe(200);
      const mailboxId = linked.body.mailboxId;
      expect((await mailboxRow(mailboxId)).capabilities).toMatchObject({
        write: true,
        send: false,
        draftSync: 'provider',
      });
      const again = await link('microsoft');
      expect(again.body.mailboxId).toBe(mailboxId);
      expect((await mailboxRow(mailboxId)).capabilities).toMatchObject({
        write: true,
        send: true,
      });
    });

    it('refuses non-loopback redirects and web flows in the embedded server', async () => {
      for (const redirectUri of [
        undefined,
        'http://localhost:53111/callback',
        'https://evil.test/cb',
      ]) {
        const response = await start('gmail', { redirectUri });
        expect(response.status).toBe(400);
      }
      const web = await post(app, '/v1/mail/oauth/gmail/start', { client: 'web' });
      expect(web.status).toBe(400);
      const connected = await post(app, '/v1/mail/oauth/gmail/start', {
        client: 'connected_desktop',
      });
      expect(connected.status).toBe(400);
      const unknown = await post(app, '/v1/mail/oauth/yahoo/start', { client: 'desktop' });
      expect(unknown.status).toBe(404);
    });

    it('revokes a removed mailbox grant at Google only when no other mailbox shares it', async () => {
      const { body } = await link('gmail');
      const row = await mailboxRow(body.mailboxId);
      // Another member (here, another workspace) linked the same Google account with the same
      // client: revoking would end their grant too.
      const otherId = newId('mbx');
      await handle.db.insert(mailboxes).values({
        ...row,
        id: otherId,
        organizationId: newId('org'),
        ownerUserId: newId('usr'),
        address: row.address.toUpperCase(),
        credentialRef: newId('sec'),
        status: 'syncing',
      });
      await handle.db
        .update(mailboxes)
        .set({ status: 'removing' })
        .where(eq(mailboxes.id, body.mailboxId));
      await h.broker.revoke(body.mailboxId);
      expect(h.revocations).toEqual([]);

      // Another client for the same account holds its own grant: not shared.
      await handle.db
        .update(mailboxes)
        .set({ oauthClientId: 'google-web' })
        .where(eq(mailboxes.id, otherId));
      await h.broker.revoke(body.mailboxId);
      expect(h.revocations).toHaveLength(1);
      expect(h.revocations[0]).toMatch(/token=gmail-refresh-/);

      // Back on the same client, but the other mailbox lost its credential: nothing to protect.
      await handle.db
        .update(mailboxes)
        .set({ oauthClientId: row.oauthClientId, credentialRef: null })
        .where(eq(mailboxes.id, otherId));
      expect(await h.broker.revoke(body.mailboxId)).toBe('done');
      expect(h.revocations).toHaveLength(2);
      // A transient failure is reported for a retry; a refusal is final.
      h.revokeStatus.value = 503;
      expect(await h.broker.revoke(body.mailboxId)).toBe('retry');
      h.revokeStatus.value = 429;
      expect(await h.broker.revoke(body.mailboxId)).toBe('retry');
      h.revokeStatus.value = 401;
      expect(await h.broker.revoke(body.mailboxId)).toBe('done');
      await handle.db.delete(mailboxes).where(eq(mailboxes.id, otherId));
    });

    it('links Gmail: exchanges the code, stores the grant encrypted, queues the first sync', async () => {
      const { status, body } = await link('gmail');
      expect(status).toBe(200);
      expect(Object.keys(body)).toEqual(['mailboxId']);
      const row = await mailboxRow(body.mailboxId);
      expect(row).toMatchObject({
        provider: 'gmail',
        address: h.gmail.address,
        authMethod: 'oauth',
        credentialBroker: 'self',
        oauthClientId: 'google-desktop',
        status: 'connecting',
        ownerUserId: identity.userId,
      });
      const [secret] = await handle.db
        .select()
        .from(secrets)
        .where(eq(secrets.id, row.credentialRef as Id<'sec'>));
      expect(secret!.kind).toBe(SECRET_KIND.oauthGrant);
      expect(secret!.owner).toBe(identity.userId);
      const grant = await openSecret<OAuthGrantSecret>(handle.db, h.broker.cipher, {
        organizationId: row.organizationId,
        owner: row.ownerUserId!,
        id: row.credentialRef as Id<'sec'>,
        kind: SECRET_KIND.oauthGrant,
      });
      expect(grant!.refreshToken).toMatch(/^gmail-refresh-/);
      expect(Buffer.from(secret!.ciphertext).toString('latin1')).not.toContain(grant!.refreshToken);
      // The flow is gone; the first sync is queued.
      expect(await handle.db.select().from(oauthFlows)).toHaveLength(0);
      const queued = await handle.db.select().from(jobs).where(eq(jobs.kind, 'mail.sync'));
      expect(queued.map((job) => job.payload)).toEqual([{ mailboxId: body.mailboxId }]);
      // The mailbox reaches the feed without any credential material.
      const changes = await allChanges(app);
      const upsert = changes.find((change) => change.entityId === body.mailboxId);
      expect((upsert?.data as Mailbox).address).toBe(h.gmail.address);
      expect(JSON.stringify(changes)).not.toMatch(/gmail-(refresh|access)-/);
      // Credentials for the sync engine: the stored access token, no refresh needed.
      const credentials = await h.broker.getCredentials(body.mailboxId);
      expect(credentials).toMatchObject({ kind: 'oauth', accessToken: grant!.accessToken });
      expect(h.gmail.oauth.calls.refreshToken).toBe(0);
    });

    describe('one link per person and per workspace', () => {
      /** A live mailbox row for `address`, owned by `ownerUserId` in `organizationId`. */
      const seedMailbox = async (input: {
        organizationId: Id<'org'>;
        ownerUserId: Id<'usr'>;
        address: string;
        provider?: 'gmail' | 'microsoft';
        status?: 'syncing' | 'removing';
      }) => {
        const id = newId('mbx');
        await handle.db.insert(mailboxes).values({
          id,
          organizationId: input.organizationId,
          ownerType: 'user',
          ownerUserId: input.ownerUserId,
          provider: input.provider ?? 'gmail',
          address: input.address,
          status: input.status ?? 'syncing',
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: true,
          },
          authMethod: 'oauth',
          oauthClientId: 'google-desktop',
          credentialRef: newId('sec'),
        });
        return id;
      };
      const workspace = async (name: string) => {
        const id = newId('org');
        await handle.db.insert(organizations).values({ id, name, slug: id, createdAt: new Date() });
        return id;
      };
      const ownRows = () =>
        handle.db
          .select({ id: mailboxes.id })
          .from(mailboxes)
          .where(eq(mailboxes.organizationId, identity.organizationId));

      it('refuses an account the caller has in another workspace, dropping the grant unrevoked', async () => {
        const personal = await workspace('Personal');
        await seedMailbox({
          organizationId: personal,
          ownerUserId: identity.userId,
          address: h.gmail.address.toUpperCase(),
        });
        const secretsBefore = (await handle.db.select({ id: secrets.id }).from(secrets)).length;
        const { status, body } = await link('gmail');
        expect(status).toBe(409);
        expect(body.details).toEqual({
          reason: 'mailbox_linked_elsewhere',
          address: h.gmail.address,
          organizationId: personal,
          workspaceName: 'Personal',
        });
        expect(await ownRows()).toEqual([]);
        // The new grant is never stored and never revoked: revoking would end the existing one.
        expect((await handle.db.select({ id: secrets.id }).from(secrets)).length).toBe(
          secretsBefore,
        );
        expect(h.revocations).toEqual([]);
      });

      it('refuses an account another member has in this workspace, naming nobody', async () => {
        const colleague = newId('usr');
        await seedMailbox({
          organizationId: identity.organizationId,
          ownerUserId: colleague,
          address: h.gmail.address,
        });
        const { status, body } = await link('gmail');
        expect(status).toBe(409);
        expect(body.details).toEqual({
          reason: 'mailbox_linked_by_member',
          address: h.gmail.address,
        });
        expect(JSON.stringify(body)).not.toContain(colleague);
        expect(h.revocations).toEqual([]);
      });

      it("allows another person's link in another workspace, and a removing copy", async () => {
        await seedMailbox({
          organizationId: await workspace('Elsewhere'),
          ownerUserId: newId('usr'),
          address: h.gmail.address,
        });
        await seedMailbox({
          organizationId: await workspace('Old'),
          ownerUserId: identity.userId,
          address: h.gmail.address,
          status: 'removing',
        });
        const { status } = await link('gmail');
        expect(status).toBe(200);
        // A second link in the same workspace is a re-link of the same row.
        const again = await link('gmail');
        expect(again.status).toBe(200);
        expect(await ownRows()).toHaveLength(1);
      });

      it("records Microsoft's account id and matches it under another address", async () => {
        const { body } = await link('microsoft');
        const row = await mailboxRow(body.mailboxId);
        expect(row.providerAccountId).toBe('fake-user');
        expect(row.accountKey).toBe('fake-user');
        // The same account, renamed, linked again by the same person from another workspace.
        await handle.db
          .update(mailboxes)
          .set({ organizationId: await workspace('Personal'), address: 'renamed@cophrase.test' })
          .where(eq(mailboxes.id, body.mailboxId));
        const second = await link('microsoft');
        expect(second.status).toBe(409);
        expect(second.body.details?.reason).toBe('mailbox_linked_elsewhere');
      });
    });

    it('rejects a wrong state, a replay, an expired flow and a cancelled consent', async () => {
      const started = await start('gmail');
      const callback = consent(h.gmail, started.body.authorizeUrl);
      const wrong = await post(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: createState(),
        code: callback.code,
      });
      expect(wrong.status).toBe(400);
      expect(wrong.body.details?.reason).toBe('invalid_flow');
      const ok = await post(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: callback.state,
        code: callback.code,
      });
      expect(ok.status).toBe(200);
      const replay = await post(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: callback.state,
        code: callback.code,
      });
      expect(replay.status).toBe(400);
      expect(replay.body.details?.reason).toBe('invalid_flow');

      const late = await start('gmail');
      const lateCallback = consent(h.gmail, late.body.authorizeUrl);
      h.clock.now += 10 * 60_000 + 1;
      const expired = await post(app, '/v1/mail/oauth/complete', {
        flowId: late.body.flowId,
        state: lateCallback.state,
        code: lateCallback.code,
      });
      expect(expired.status).toBe(400);
      expect(expired.body.details?.reason).toBe('invalid_flow');

      const denied = await start('gmail');
      const deniedCallback = consent(h.gmail, denied.body.authorizeUrl, true);
      const refused = await post(app, '/v1/mail/oauth/complete', {
        flowId: denied.body.flowId,
        state: deniedCallback.state,
        error: deniedCallback.error,
      });
      expect(refused.body.details?.reason).toBe('access_denied');
      // The refusal consumed the flow.
      const again = await post(app, '/v1/mail/oauth/complete', {
        flowId: denied.body.flowId,
        state: deniedCallback.state,
        code: 'x',
      });
      expect(again.body.details?.reason).toBe('invalid_flow');
      expect(h.gmail.oauth.calls.authorizationCode).toBe(1);
    });

    it('completes no link in a suspended workspace, nor past the policy, with its reason', async () => {
      const ctx: RequestContext = {
        deployment: 'embedded',
        userId: identity.userId,
        organizationId: identity.organizationId,
        actor: `user:${identity.userId}`,
        authMethod: 'local',
        role: 'owner',
      };
      const suspended = await start('gmail');
      const callback = consent(h.gmail, suspended.body.authorizeUrl);
      const blocked = new OAuthLinking({
        ...h.linking,
        workspacePolicy: {
          canLinkMailbox: () => Promise.resolve({ ok: true }),
          access: () => Promise.resolve({ state: 'suspended', reason: 'some_block_reason' }),
        },
      });
      await expect(
        blocked.complete(handle.db, ctx, {
          kind: 'desktop',
          flowId: suspended.body.flowId,
          state: callback.state,
          code: callback.code!,
        }),
      ).rejects.toMatchObject({
        code: 'forbidden',
        details: { reason: 'some_block_reason', access: 'suspended' },
      });
      const refused = await start('gmail');
      const second = consent(h.gmail, refused.body.authorizeUrl);
      const full = new OAuthLinking({
        ...h.linking,
        workspacePolicy: {
          canLinkMailbox: () => Promise.resolve({ ok: false, reason: 'some_link_reason' }),
          access: () => Promise.resolve({ state: 'ok', reason: '' }),
        },
      });
      await expect(
        full.complete(handle.db, ctx, {
          kind: 'desktop',
          flowId: refused.body.flowId,
          state: second.state,
          code: second.code!,
        }),
      ).rejects.toMatchObject({
        code: 'capability_unavailable',
        details: { reason: 'some_link_reason' },
      });
    });

    it('refuses a provider whose linking flag is off, at the start and at the callback', async () => {
      const setGmail = (enabled: boolean) =>
        setFeatureFlagOverride(handle.db, { key: 'mailLinkGmail', organizationId: null, enabled });
      try {
        // A flow started while Gmail linking was on completes nothing once it is off.
        const started = await start('gmail');
        expect(started.status).toBe(200);
        const callback = consent(h.gmail, started.body.authorizeUrl);
        await setGmail(false);
        const completed = await post<{ details?: { reason?: string } }>(
          app,
          '/v1/mail/oauth/complete',
          { flowId: started.body.flowId, state: callback.state, code: callback.code },
        );
        expect(completed.status).toBe(422);
        expect(completed.body).toMatchObject({
          code: 'capability_unavailable',
          details: { reason: 'provider_disabled' },
        });
        expect(h.gmail.oauth.calls.authorizationCode).toBe(0);
        expect(await handle.db.select().from(mailboxes)).toEqual([]);

        // No new flow starts, and none is stored.
        await handle.db.delete(oauthFlows);
        const refused = await start('gmail');
        expect(refused.status).toBe(422);
        expect(refused.body).toMatchObject({
          code: 'capability_unavailable',
          details: { reason: 'provider_disabled' },
        });
        expect(await handle.db.select().from(oauthFlows)).toEqual([]);

        // Another provider is not affected; a workspace override turns Gmail back on there.
        expect((await start('microsoft')).status).toBe(200);
        await setFeatureFlagOverride(handle.db, {
          key: 'mailLinkGmail',
          organizationId: identity.organizationId,
          enabled: true,
        });
        const linked = await link('gmail');
        expect(linked.status).toBe(200);

        // Off in the workspace wins over on server-wide; a reconnect of the linked account
        // still goes, bound to it, while another address is refused.
        await setGmail(true);
        await setFeatureFlagOverride(handle.db, {
          key: 'mailLinkGmail',
          organizationId: identity.organizationId,
          enabled: false,
        });
        expect((await start('gmail')).status).toBe(422);
        expect((await start('gmail', { loginHint: 'someone-else@example.com' })).status).toBe(422);
        const reconnect = await start('gmail', { loginHint: h.gmail.address.toUpperCase() });
        expect(reconnect.status).toBe(200);
        const [flow] = await handle.db
          .select()
          .from(oauthFlows)
          .where(eq(oauthFlows.id, reconnect.body.flowId));
        expect(flow!.mailboxId).toBe(linked.body.mailboxId);
        const again = consent(h.gmail, reconnect.body.authorizeUrl);
        const relinked = await post<{ mailboxId: Id<'mbx'> }>(app, '/v1/mail/oauth/complete', {
          flowId: reconnect.body.flowId,
          state: again.state,
          code: again.code,
        });
        expect(relinked).toMatchObject({ status: 200, body: { mailboxId: linked.body.mailboxId } });
      } finally {
        await unsetFeatureFlagOverride(handle.db, 'mailLinkGmail', null);
        await unsetFeatureFlagOverride(handle.db, 'mailLinkGmail', identity.organizationId);
      }
    });

    it("rejects another user's state and another flow's id", async () => {
      const started = await start('gmail');
      const callback = consent(h.gmail, started.body.authorizeUrl);
      const other = await otherIdentity(handle);
      const ctx: RequestContext = {
        deployment: 'embedded',
        userId: other.userId,
        organizationId: other.organizationId,
        actor: `user:${other.userId}`,
        authMethod: 'local',
        role: 'owner',
      };
      const linking = new OAuthLinking(h.linking);
      await expect(
        linking.complete(handle.db, ctx, {
          kind: 'desktop',
          flowId: started.body.flowId,
          state: callback.state,
          code: callback.code!,
        }),
      ).rejects.toMatchObject({ linkCode: 'invalid_flow' });
      const wrongFlow = await post(app, '/v1/mail/oauth/complete', {
        flowId: newId('oaf'),
        state: callback.state,
        code: callback.code,
      });
      expect(wrongFlow.body.details?.reason).toBe('invalid_flow');
      // Neither attempt consumed the owner's flow.
      const ok = await post(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: callback.state,
        code: callback.code,
      });
      expect(ok.status).toBe(200);
    });

    it('refreshes once for concurrent callers and keeps the refresh token', async () => {
      const { body } = await link('gmail');
      h.clock.now += 2 * 3600_000;
      h.gmail.oauth.refreshDelayMs = 50;
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          i % 2 ? h.broker.refresh(body.mailboxId) : h.broker.getCredentials(body.mailboxId),
        ),
      );
      expect(h.gmail.oauth.calls.refreshToken).toBe(1);
      const tokens = new Set(results.map((r) => (r.kind === 'oauth' ? r.accessToken : '')));
      expect(tokens.size).toBe(1);
      // The API accepts the refreshed token.
      const response = await h.gmail.fetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/profile',
        { headers: { authorization: `Bearer ${[...tokens][0]}` } },
      );
      expect(response.status).toBe(200);
      const row = await mailboxRow(body.mailboxId);
      const grant = await openSecret<OAuthGrantSecret>(handle.db, h.broker.cipher, {
        organizationId: row.organizationId,
        owner: row.ownerUserId!,
        id: row.credentialRef as Id<'sec'>,
        kind: SECRET_KIND.oauthGrant,
      });
      expect(grant!.accessToken).toBe([...tokens][0]);
      expect(grant!.refreshToken).toMatch(/^gmail-refresh-/);
    });

    it('marks a mailbox reconnect_required when the grant is revoked', async () => {
      const { body } = await link('gmail');
      h.gmail.oauth.revokeAll();
      const error = await h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).code).toBe('auth_revoked');
      const row = await mailboxRow(body.mailboxId);
      expect(row.status).toBe('reconnect_required');
      expect((await syncStateOf(handle.db, body.mailboxId))?.errorCode).toBe('auth_revoked');
      const calls = h.gmail.oauth.calls.refreshToken;
      await expect(h.broker.getCredentials(body.mailboxId)).rejects.toMatchObject({
        code: 'auth_revoked',
      });
      expect(h.gmail.oauth.calls.refreshToken).toBe(calls);
      const changes = await allChanges(app);
      const last = changes.filter((change) => change.entityId === body.mailboxId).at(-1);
      expect((last?.data as Mailbox).status).toBe('reconnect_required');

      // Linking the same account again replaces the credential and clears the error.
      const oldRef = row.credentialRef;
      const relinked = await link('gmail');
      expect(relinked.body.mailboxId).toBe(body.mailboxId);
      const after = await mailboxRow(body.mailboxId);
      expect(after.status).toBe('connecting');
      expect(after.credentialRef).not.toBe(oldRef);
      expect(
        await handle.db
          .select()
          .from(secrets)
          .where(eq(secrets.id, oldRef as Id<'sec'>)),
      ).toHaveLength(0);
      expect((await syncStateOf(handle.db, body.mailboxId))?.errorCode).toBeNull();
      await expect(h.broker.getCredentials(body.mailboxId)).resolves.toMatchObject({
        kind: 'oauth',
      });
    });

    it('does not mark the mailbox on a transient token endpoint failure', async () => {
      const { body } = await link('gmail');
      h.gmail.oauth.failNext = 1;
      await expect(h.broker.refresh(body.mailboxId)).rejects.toMatchObject({ code: 'network' });
      expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
      await expect(h.broker.refresh(body.mailboxId)).resolves.toMatchObject({ kind: 'oauth' });
    });

    it('links Outlook against the Graph fake and persists rotated refresh tokens', async () => {
      const started = await start('microsoft');
      const url = new URL(started.body.authorizeUrl);
      expect(`${url.origin}${url.pathname}`).toBe(
        'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      );
      expect(url.searchParams.get('scope')).toContain('offline_access');
      expect(url.searchParams.get('scope')).toContain('https://graph.microsoft.com/Mail.ReadWrite');
      const callback = consent(h.graph, started.body.authorizeUrl);
      const { status, body } = await post<{ mailboxId: Id<'mbx'> }>(
        app,
        '/v1/mail/oauth/complete',
        { flowId: started.body.flowId, state: callback.state, code: callback.code },
      );
      expect(status).toBe(200);
      const row = await mailboxRow(body.mailboxId);
      expect(row).toMatchObject({ provider: 'microsoft', oauthClientId: 'microsoft' });
      const read = async () =>
        (await openSecret<OAuthGrantSecret>(handle.db, h.broker.cipher, {
          organizationId: row.organizationId,
          owner: row.ownerUserId!,
          id: row.credentialRef as Id<'sec'>,
          kind: SECRET_KIND.oauthGrant,
        }))!;
      const first = await read();
      await h.broker.refresh(body.mailboxId);
      const second = await read();
      expect(second.refreshToken).not.toBe(first.refreshToken);
      // The old refresh token no longer works; the persisted one does.
      await h.broker.refresh(body.mailboxId);
      expect(h.graph.oauth.calls.refreshToken).toBe(2);
      expect(h.graph.oauth.activeRefreshTokens).toBe(1);
    });

    it('links with a bring-your-own client and marks mailboxes when it is deleted', async () => {
      h.gmail.oauth.registerClient({ clientId: 'my-own-app', redirectUris: 'loopback' });
      const clientId = newId('oac');
      const created = await post<CommandResponse>(app, '/v1/commands', {
        id: newId('cmd'),
        type: 'mail.oauth_client.create',
        payload: { id: clientId, provider: 'gmail', kind: 'desktop', clientId: 'my-own-app' },
      });
      expect(created.body.status).toBe('applied');
      const started = await start('gmail', { oauthClientId: clientId });
      expect(new URL(started.body.authorizeUrl).searchParams.get('client_id')).toBe('my-own-app');
      const callback = consent(h.gmail, started.body.authorizeUrl);
      const { body } = await post<{ mailboxId: Id<'mbx'> }>(app, '/v1/mail/oauth/complete', {
        flowId: started.body.flowId,
        state: callback.state,
        code: callback.code,
      });
      expect((await mailboxRow(body.mailboxId)).oauthClientId).toBe(clientId);
      await h.broker.refresh(body.mailboxId);

      const removed = await post<CommandResponse>(app, '/v1/commands', {
        id: newId('cmd'),
        type: 'mail.oauth_client.delete',
        payload: { id: clientId },
      });
      expect(removed.body.status).toBe('applied');
      await expect(h.broker.refresh(body.mailboxId)).rejects.toMatchObject({
        code: 'auth_revoked',
      });
      expect((await mailboxRow(body.mailboxId)).status).toBe('reconnect_required');
      // Another user's client id is not usable.
      const foreign = await start('gmail', { oauthClientId: newId('oac') });
      expect(foreign.status).toBe(422);
    });

    it('stores a web-application client secret only encrypted', async () => {
      const id = newId('oac');
      const commandId = newId('cmd');
      const created = await post<CommandResponse>(app, '/v1/commands', {
        id: commandId,
        type: 'mail.oauth_client.create',
        payload: {
          id,
          provider: 'gmail',
          kind: 'web',
          clientId: 'web-app',
          clientSecret: 'very-secret-value',
        },
      });
      expect(created.body.status).toBe('applied');
      const stored = await handle.db.select().from(commands).where(eq(commands.id, commandId));
      expect(JSON.stringify(stored)).not.toContain('very-secret-value');
      const rows = await handle.db.select().from(secrets);
      for (const row of rows) {
        expect(Buffer.from(row.ciphertext).toString('latin1')).not.toContain('very-secret-value');
      }
      const resolved = await h.broker.clients.resolve(handle.db, {
        organizationId: identity.organizationId,
        ownerUserId: identity.userId,
        provider: 'gmail',
        oauthClientId: id,
      });
      expect(resolved?.clientSecret).toBe('very-secret-value');
    });

    it("lists the caller's own clients with their linked mailboxes, never a secret", async () => {
      h.gmail.oauth.registerClient({
        clientId: 'my-own-app',
        clientSecret: 'own-app-secret',
        redirectUris: 'loopback',
      });
      // Clients saved by the tests above.
      await handle.db.delete(oauthClients);
      const empty = await app.inject({ method: 'GET', url: '/v1/mail/oauth/clients' });
      expect(OAuthClientsResponse.parse(empty.json())).toEqual({
        clients: [],
        scopes: { gmail: [...REQUESTED_SCOPES.gmail], microsoft: [...REQUESTED_SCOPES.microsoft] },
      });

      const clientId = newId('oac');
      await post<CommandResponse>(app, '/v1/commands', {
        id: newId('cmd'),
        type: 'mail.oauth_client.create',
        payload: {
          id: clientId,
          provider: 'gmail',
          kind: 'desktop',
          clientId: 'my-own-app',
          clientSecret: 'own-app-secret',
        },
      });
      // Someone else's client in another workspace, and a mailbox on the built-in client.
      const other = await otherIdentity(handle);
      await handle.db.insert(oauthClients).values({
        id: newId('oac'),
        organizationId: other.organizationId,
        ownerUserId: other.userId,
        provider: 'gmail',
        kind: 'desktop',
        clientId: 'their-app',
        clientSecretRef: null,
      });
      const { body: linked } = await link('gmail', { oauthClientId: clientId });
      await link('microsoft');

      const response = await app.inject({ method: 'GET', url: '/v1/mail/oauth/clients' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toContain('own-app-secret');
      const { clients } = OAuthClientsResponse.parse(response.json());
      expect(clients).toEqual([
        {
          id: clientId,
          provider: 'gmail',
          kind: 'desktop',
          clientId: 'my-own-app',
          createdAt: expect.any(String) as string,
          mailboxIds: [linked.mailboxId],
        },
      ]);
    });

    it('reports how accounts are linked: built-in clients and own clients', async () => {
      const capabilities = async () =>
        MailLinkingCapability.parse(
          CapabilitiesResponse.parse(
            (await app.inject({ method: 'GET', url: '/v1/capabilities' })).json(),
          ).capabilities.mailLinking,
        );
      expect(await capabilities()).toEqual({
        version: 1,
        builtIn: { gmail: true, microsoft: true },
        ownClients: true,
      });
    });

    // Several server processes share Postgres; the embedded database has a single process.
    it.skipIf(driver.name !== 'postgres')(
      'refreshes once across two broker processes with a rotating provider',
      async () => {
        const { body } = await link('microsoft');
        const other = h.makeBroker();
        other.attach(handle.db);
        h.clock.now += 2 * 3600_000;
        h.graph.oauth.refreshDelayMs = 50;
        const [a, b] = await Promise.all([
          h.broker.getCredentials(body.mailboxId),
          other.getCredentials(body.mailboxId),
        ]);
        expect(h.graph.oauth.calls.refreshToken).toBe(1);
        expect(a).toEqual(b);
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
        // A forced refresh (the provider rejected the token) still goes to the network once.
        await Promise.all([h.broker.refresh(body.mailboxId), other.refresh(body.mailboxId)]);
        expect(h.graph.oauth.calls.refreshToken).toBe(2);
        expect(h.graph.oauth.activeRefreshTokens).toBe(1);
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
      },
    );

    describe('a reconnect while a refresh of the old grant is in flight', () => {
      const storedGrant = async (id: Id<'mbx'>) => {
        const row = await mailboxRow(id);
        return openSecret<OAuthGrantSecret>(handle.db, h.broker.cipher, {
          organizationId: row.organizationId,
          owner: row.ownerUserId!,
          id: row.credentialRef as Id<'sec'>,
          kind: SECRET_KIND.oauthGrant,
        });
      };
      /** A provider adapter stub run through the sync engine's call wrapper. */
      const instrumented = async (id: Id<'mbx'>, getProfile: () => Promise<unknown>) => {
        const { generation } = await h.broker.getCredentials(id);
        return instrument(
          { provider: 'gmail', capabilities: {}, getProfile } as unknown as MailAdapter,
          {
            mailboxId: id,
            bucket: { take: () => Promise.resolve() } as unknown as TokenBucket,
            credentials: h.broker,
            authKind: 'oauth',
            signal: new AbortController().signal,
            ...(generation ? { generation } : {}),
          },
        );
      };
      /** A promise pair: `gate` opens with `release`, `reached` once a hook arrived. */
      const checkpoint = () => {
        let release!: () => void;
        let arrive!: () => void;
        const gate = new Promise<void>((done) => (release = done));
        const reached = new Promise<void>((done) => (arrive = done));
        return { gate, release, reached, arrive };
      };

      it('ignores invalid_grant from the old grant and keeps the new one', async () => {
        const { body } = await link('gmail');
        const held = h.gmail.oauth.holdRefresh();
        const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
        await held.reached;
        await link('gmail');
        const grant = await storedGrant(body.mailboxId);
        held.release('invalid_grant');
        const outcome = await old;
        const row = await mailboxRow(body.mailboxId);
        expect(row.status).toBe('connecting');
        expect((await syncStateOf(handle.db, body.mailboxId))?.errorCode).toBeNull();
        expect(outcome).toMatchObject({ kind: 'oauth' });
        expect(await storedGrant(body.mailboxId)).toEqual(grant);
        await expect(h.broker.getCredentials(body.mailboxId)).resolves.toMatchObject({
          accessToken: grant!.accessToken,
        });
      });

      it('drops tokens from the old grant arriving after the reconnect', async () => {
        const { body } = await link('microsoft');
        const held = h.graph.oauth.holdRefresh();
        const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
        await held.reached;
        await link('microsoft');
        const grant = await storedGrant(body.mailboxId);
        held.release();
        await expect(old).resolves.toMatchObject({
          kind: 'oauth',
          accessToken: grant!.accessToken,
        });
        expect(await storedGrant(body.mailboxId)).toEqual(grant);
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
        await expect(h.broker.getCredentials(body.mailboxId)).resolves.toMatchObject({
          accessToken: grant!.accessToken,
        });
      });

      it('keeps a call through the sync wrapper going on the new grant', async () => {
        const { body } = await link('gmail');
        const held = h.gmail.oauth.holdRefresh();
        let calls = 0;
        const adapter = await instrumented(body.mailboxId, () => {
          calls += 1;
          if (calls === 1) return Promise.reject(new ProviderError('auth_expired', 'expired'));
          return Promise.resolve({ address: 'user@cophrase.test', displayName: null });
        });
        const call = adapter.getProfile().catch((e: unknown) => e);
        await held.reached;
        await link('gmail');
        held.release('invalid_grant');
        await expect(call).resolves.toMatchObject({ address: 'user@cophrase.test' });
        expect(calls).toBe(2);
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
      });

      it('does not invalidate on a revocation answered for the replaced credential', async () => {
        const { body } = await link('gmail');
        const adapter = await instrumented(body.mailboxId, async () => {
          await link('gmail');
          throw new ProviderError('auth_revoked', 'revoked');
        });
        const error = await adapter.getProfile().catch((e: unknown) => e);
        expect(error).not.toBeInstanceOf(CredentialFailure);
        expect(error).toMatchObject({ code: 'network' });
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
      });

      it('adds no database read to a provider call', async () => {
        const { body } = await link('gmail');
        const adapter = await instrumented(body.mailboxId, () =>
          Promise.resolve({ address: 'user@cophrase.test', displayName: null }),
        );
        const select = vi.spyOn(handle.db, 'select');
        await adapter.getProfile();
        await adapter.getProfile();
        expect(select).not.toHaveBeenCalled();
        select.mockRestore();
      });

      it('still invalidates a revocation of the current credential', async () => {
        const { body } = await link('gmail');
        const adapter = await instrumented(body.mailboxId, () =>
          Promise.reject(new ProviderError('auth_revoked', 'revoked')),
        );
        await expect(adapter.getProfile()).rejects.toBeInstanceOf(CredentialFailure);
        expect((await mailboxRow(body.mailboxId)).status).toBe('reconnect_required');
      });

      it('still invalidates when the new grant is refused too', async () => {
        const { body } = await link('gmail');
        const held = h.gmail.oauth.holdRefresh();
        const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
        await held.reached;
        await link('gmail');
        h.gmail.oauth.revokeAll();
        // The new grant's access token has expired, so the restart refreshes it and is refused.
        h.clock.now += 2 * 3600_000;
        held.release('invalid_grant');
        expect(await old).toMatchObject({ code: 'auth_revoked' });
        expect((await mailboxRow(body.mailboxId)).status).toBe('reconnect_required');
      });

      it('does not make a later refresh wait for the old one', async () => {
        const { body } = await link('gmail');
        const held = h.gmail.oauth.holdRefresh();
        const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
        await held.reached;
        await link('gmail');
        const refreshed = await Promise.race([
          h.broker.refresh(body.mailboxId),
          new Promise((resolve) => setTimeout(() => resolve('stuck'), 1000)),
        ]);
        held.release('invalid_grant');
        await old;
        expect(refreshed).toMatchObject({ kind: 'oauth' });
      });

      it('restarts a refresh that read the mailbox before the reconnect', async () => {
        const { body } = await link('gmail');
        const resolve = h.broker.clients.resolve.bind(h.broker.clients);
        const point = checkpoint();
        const spy = vi
          .spyOn(h.broker.clients, 'resolve')
          .mockImplementationOnce(async (...args) => {
            point.arrive();
            await point.gate;
            return resolve(...args);
          });
        const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
        await point.reached;
        await link('gmail');
        const grant = await storedGrant(body.mailboxId);
        point.release();
        await expect(old).resolves.toMatchObject({ kind: 'oauth' });
        spy.mockRestore();
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
        expect((await storedGrant(body.mailboxId))?.refreshToken).toBe(grant!.refreshToken);
      });

      it('does not keep serving a token read from the old credential', async () => {
        const { body } = await link('gmail');
        const decrypt = h.broker.cipher.decrypt.bind(h.broker.cipher);
        const point = checkpoint();
        const spy = vi.spyOn(h.broker.cipher, 'decrypt').mockImplementationOnce(async (...args) => {
          const opened = await decrypt(...args);
          point.arrive();
          await point.gate;
          return opened;
        });
        h.broker.forget(body.mailboxId);
        const old = h.broker.getCredentials(body.mailboxId);
        await point.reached;
        await link('gmail');
        const grant = await storedGrant(body.mailboxId);
        point.release();
        await old;
        spy.mockRestore();
        await expect(h.broker.getCredentials(body.mailboxId)).resolves.toMatchObject({
          accessToken: grant!.accessToken,
        });
      });

      it('reads the new credential when the old secret vanishes under getCredentials', async () => {
        const { body } = await link('gmail');
        h.broker.forget(body.mailboxId);
        const select = handle.db.select.bind(handle.db) as () => {
          from: (table: unknown) => { where: (where: unknown) => Promise<unknown[]> };
        };
        // The mailbox row is read, then the reconnect commits, then the secret is looked up.
        const spy = vi.spyOn(handle.db, 'select').mockImplementationOnce((() => ({
          from: (table: unknown) => ({
            where: async (where: unknown) => {
              const rows = await select().from(table).where(where);
              await link('gmail');
              return rows;
            },
          }),
        })) as never);
        const credentials = await h.broker.getCredentials(body.mailboxId);
        spy.mockRestore();
        const grant = await storedGrant(body.mailboxId);
        expect(credentials).toMatchObject({ accessToken: grant!.accessToken });
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
      });
    });

    // The refresh holds a transaction across the token request. PGlite has one connection, so a
    // reconnect queues behind it here instead of committing during the request (Postgres runs
    // the tests above in this mode).
    describe('a reconnect racing a refresh under the cross-process lock', () => {
      beforeEach(() => boot({ crossProcessLock: true }));

      const storedRefreshToken = async (id: Id<'mbx'>) => {
        const row = await mailboxRow(id);
        const grant = await openSecret<OAuthGrantSecret>(handle.db, h.broker.cipher, {
          organizationId: row.organizationId,
          owner: row.ownerUserId!,
          id: row.credentialRef as Id<'sec'>,
          kind: SECRET_KIND.oauthGrant,
        });
        return grant!.refreshToken;
      };

      it.each([['invalid_grant'], [undefined]] as const)(
        'keeps the new grant when the old refresh answers %s',
        async (answer) => {
          const { body } = await link('microsoft');
          const before = await storedRefreshToken(body.mailboxId);
          const held = h.graph.oauth.holdRefresh();
          const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
          await held.reached;
          const relinked = link('microsoft');
          await new Promise((resolve) => setTimeout(resolve, 50));
          held.release(answer);
          await Promise.all([old, relinked]);
          expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
          expect((await syncStateOf(handle.db, body.mailboxId))?.errorCode).toBeNull();
          const after = await storedRefreshToken(body.mailboxId);
          expect(after).not.toBe(before);
          await expect(h.broker.getCredentials(body.mailboxId)).resolves.toMatchObject({
            kind: 'oauth',
          });
        },
      );

      it('restarts a refresh that waited while the reconnect committed', async () => {
        const { body } = await link('gmail');
        const resolve = h.broker.clients.resolve.bind(h.broker.clients);
        let release!: () => void;
        let arrive!: () => void;
        const gate = new Promise<void>((done) => (release = done));
        const reached = new Promise<void>((done) => (arrive = done));
        const spy = vi
          .spyOn(h.broker.clients, 'resolve')
          .mockImplementationOnce(async (...args) => {
            arrive();
            await gate;
            return resolve(...args);
          });
        const old = h.broker.refresh(body.mailboxId).catch((e: unknown) => e);
        await reached;
        await link('gmail');
        release();
        await expect(old).resolves.toMatchObject({ kind: 'oauth' });
        spy.mockRestore();
        expect((await mailboxRow(body.mailboxId)).status).toBe('connecting');
      });
    });

    it('binds ciphertext to its row and owner', async () => {
      const first = await link('gmail');
      const second = await link('microsoft');
      const a = await mailboxRow(first.body.mailboxId);
      const b = await mailboxRow(second.body.mailboxId);
      const ref = {
        organizationId: a.organizationId,
        owner: a.ownerUserId!,
        id: a.credentialRef as Id<'sec'>,
        kind: SECRET_KIND.oauthGrant,
      };
      expect(
        await openSecret(handle.db, h.broker.cipher, { ...ref, owner: newId('usr') }),
      ).toBeUndefined();
      expect(
        await openSecret(handle.db, h.broker.cipher, { ...ref, kind: SECRET_KIND.imapPassword }),
      ).toBeUndefined();
      // Copy B's ciphertext into A's row: it no longer opens, and A must be re-linked.
      const [secretB] = await handle.db
        .select()
        .from(secrets)
        .where(eq(secrets.id, b.credentialRef as Id<'sec'>));
      await handle.db
        .update(secrets)
        .set({ ciphertext: secretB!.ciphertext })
        .where(eq(secrets.id, ref.id));
      await expect(openSecret(handle.db, h.broker.cipher, ref)).rejects.toBeInstanceOf(
        SecretUnreadableError,
      );
      h.broker.forget(first.body.mailboxId);
      await expect(h.broker.getCredentials(first.body.mailboxId)).rejects.toMatchObject({
        code: 'auth_revoked',
      });
      expect((await mailboxRow(first.body.mailboxId)).status).toBe('reconnect_required');
      expect((await syncStateOf(handle.db, first.body.mailboxId))?.errorCode).toBe('auth_failed');
    });

    it('reads old key versions, re-encrypts with the current key, and flags unknown keys', async () => {
      const { body } = await link('gmail');
      const row = await mailboxRow(body.mailboxId);
      const ref = {
        organizationId: row.organizationId,
        owner: row.ownerUserId!,
        id: row.credentialRef as Id<'sec'>,
        kind: SECRET_KIND.oauthGrant,
      };
      const version = async () =>
        (await handle.db.select().from(secrets).where(eq(secrets.id, ref.id)))[0]!.keyVersion;
      expect(await version()).toBe(2);
      const before = await openSecret<OAuthGrantSecret>(handle.db, h.broker.cipher, ref);
      const rotated = createKeyCipher(randomBytes(32), {
        keyVersion: 3,
        previous: [{ version: 2, key: h.key }],
      });
      expect(await openSecret(handle.db, rotated, ref)).toEqual(before);
      expect(await version()).toBe(3);
      // The retired key alone cannot read it any more: a key version the server lacks is a
      // configuration problem, so the mailbox is not marked for re-linking.
      await expect(openSecret(handle.db, h.broker.cipher, ref)).rejects.toBeInstanceOf(
        KeyUnavailableError,
      );
      h.broker.forget(body.mailboxId);
      await expect(h.broker.getCredentials(body.mailboxId)).rejects.toBeInstanceOf(
        KeyUnavailableError,
      );
      expect((await mailboxRow(body.mailboxId)).status).not.toBe('reconnect_required');
    });

    it('a failure loading keys (database, configuration) never marks the mailbox', async () => {
      const { body } = await link('gmail');
      const real = createKeyCipher(h.key);
      const failing: SecretCipher = {
        encrypt: (plaintext, binding) => real.encrypt(plaintext, binding),
        decrypt: () => Promise.reject(new Error('connection reset')),
      };
      const broker = h.makeBroker(failing);
      broker.attach(handle.db);
      await expect(broker.getCredentials(body.mailboxId)).rejects.toThrow('connection reset');
      await expect(broker.refresh(body.mailboxId)).rejects.toThrow('connection reset');
      expect((await mailboxRow(body.mailboxId)).status).not.toBe('reconnect_required');
    });

    it('moves to envelope encryption with no re-linking', async () => {
      // Earlier tests' credentials (their mailboxes are gone) would count as direct-format rows.
      await handle.db.delete(secrets);
      const { body } = await link('gmail');
      // A second mailbox nobody reads before the sweep.
      await link('microsoft');
      const row = await mailboxRow(body.mailboxId);
      const ref = row.credentialRef as Id<'sec'>;
      const stored = async () =>
        (await handle.db.select().from(secrets).where(eq(secrets.id, ref)))[0]!;
      expect((await stored()).ciphertext[0]).toBe(DIRECT_FORMAT);
      expect(await countDirectFormatSecrets(handle.db)).toBe(2);
      const before = await h.broker.getCredentials(body.mailboxId);

      // The server with master keys too: envelope encryption reading the direct format.
      const master = createEnvKeyProvider([{ version: 1, key: randomBytes(32) }]);
      const withEnvelope = (direct?: SecretCipher) => {
        const broker = h.makeBroker(
          createEnvelopeCipher({ keys: new OrganizationKeys({ provider: master }), direct }),
        );
        broker.attach(handle.db);
        return broker;
      };
      const broker = withEnvelope(createKeyCipher(h.key));
      expect(await broker.getCredentials(body.mailboxId)).toMatchObject({
        kind: 'oauth',
        accessToken: (before as { accessToken: string }).accessToken,
      });
      expect((await stored()).ciphertext[0]).toBe(ENVELOPE_FORMAT);
      // The sweep takes the rest (the IMAP password nobody read yet).
      const cipher = broker.cipher;
      expect(isEnvelopeCipher(cipher)).toBe(true);
      const swept = await resealDirectFormatSecrets(handle.db, cipher as EnvelopeCipher);
      expect(swept).toEqual({ resealed: 1, unreadable: 0, blocked: 0, remaining: 0 });
      // The direct-format key can go now.
      const without = withEnvelope();
      expect(await without.getCredentials(body.mailboxId)).toMatchObject({ kind: 'oauth' });
      expect((await mailboxRow(body.mailboxId)).status).not.toBe('reconnect_required');

      // A server started with the wrong master key fails loudly but marks nothing.
      const wrong = h.makeBroker(
        createEnvelopeCipher({
          keys: new OrganizationKeys({
            provider: createEnvKeyProvider([{ version: 1, key: randomBytes(32) }]),
          }),
        }),
      );
      wrong.attach(handle.db);
      await expect(wrong.getCredentials(body.mailboxId)).rejects.toBeInstanceOf(
        KeyUnavailableError,
      );
      expect((await mailboxRow(body.mailboxId)).status).not.toBe('reconnect_required');
    });

    it('removes the stored credential (mailbox removal)', async () => {
      const { body } = await link('gmail');
      const ref = (await mailboxRow(body.mailboxId)).credentialRef as Id<'sec'>;
      await h.broker.remove(body.mailboxId);
      await h.broker.remove(body.mailboxId);
      expect(await handle.db.select().from(secrets).where(eq(secrets.id, ref))).toHaveLength(0);
      await expect(h.broker.getCredentials(body.mailboxId)).rejects.toMatchObject({
        code: 'auth_revoked',
      });
    });
  });

  describe.skipIf(!driver.enabled)(`web OAuth callback on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let h: Harness;
    const logLines: string[] = [];

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      const identity = await ensureLocalIdentity(handle.db);
      h = harness();
      app = await createServer({
        config: loadServerConfig({ NODE_ENV: 'test' }),
        network: { publicUrl: PUBLIC_URL },
        db: handle.db,
        modules: [createMailModule({ linking: h.linking })],
        deployment: 'remote',
        localIdentityPolicy: { allowed: true },
        serverIdentity: localServerIdentity('remote', { allowed: true }, identity),
        logger: {
          level: 'info',
          stream: new Writable({
            write(chunk: Buffer, _encoding, done) {
              logLines.push(chunk.toString('utf8'));
              done();
            },
          }),
        },
      });
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    it('completes a web flow at /connect/callback and redirects to the app', async () => {
      const desktop = await post(app, '/v1/mail/oauth/gmail/start', {
        client: 'desktop',
        redirectUri: REDIRECT,
      });
      expect(desktop.status).toBe(400);
      const mismatch = await post(app, '/v1/mail/oauth/gmail/start', {
        client: 'web',
        redirectUri: `${PUBLIC_URL}/connect/callback/google/`,
      });
      expect(mismatch.status).toBe(400);
      const started = await post<{ authorizeUrl: string; redirectUri: string }>(
        app,
        '/v1/mail/oauth/gmail/start',
        { client: 'web' },
      );
      expect(started.status).toBe(200);
      expect(started.body.redirectUri).toBe(`${PUBLIC_URL}/connect/callback/google`);
      expect(new URL(started.body.authorizeUrl).searchParams.get('client_id')).toBe(
        WEB_CLIENT.clientId,
      );
      const back = new URL(h.gmail.oauth.authorize(started.body.authorizeUrl));
      const response = await app.inject({ method: 'GET', url: `${back.pathname}${back.search}` });
      expect(response.statusCode).toBe(302);
      // The request log names the route but never the code or the state.
      const logged = logLines.join('');
      expect(logged).toContain('/connect/callback/:provider?[redacted]');
      expect(logged).not.toContain(back.searchParams.get('code')!);
      expect(logged).not.toContain(back.searchParams.get('state')!);
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['cache-control']).toBe('no-store');
      const location = new URL(response.headers.location as string);
      expect(`${location.origin}${location.pathname}`).toBe(`${PUBLIC_URL}/settings/accounts`);
      expect(location.searchParams.get('linked')).toMatch(/^mbx_/);

      const replay = await app.inject({ method: 'GET', url: `${back.pathname}${back.search}` });
      expect(new URL(replay.headers.location as string).searchParams.get('linkError')).toBe(
        'invalid_flow',
      );
      // A flow started for Gmail cannot complete at another provider's callback.
      const other = await post<{ authorizeUrl: string }>(app, '/v1/mail/oauth/gmail/start', {
        client: 'web',
      });
      const otherBack = new URL(h.gmail.oauth.authorize(other.body.authorizeUrl));
      const crossed = await app.inject({
        method: 'GET',
        url: `/connect/callback/microsoft${otherBack.search}`,
      });
      expect(new URL(crossed.headers.location as string).searchParams.get('linkError')).toBe(
        'invalid_flow',
      );
    });
  });
}
