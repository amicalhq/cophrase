// SPDX-License-Identifier: AGPL-3.0-only

// Scopes and linking for calendar: the whole product's scope set, capabilities derived only
// from what was granted (granular Google consent, Microsoft consent missing scopes), services
// and `mail.mailbox.set_services`, "Connect calendar", re-consent that never narrows mail, and
// a calendar scope refusal that turns calendar off without touching mail. All on the OAuth fakes.
import { loadServerConfig } from '@cophrase/config';
import type { CommandResponse, Mailbox } from '@cophrase/contracts';
import {
  jobs,
  secrets,
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  GMAIL_SCOPES,
  GOOGLE_SCOPES,
  GRAPH_SCOPES,
  ProviderError,
  REQUESTED_SCOPES,
} from '@cophrase/mail-providers';
import { GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { GraphFake } from '@cophrase/mail-providers/graph/fake';
import { createServer, localServerIdentity } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKeyCipher } from '../src/broker/secrets.ts';
import { createSelfBroker } from '../src/broker/self-broker.ts';
import type { LinkingOptions } from '../src/linking/options.ts';
import {
  calendarAccessRevoker,
  isolateServicesHook,
  type ServicesChange,
} from '../src/linking/services.ts';
import { createMailModule } from '../src/module.ts';
import { OAuthClientResolver } from '../src/oauth/clients.ts';
import { oauthFlows } from '../src/oauth-schema.ts';
import { isCalendarScopeRefusal } from '@cophrase/mail-providers';
import { mailboxes } from '../src/schema.ts';
import { DRIVERS, allChanges, createMailDatabase, otherIdentity } from './helpers.ts';

const DESKTOP_CLIENT = { clientId: 'desktop-client.apps.test', clientSecret: 'desktop-not-secret' };
const MS_CLIENT = { clientId: 'ms-public-client' };
const REDIRECT = 'http://127.0.0.1:53111/callback';

/**
 * Two accounts per provider on the same shared OAuth client: each fake is one user with its own
 * consent memory and profile. `signedIn` picks the account the browser is signed in to; the
 * token endpoint and API traffic go to that account's fake.
 */
function harness() {
  const googleClient = { ...DESKTOP_CLIENT, redirectUris: 'loopback' as const };
  const msClient = { ...MS_CLIENT, redirectUris: 'loopback' as const };
  const gmail = new GmailFake({ oauth: { clients: [googleClient] } });
  const gmailOther = new GmailFake({
    address: 'other@cophrase.test',
    oauth: { clients: [googleClient] },
  });
  const graph = new GraphFake({ oauth: { clients: [msClient] } });
  const graphOther = new GraphFake({
    address: 'other@outlook.com',
    oauth: { clients: [msClient] },
  });
  const signedIn = { gmail: 'self' as 'self' | 'other', microsoft: 'self' as 'self' | 'other' };
  const accounts = {
    gmail: () => (signedIn.gmail === 'self' ? gmail : gmailOther),
    microsoft: () => (signedIn.microsoft === 'self' ? graph : graphOther),
  };
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const host = new URL(url).hostname;
    return host === 'login.microsoftonline.com' || host === new URL(graph.baseUrl).hostname
      ? accounts.microsoft().fetch(input, init)
      : accounts.gmail().fetch(input, init);
  };
  const cipher = createKeyCipher(randomBytes(32));
  const broker = createSelfBroker({
    cipher,
    clients: new OAuthClientResolver({
      builtIn: { 'google-desktop': DESKTOP_CLIENT, microsoft: MS_CLIENT },
      cipher,
    }),
    fetch,
  });
  const changes: ServicesChange[] = [];
  const hookErrors: { reason: string; error: unknown }[] = [];
  const hook = { fail: false };
  const linking: LinkingOptions = {
    broker,
    publicUrl: 'http://localhost:8080',
    graphBaseUrl: graph.baseUrl,
    // As composition wires it: calendar-side failures are isolated and deferred.
    onServicesChanged: isolateServicesHook(
      async (tx, change) => {
        if (hook.fail) {
          // A failing statement aborts only the hook's savepoint.
          await tx.execute(sql`select 1 / 0`);
        }
        changes.push(change);
      },
      (error, change) => {
        hookErrors.push({ reason: change.reason, error });
      },
    ),
  };
  return {
    gmail,
    gmailOther,
    graph,
    graphOther,
    signedIn,
    accounts,
    broker,
    linking,
    changes,
    hookErrors,
    hook,
  };
}

async function post<T>(app: FastifyInstance, url: string, payload: unknown) {
  const response = await app.inject({ method: 'POST', url, payload: payload as object });
  return {
    status: response.statusCode,
    body: response.json<T & { code?: string; details?: { reason?: string } }>(),
  };
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`linking scopes on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let h: ReturnType<typeof harness>;

    const fakeOf = (provider: 'gmail' | 'microsoft') => h.accounts[provider]();

    /** Completes a started flow: consent on the fake (unticking `decline`), then the hand-back. */
    const finish = async (
      provider: 'gmail' | 'microsoft',
      started: { flowId: Id<'oaf'>; authorizeUrl: string },
      decline: string[] = [],
      edit?: (url: URL) => void,
    ) => {
      const url = new URL(started.authorizeUrl);
      edit?.(url);
      const back = new URL(fakeOf(provider).oauth.authorize(url.href, { decline }));
      return post<{ mailboxId: Id<'mbx'> }>(app, '/v1/mail/oauth/complete', {
        flowId: started.flowId,
        state: back.searchParams.get('state'),
        code: back.searchParams.get('code') ?? undefined,
      });
    };

    const start = async (provider: 'gmail' | 'microsoft') => {
      const response = await post<{ flowId: Id<'oaf'>; authorizeUrl: string }>(
        app,
        `/v1/mail/oauth/${provider}/start`,
        { client: 'desktop', redirectUri: REDIRECT },
      );
      expect(response.status).toBe(200);
      return response.body;
    };

    const link = async (
      provider: 'gmail' | 'microsoft',
      decline: string[] = [],
      edit?: (url: URL) => void,
    ) => finish(provider, await start(provider), decline, edit);

    const startCalendar = async (mailboxId: Id<'mbx'>, body: object = {}) =>
      post<{ flowId: Id<'oaf'>; authorizeUrl: string }>(
        app,
        `/v1/mail/mailboxes/${mailboxId}/oauth/calendar/start`,
        { client: 'desktop', redirectUri: REDIRECT, ...body },
      );

    const setServices = (mailboxId: Id<'mbx'>, services: string[]) =>
      post<CommandResponse>(app, '/v1/commands', {
        id: newId('cmd'),
        type: 'mail.mailbox.set_services',
        payload: { mailboxId, services },
      });

    const row = async (id: Id<'mbx'>) =>
      (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id)))[0]!;

    const lastUpsert = async (id: Id<'mbx'>) =>
      (await allChanges(app))
        .filter((change) => change.entity === 'mailbox' && change.entityId === id)
        .at(-1)?.data as Mailbox;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      identity = await ensureLocalIdentity(handle.db);
    });
    beforeEach(async () => {
      await app?.close();
      await handle.db.delete(mailboxes);
      await handle.db.delete(oauthFlows);
      await handle.db.delete(jobs);
      h = harness();
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      app = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [createMailModule({ linking: h.linking })],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, identity),
      });
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    it('Gmail with every scope granted: calendar on by default, Meet, guest-update choice', async () => {
      const started = await start('gmail');
      const q = new URL(started.authorizeUrl).searchParams;
      expect(q.get('scope')!.split(' ')).toEqual([...REQUESTED_SCOPES.gmail]);
      expect(q.get('include_granted_scopes')).toBe('true');
      const linked = await finish('gmail', started);
      expect(linked.status).toBe(200);
      const mailbox = await row(linked.body.mailboxId);
      expect(mailbox.capabilities).toMatchObject({
        write: true,
        send: true,
        draftSync: 'provider',
        calendar: { read: true, write: true, conference: 'meet', sendUpdatesChoice: true },
        contacts: true,
      });
      expect(mailbox.services).toEqual(['mail', 'calendar']);
      const upsert = await lastUpsert(linked.body.mailboxId);
      expect(upsert.services).toEqual(['mail', 'calendar']);
      expect(upsert.capabilities.calendar?.write).toBe(true);
      expect(h.changes).toEqual([
        {
          mailbox: { id: linked.body.mailboxId, organizationId: mailbox.organizationId },
          before: ['mail'],
          after: ['mail', 'calendar'],
          reason: 'granted',
        },
      ]);
    });

    it('granular Google consent: declined calendar and contacts still link mail; "Connect calendar" adds calendar alone', async () => {
      const linked = await link('gmail', [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.contacts]);
      expect(linked.status).toBe(200);
      const mailboxId = linked.body.mailboxId;
      const before = await row(mailboxId);
      expect(before.capabilities).toMatchObject({ write: true, send: true });
      expect(before.capabilities.calendar).toBeUndefined();
      expect(before.services).toEqual(['mail']);
      expect((await lastUpsert(mailboxId)).services).toEqual(['mail']);
      expect(h.changes).toEqual([]);

      // Calendar cannot be switched on without the grant.
      const refused = await setServices(mailboxId, ['mail', 'calendar']);
      expect(refused.body).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request', details: { reason: 'calendar_not_granted' } },
      });

      // "Connect calendar": the mailbox's client and address, calendar scope only, incremental.
      const started = await startCalendar(mailboxId);
      expect(started.status).toBe(200);
      const q = new URL(started.body.authorizeUrl).searchParams;
      expect(q.get('client_id')).toBe(DESKTOP_CLIENT.clientId);
      expect(q.get('scope')).toBe(GOOGLE_SCOPES.calendar);
      expect(q.get('include_granted_scopes')).toBe('true');
      expect(q.get('login_hint')).toBe(h.gmail.address);
      const connected = await finish('gmail', started.body);
      expect(connected.status).toBe(200);
      expect(connected.body.mailboxId).toBe(mailboxId);
      const after = await row(mailboxId);
      // Mail kept (the grant carries the earlier scopes), calendar added and on.
      expect(after.capabilities).toMatchObject({
        write: true,
        send: true,
        draftSync: 'provider',
        calendar: { read: true, write: true, conference: 'meet' },
      });
      expect(after.services).toEqual(['mail', 'calendar']);
      expect(after.status).toBe(before.status);
      // One grant at a time: the old secret is replaced.
      expect(after.credentialRef).not.toBe(before.credentialRef);
      expect(
        await handle.db
          .select()
          .from(secrets)
          .where(eq(secrets.id, before.credentialRef as Id<'sec'>)),
      ).toHaveLength(0);
      expect(h.changes.map((change) => change.reason)).toEqual(['granted']);
      expect((await lastUpsert(mailboxId)).services).toEqual(['mail', 'calendar']);
    });

    it('Microsoft consent missing scopes: mail links without calendar; "Connect calendar" asks the whole set', async () => {
      const linked = await link('microsoft', [
        GRAPH_SCOPES.calendarsReadWrite,
        GRAPH_SCOPES.calendarsReadWriteShared,
        GRAPH_SCOPES.contacts,
        GRAPH_SCOPES.mailboxSettings,
      ]);
      expect(linked.status).toBe(200);
      const mailboxId = linked.body.mailboxId;
      expect((await row(mailboxId)).capabilities).toMatchObject({
        write: true,
        send: true,
        // Contacts.ReadWrite declined: contact photos stay off (the UI offers a reconnect).
        contacts: false,
      });
      expect((await row(mailboxId)).capabilities.calendar).toBeUndefined();
      expect((await row(mailboxId)).services).toEqual(['mail']);

      const started = await startCalendar(mailboxId);
      expect(started.status).toBe(200);
      const q = new URL(started.body.authorizeUrl).searchParams;
      expect(q.get('scope')!.split(' ')).toEqual([...REQUESTED_SCOPES.microsoft]);
      expect(q.get('include_granted_scopes')).toBeNull();
      expect(q.get('login_hint')).toBe(h.graph.address);
      // Bound to the account: no account picker; a work domain gets no domain hint.
      expect(q.get('prompt')).toBeNull();
      expect(q.get('domain_hint')).toBeNull();
      expect((await finish('microsoft', started.body)).body.mailboxId).toBe(mailboxId);
      expect((await row(mailboxId)).capabilities.calendar).toEqual({
        read: true,
        write: true,
        conference: null,
        sendUpdatesChoice: false,
      });
      expect((await row(mailboxId)).services).toEqual(['mail', 'calendar']);
    });

    it('a re-consent never narrows mail: a grant without a mail scope is refused and the old one kept', async () => {
      const linked = await link('gmail');
      const mailboxId = linked.body.mailboxId;
      const before = await row(mailboxId);

      // Unticking gmail.modify on a re-consent changes nothing: include_granted_scopes keeps it.
      const kept = await link('gmail', [GMAIL_SCOPES.modify]);
      expect(kept.body.mailboxId).toBe(mailboxId);
      expect((await row(mailboxId)).capabilities).toMatchObject({ write: true, send: true });

      // A grant that really lacks it (no incremental flag, modify unticked, read-only kept).
      const revision = (await row(mailboxId)).revision;
      const credentialRef = (await row(mailboxId)).credentialRef;
      const narrowed = await link('gmail', [GMAIL_SCOPES.modify], (url) => {
        url.searchParams.delete('include_granted_scopes');
        url.searchParams.set(
          'scope',
          `${GMAIL_SCOPES.readonly} ${url.searchParams.get('scope') ?? ''}`,
        );
      });
      expect(narrowed.status).toBe(400);
      expect(narrowed.body.details?.reason).toBe('scope_missing');
      const after = await row(mailboxId);
      expect(after.capabilities).toEqual(before.capabilities);
      expect(after.services).toEqual(['mail', 'calendar']);
      expect(after.revision).toBe(revision);
      expect(after.credentialRef).toBe(credentialRef);
      const stored = await handle.db
        .select()
        .from(secrets)
        .where(eq(secrets.id, credentialRef as Id<'sec'>));
      expect(stored).toHaveLength(1);

      // Once the old grant is dead the new one is all there is: it is taken as granted.
      await handle.db
        .update(mailboxes)
        .set({ status: 'reconnect_required' })
        .where(eq(mailboxes.id, mailboxId));
      const relinked = await link('gmail', [GMAIL_SCOPES.modify], (url) => {
        url.searchParams.delete('include_granted_scopes');
        url.searchParams.set('scope', `${GMAIL_SCOPES.readonly} ${GOOGLE_SCOPES.calendar}`);
      });
      expect(relinked.status).toBe(200);
      expect((await row(mailboxId)).capabilities).toMatchObject({ write: false, send: false });
      expect((await row(mailboxId)).status).toBe('connecting');
    });

    it('a re-consent without calendar turns calendar off and keeps mail', async () => {
      const mailboxId = (await link('microsoft')).body.mailboxId;
      expect((await row(mailboxId)).services).toEqual(['mail', 'calendar']);
      const again = await link('microsoft', [GRAPH_SCOPES.calendarsReadWrite]);
      expect(again.body.mailboxId).toBe(mailboxId);
      const after = await row(mailboxId);
      expect(after.capabilities).toMatchObject({ write: true, send: true });
      expect(after.capabilities.calendar).toBeUndefined();
      expect(after.services).toEqual(['mail']);
      expect(h.changes.map((change) => change.reason)).toEqual(['granted', 'scope_missing']);
      expect((await lastUpsert(mailboxId)).capabilities.calendar).toBeUndefined();
    });

    it('set_services toggles calendar per account; a re-consent keeps it off', async () => {
      const mailboxId = (await link('gmail')).body.mailboxId;
      const organizationId = (await row(mailboxId)).organizationId;
      h.changes.length = 0;

      const off = await setServices(mailboxId, ['mail']);
      expect(off.body).toMatchObject({
        status: 'applied',
        result: { mailboxId, services: ['mail'] },
      });
      expect((await row(mailboxId)).services).toEqual(['mail']);
      expect((await row(mailboxId)).capabilities.calendar?.read).toBe(true);
      expect((await lastUpsert(mailboxId)).services).toEqual(['mail']);
      expect(h.changes).toEqual([
        {
          mailbox: { id: mailboxId, organizationId },
          before: ['mail', 'calendar'],
          after: ['mail'],
          reason: 'user',
        },
      ]);

      // The same value again is a no-op.
      const revision = (await row(mailboxId)).revision;
      expect((await setServices(mailboxId, ['mail'])).body.status).toBe('applied');
      expect((await row(mailboxId)).revision).toBe(revision);
      expect(h.changes).toHaveLength(1);

      // Re-consent with calendar still granted respects the user's choice.
      await link('gmail');
      expect((await row(mailboxId)).services).toEqual(['mail']);
      expect(h.changes).toHaveLength(1);

      const on = await setServices(mailboxId, ['calendar', 'mail']);
      expect(on.body).toMatchObject({
        status: 'applied',
        result: { services: ['mail', 'calendar'] },
      });
      expect(h.changes.at(-1)?.reason).toBe('user');

      // `mail` cannot be turned off, and other users' or unknown mailboxes are not found.
      const noMail = await setServices(mailboxId, ['calendar']);
      expect(noMail.status).toBe(400);
      const unknown = await setServices(newId('mbx'), ['mail']);
      expect(unknown.body).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
    });

    it('a mail-only link re-consents once ("Allow changes") and gets calendar', async () => {
      // A grant with mail scopes only.
      const mailboxId = (
        await link('gmail', [], (url) => url.searchParams.set('scope', GMAIL_SCOPES.modify))
      ).body.mailboxId;
      expect((await row(mailboxId)).services).toEqual(['mail']);
      expect((await row(mailboxId)).capabilities.calendar).toBeUndefined();
      expect((await row(mailboxId)).capabilities.contacts).toBe(false);
      expect((await link('gmail')).body.mailboxId).toBe(mailboxId);
      expect((await row(mailboxId)).services).toEqual(['mail', 'calendar']);
      expect((await row(mailboxId)).capabilities.calendar?.write).toBe(true);
      expect((await row(mailboxId)).capabilities.contacts).toBe(true);
    });

    it('a calendar scope refusal turns calendar off; mail, status and grant stay', async () => {
      const mailboxId = (await link('gmail')).body.mailboxId;
      const before = await row(mailboxId);
      const refusal = Object.assign(new ProviderError('auth_revoked', 'insufficientPermissions'), {
        scope: 'calendar' as const,
      });
      expect(isCalendarScopeRefusal(refusal)).toBe(true);
      const ref = { id: mailboxId, organizationId: before.organizationId };
      const revoke = calendarAccessRevoker(h.linking);
      h.changes.length = 0;
      expect(await handle.db.transaction((tx) => revoke(tx, ref))).toBe(true);
      expect(h.changes).toEqual([
        { mailbox: ref, before: ['mail', 'calendar'], after: ['mail'], reason: 'scope_revoked' },
      ]);
      const after = await row(mailboxId);
      expect(after.services).toEqual(['mail']);
      expect(after.capabilities.calendar).toBeUndefined();
      expect(after.capabilities).toMatchObject({ write: true, send: true, draftSync: 'provider' });
      expect(after.status).toBe(before.status);
      expect(after.credentialRef).toBe(before.credentialRef);
      expect((await lastUpsert(mailboxId)).services).toEqual(['mail']);
      // Already off: nothing to do.
      expect(await handle.db.transaction((tx) => revoke(tx, ref))).toBe(false);
      expect(h.changes).toHaveLength(1);
      // "Connect calendar" brings it back.
      const started = await startCalendar(mailboxId);
      await finish('gmail', started.body);
      expect((await row(mailboxId)).services).toEqual(['mail', 'calendar']);
    });

    it('refuses "Connect calendar" for IMAP, unknown and removing mailboxes', async () => {
      expect((await startCalendar(newId('mbx'))).status).toBe(404);
      const mailboxId = (await link('gmail')).body.mailboxId;
      await handle.db
        .update(mailboxes)
        .set({ provider: 'imap', authMethod: 'password' })
        .where(eq(mailboxes.id, mailboxId));
      const imap = await startCalendar(mailboxId);
      expect(imap.status).toBe(400);
      expect(imap.body.details?.reason).toBe('calendar_unsupported');
      await handle.db
        .update(mailboxes)
        .set({ provider: 'gmail', authMethod: 'oauth', status: 'removing' })
        .where(eq(mailboxes.id, mailboxId));
      expect((await startCalendar(mailboxId)).status).toBe(404);
      // A bring-your-own client id cannot be swapped in.
      expect((await startCalendar(mailboxId, { oauthClientId: newId('oac') })).status).toBe(400);
      // Nothing to connect once calendar write is granted.
      await handle.db.update(mailboxes).set({ status: 'ready' }).where(eq(mailboxes.id, mailboxId));
      const granted = await startCalendar(mailboxId);
      expect(granted.status).toBe(400);
      expect(granted.body.details?.reason).toBe('calendar_granted');
    });

    const mailboxCount = async () => (await handle.db.select().from(mailboxes)).length;
    const secretCount = async () => (await handle.db.select().from(secrets)).length;

    it('Microsoft: "Connect calendar" signed in to another account is refused and saves nothing', async () => {
      const mailboxId = (await link('microsoft', [GRAPH_SCOPES.calendarsReadWrite])).body.mailboxId;
      const before = await row(mailboxId);
      const [mailboxesBefore, secretsBefore] = [await mailboxCount(), await secretCount()];
      const started = await startCalendar(mailboxId);
      h.signedIn.microsoft = 'other';
      const refused = await finish('microsoft', started.body);
      expect(refused.status).toBe(400);
      expect(refused.body.details?.reason).toBe('account_mismatch');
      expect(JSON.stringify(refused.body)).not.toContain(h.graph.address);
      expect(JSON.stringify(refused.body)).not.toContain(h.graphOther.address);
      expect(await mailboxCount()).toBe(mailboxesBefore);
      expect(await secretCount()).toBe(secretsBefore);
      const after = await row(mailboxId);
      expect(after.credentialRef).toBe(before.credentialRef);
      expect(after.revision).toBe(before.revision);
      expect(after.services).toEqual(['mail']);
      // The flow was single use; signing in to the right account works.
      h.signedIn.microsoft = 'self';
      expect((await finish('microsoft', (await startCalendar(mailboxId)).body)).status).toBe(200);
      expect((await row(mailboxId)).services).toEqual(['mail', 'calendar']);
    });

    it("Google: another account's earlier grant on the shared client does not link it", async () => {
      const mailboxId = (await link('gmail', [GOOGLE_SCOPES.calendar])).body.mailboxId;
      // Account B granted mail to the same (shared) client before.
      h.signedIn.gmail = 'other';
      h.gmailOther.oauth.authorize((await start('gmail')).authorizeUrl);
      const [mailboxesBefore, secretsBefore] = [await mailboxCount(), await secretCount()];
      // A's calendar-only consent completed as B: include_granted_scopes brings B's mail
      // scopes into the grant, which would otherwise pass every scope check.
      const started = await startCalendar(mailboxId);
      const refused = await finish('gmail', started.body);
      expect(refused.status).toBe(400);
      expect(refused.body.details?.reason).toBe('account_mismatch');
      expect(await mailboxCount()).toBe(mailboxesBefore);
      expect(await secretCount()).toBe(secretsBefore);
      expect((await row(mailboxId)).services).toEqual(['mail']);
    });

    it('a bound flow whose mailbox is removed meanwhile completes nothing', async () => {
      const mailboxId = (await link('gmail', [GOOGLE_SCOPES.calendar])).body.mailboxId;
      const started = await startCalendar(mailboxId);
      await handle.db
        .update(mailboxes)
        .set({ status: 'removing' })
        .where(eq(mailboxes.id, mailboxId));
      const refused = await finish('gmail', started.body);
      expect(refused.status).toBe(400);
      expect(refused.body.details?.reason).toBe('invalid_flow');
      expect(await mailboxCount()).toBe(1);
    });

    it('a personal Outlook account gets domain_hint=consumers on "Connect calendar"', async () => {
      h.signedIn.microsoft = 'other';
      const mailboxId = (await link('microsoft', [GRAPH_SCOPES.calendarsReadWrite])).body.mailboxId;
      const q = new URL((await startCalendar(mailboxId)).body.authorizeUrl).searchParams;
      expect(q.get('login_hint')).toBe(h.graphOther.address);
      expect(q.get('domain_hint')).toBe('consumers');
      expect(q.get('prompt')).toBeNull();
    });

    it('"Connect calendar" on a broken Google grant asks for everything (doubles as reconnect)', async () => {
      const mailboxId = (await link('gmail', [GOOGLE_SCOPES.calendar])).body.mailboxId;
      await handle.db
        .update(mailboxes)
        .set({ status: 'reconnect_required' })
        .where(eq(mailboxes.id, mailboxId));
      const started = await startCalendar(mailboxId);
      const q = new URL(started.body.authorizeUrl).searchParams;
      expect(q.get('scope')!.split(' ')).toEqual([...REQUESTED_SCOPES.gmail]);
      expect((await finish('gmail', started.body)).status).toBe(200);
      const after = await row(mailboxId);
      expect(after.status).toBe('connecting');
      expect(after.services).toEqual(['mail', 'calendar']);
    });

    it('fires capability_changed when calendar write drops to read with calendar still on', async () => {
      const mailboxId = (await link('gmail')).body.mailboxId;
      h.changes.length = 0;
      const again = await link('gmail', [GOOGLE_SCOPES.calendar], (url) => {
        url.searchParams.delete('include_granted_scopes');
        url.searchParams.set(
          'scope',
          `${url.searchParams.get('scope') ?? ''} ${GOOGLE_SCOPES.calendarReadonly}`,
        );
      });
      expect(again.status).toBe(200);
      expect((await row(mailboxId)).capabilities.calendar).toMatchObject({
        read: true,
        write: false,
        conference: null,
        sendUpdatesChoice: false,
      });
      expect((await row(mailboxId)).services).toEqual(['mail', 'calendar']);
      expect(h.changes.map((change) => change.reason)).toEqual(['capability_changed']);
      // The same grant again changes nothing and fires nothing.
      await link('gmail', [GOOGLE_SCOPES.calendar], (url) => {
        url.searchParams.delete('include_granted_scopes');
        url.searchParams.set(
          'scope',
          `${url.searchParams.get('scope') ?? ''} ${GOOGLE_SCOPES.calendarReadonly}`,
        );
      });
      expect(h.changes).toHaveLength(1);
    });

    it('a failing services hook is isolated: linking succeeds and the failure is deferred', async () => {
      h.hook.fail = true;
      const linked = await link('gmail');
      expect(linked.status).toBe(200);
      const mailbox = await row(linked.body.mailboxId);
      expect(mailbox.services).toEqual(['mail', 'calendar']);
      expect(mailbox.capabilities.calendar?.write).toBe(true);
      expect(h.changes).toEqual([]);
      expect(h.hookErrors.map((entry) => entry.reason)).toEqual(['granted']);
      // The toggle too.
      expect((await setServices(linked.body.mailboxId, ['mail'])).body.status).toBe('applied');
      expect((await row(linked.body.mailboxId)).services).toEqual(['mail']);
      expect(h.hookErrors).toHaveLength(2);
    });

    it("another user cannot toggle or connect calendar on someone else's mailbox", async () => {
      const mailboxId = (await link('gmail', [GOOGLE_SCOPES.calendar])).body.mailboxId;
      const other = await otherIdentity(handle);
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      const otherApp = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [createMailModule({ linking: h.linking })],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, other),
      });
      try {
        const toggled = await post<CommandResponse>(otherApp, '/v1/commands', {
          id: newId('cmd'),
          type: 'mail.mailbox.set_services',
          payload: { mailboxId, services: ['mail'] },
        });
        expect(toggled.body).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
        const connect = await post(
          otherApp,
          `/v1/mail/mailboxes/${mailboxId}/oauth/calendar/start`,
          { client: 'desktop', redirectUri: REDIRECT },
        );
        expect(connect.status).toBe(404);
        expect(await handle.db.select().from(oauthFlows)).toHaveLength(0);
      } finally {
        await otherApp.close();
      }
    });
  });
}
