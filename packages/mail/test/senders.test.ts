// SPDX-License-Identifier: AGPL-3.0-only

// Senders end to end through the repository, the ingest hook and the HTTP routes, on PGlite and
// (with TEST_DATABASE_URL) Postgres: contacts from sent mail, the screener (unknown → Screener,
// allow → Inbox now and later, block → never Inbox and archived), per-sender remote images,
// new-mail notifications and claim dedup, and the unsubscribe command against a local target.
import {
  MAIL_COMMANDS,
  NOTIFICATION_COMMANDS,
  SETTINGS_COMMANDS,
  ThreadListResponse,
  defaultUserSetting,
  type CommandResponse,
} from '@cophrase/contracts';
import {
  notifications,
  type DatabaseHandle,
  type LocalIdentity,
  members,
  organizations,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { ProviderMessage } from '@cophrase/mail-providers';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertBodies, upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import {
  contactAddresses,
  mailboxes,
  messages,
  senderPreferences,
  threadStates,
  threads,
  unsubscribes,
  writebackOps,
} from '../src/schema.ts';
import { sendCheckInSummaries } from '../src/notify/check-in.ts';
import { configureReceiverTrust } from '../src/auth-results.ts';
import { archiveBlocked } from '../src/senders/block.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import { passThroughSanitize } from '../src/testing.ts';
import { signedData, type RawHeader } from '../src/unsubscribe/dkim.ts';
import { presetViewId } from '../src/views/presets.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

const SELF = 'me@gmail.example';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const DKIM_TXT = `v=DKIM1; k=rsa; p=${key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')}`;

/** Raw headers of a list message, signed by news.example.com and received by Gmail. */
function listHeaders(target: string): RawHeader[] {
  const h = 'from:subject:list-unsubscribe:list-unsubscribe-post';
  const headers: RawHeader[] = [
    { name: 'From', value: 'News <news@news.example.com>' },
    { name: 'Subject', value: 'Weekly' },
    { name: 'List-Unsubscribe', value: `<${target}>` },
    { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    { name: 'List-Id', value: '<weekly.news.example.com>' },
  ];
  const value = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=news.example.com; s=s1; h=${h}; bh=x=; b=`;
  const data = Buffer.from(signedData(headers, { name: 'DKIM-Signature', value }, h.split(':')));
  const b = cryptoSign('sha256', data, key.privateKey).toString('base64');
  return [
    { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=news.example.com' },
    { name: 'DKIM-Signature', value: value + b },
    ...headers,
  ];
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`senders on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    const rawHeaders = new Map<string, RawHeader[]>();
    const posts: { host: string | undefined; body: string }[] = [];
    let port = 0;
    const target = createServer((request: IncomingMessage, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        posts.push({ host: request.headers.host, body });
        response.writeHead(200).end();
      });
    });

    async function command(
      type: string,
      payload: object,
    ): Promise<{ status: string; result?: unknown; error?: { code: string } }> {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      return response.json<CommandResponse>();
    }

    /** Stores a batch as the sync engine does, ingest hook and block archive included. */
    async function deliver(batch: ProviderMessage[], incremental = true) {
      for (const item of batch) {
        if (item.capturedHeaders && !rawHeaders.has(item.providerMessageId)) {
          rawHeaders.set(item.providerMessageId, item.capturedHeaders);
        }
      }
      const blocked = await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, gmail, batch, { incremental });
        return afterMessagesStored(
          tx,
          gmail,
          {
            messages: batch,
            messageIds: result.messageIds,
            insertedIds: result.insertedIds,
            incremental,
          },
          new Date(),
        );
      });
      if (blocked) await archiveBlocked(handle.db, blocked);
    }

    /** Mail Gmail authenticated (DMARC pass for the From domain), unless `spoofed`. */
    const from = (email: string, extra: Partial<ProviderMessage> = {}, spoofed = false) =>
      message({
        from: { name: email.split('@')[0], email },
        to: [{ email: SELF }],
        unread: true,
        capturedHeaders: spoofed
          ? [
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=fail header.from=' + email.split('@')[1],
              },
              // Written by the sender below the receiver's header: never read.
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=pass header.from=' + email.split('@')[1],
              },
            ]
          : [
              {
                name: 'Authentication-Results',
                value: `mx.google.com; dmarc=pass header.from=${email.split('@')[1]}`,
              },
            ],
        ...extra,
      });

    async function inbox(): Promise<string[]> {
      const { body } = await getJson<ThreadListResponse>(
        app,
        '/v1/mail/threads?view=inbox&limit=200',
      );
      return ThreadListResponse.parse(body).threads.map((thread) => thread.subject);
    }

    async function screener(): Promise<string[]> {
      const id = presetViewId(identity.userId, 'screener');
      const { body } = await getJson<ThreadListResponse>(
        app,
        `/v1/mail/threads?view=view:${id}&limit=200`,
      );
      return ThreadListResponse.parse(body).threads.map((thread) => thread.subject);
    }

    async function newMail(): Promise<string[]> {
      const rows = await handle.db
        .select({ data: notifications.data })
        .from(notifications)
        .where(eq(notifications.userId, identity.userId));
      return rows
        .map((row) => row.data as { kind: string; subject?: string })
        .filter((data) => data.kind === 'new_mail')
        .map((data) => data.subject!);
    }

    async function setSetting(settingKey: string, value: unknown) {
      expect((await command(SETTINGS_COMMANDS.update, { key: settingKey, value })).status).toBe(
        'applied',
      );
    }

    beforeAll(async () => {
      await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
      port = (target.address() as AddressInfo).port;
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle, {
        sanitize: passThroughSanitize,
        fetchHeaders: (request) =>
          Promise.resolve(rawHeaders.get(request.providerMessageId) ?? null),
        unsubscribe: {
          resolveTxt: (name) => {
            if (name !== 's1._domainkey.news.example.com')
              return Promise.reject(new Error('ENOTFOUND'));
            return Promise.resolve([DKIM_TXT]);
          },
          client: {
            resolve: () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]),
            dial: () =>
              new Promise<Socket>((resolve, reject) => {
                const socket = connect(port, '127.0.0.1');
                socket.once('connect', () => resolve(socket));
                socket.once('error', reject);
              }),
          },
        },
      }));
      gmail = await addMailbox(handle, identity, { address: SELF });
      await handle.db
        .update(mailboxes)
        .set({
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: true,
          },
        })
        .where(eq(mailboxes.id, gmail.id));
      await handle.db.transaction((tx) => upsertFolders(tx, gmail, GMAIL_FOLDERS));
    });

    afterAll(async () => {
      await app?.close();
      await handle?.close();
      target.closeAllConnections();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    });

    it('counts recipients of sent mail as contacts', async () => {
      await deliver([
        message({
          from: { email: SELF },
          to: [{ email: 'Bob@Partner.example' }],
          cc: [{ email: 'cara@partner.example' }],
          folders: ['SENT'],
          subject: 'to bob',
        }),
      ]);
      const rows = await handle.db
        .select({
          address: contactAddresses.address,
          count: contactAddresses.sentCount,
          contactId: contactAddresses.contactId,
        })
        .from(contactAddresses)
        .where(eq(contactAddresses.userId, identity.userId));
      expect(rows.map((row) => row.address).sort()).toEqual([
        'bob@partner.example',
        'cara@partner.example',
      ]);
      expect(rows.every((row) => row.count === 1 && row.contactId === null)).toBe(true);
    });

    it('screens only unknown senders whose first mail arrived after the screener was enabled', async () => {
      await deliver([
        from('early@unknown.example', {
          subject: 'before screener',
          internalDate: new Date(Date.UTC(2026, 0, 1)),
        }),
      ]);
      await setSetting('screener', { enabledAt: new Date(Date.UTC(2026, 5, 1)).toISOString() });
      const after = new Date(Date.UTC(2026, 6, 1));
      await deliver([
        from('bob@partner.example', { subject: 'from a contact', internalDate: after }),
        from('stranger@unknown.example', { subject: 'from a stranger', internalDate: after }),
      ]);
      expect(await inbox()).toEqual(expect.arrayContaining(['before screener', 'from a contact']));
      expect(await inbox()).not.toContain('from a stranger');
      expect(await screener()).toEqual(['from a stranger']);
      // Screened mail does not notify; mail from the contact does.
      expect(await newMail()).toContain('from a contact');
      expect(await newMail()).not.toContain('from a stranger');
    });

    it('allow returns the sender to Inbox now and for later mail', async () => {
      const result = await command(MAIL_COMMANDS.setSenderPreference, {
        match: { type: 'address', value: 'stranger@unknown.example' },
        screener: 'allow',
      });
      expect(result.status).toBe('applied');
      expect(await inbox()).toContain('from a stranger');
      expect(await screener()).toEqual([]);
      await deliver([
        from('stranger@unknown.example', {
          subject: 'stranger again',
          internalDate: new Date(Date.UTC(2026, 6, 2)),
        }),
      ]);
      expect(await inbox()).toContain('stranger again');
      // Forged mail "from" the allowed sender is screened like a stranger's.
      await deliver([
        from(
          'stranger@unknown.example',
          { subject: 'forged stranger', internalDate: new Date(Date.UTC(2026, 6, 2, 1)) },
          true,
        ),
      ]);
      expect(await inbox()).not.toContain('forged stranger');
      expect(await screener()).toContain('forged stranger');
      expect(await newMail()).not.toContain('forged stranger');
      // Without headers the result is unknown, which fails closed.
      await deliver([
        from('stranger@unknown.example', {
          subject: 'unjudged stranger',
          internalDate: new Date(Date.UTC(2026, 6, 2, 2)),
          capturedHeaders: undefined,
        }),
      ]);
      expect(await screener()).toContain('unjudged stranger');
      // The module's trust overrides reach ingest: a configured receiver authenticates.
      const custom = [
        {
          name: 'Authentication-Results',
          value: 'mx.custom.example; dmarc=pass header.from=unknown.example',
        },
      ];
      configureReceiverTrust({
        gmail: { authservIds: ['mx.custom.example'], allowMissingId: false },
      });
      try {
        await deliver([
          from('stranger@unknown.example', {
            subject: 'custom receiver',
            internalDate: new Date(Date.UTC(2026, 6, 2, 3)),
            capturedHeaders: custom,
          }),
        ]);
        // A write outside ingest (provider search results) judges with the same trust.
        const searched = from('stranger@unknown.example', {
          subject: 'found by search',
          internalDate: new Date(Date.UTC(2025, 0, 1)),
          capturedHeaders: custom,
        });
        await handle.db.transaction((tx) =>
          upsertMessages(tx, gmail, [searched], { outsideWindow: true }),
        );
        const [row] = await handle.db
          .select({ fromAuthenticated: messages.fromAuthenticated })
          .from(messages)
          .where(eq(messages.providerMessageId, searched.providerMessageId));
        expect(row!.fromAuthenticated).toBe(true);
      } finally {
        configureReceiverTrust(undefined);
      }
      expect(await inbox()).toContain('custom receiver');
    });

    it('block hides the sender for good and archives at the provider, now and on arrival', async () => {
      await deliver([
        from('spam@pest.example', {
          subject: 'pest one',
          internalDate: new Date(Date.UTC(2026, 6, 3)),
        }),
      ]);
      expect(await screener()).toContain('pest one');
      const result = await command(MAIL_COMMANDS.setSenderPreference, {
        match: { type: 'domain', value: 'pest.example' },
        screener: 'block',
      });
      expect(result.status).toBe('applied');
      expect(await inbox()).not.toContain('pest one');
      expect(await screener()).not.toContain('pest one');
      await deliver([
        from('other@pest.example', {
          subject: 'pest two',
          internalDate: new Date(Date.UTC(2026, 6, 4)),
        }),
      ]);
      expect(await inbox()).not.toContain('pest two');
      const states = await handle.db
        .select({ screen: threadStates.screen })
        .from(threadStates)
        .where(and(eq(threadStates.userId, identity.userId), eq(threadStates.screen, 'blocked')));
      expect(states).toHaveLength(2);
      const ops = await handle.db
        .select({ kind: writebackOps.kind, labelId: writebackOps.labelId })
        .from(writebackOps)
        .where(eq(writebackOps.mailboxId, gmail.id));
      // Removing INBOX from each of the two messages.
      expect(ops.filter((op) => op.kind === 'remove_label')).toHaveLength(2);
      expect(await newMail()).not.toContain('pest two');
    });

    it('loads remote images automatically for an allowed sender only', async () => {
      const html = '<p>Hi</p><img src="https://images.example.test/a.png">';
      const picture = from('photos@gallery.example', {
        subject: 'pictures',
        internalDate: new Date(Date.UTC(2026, 6, 5)),
      });
      await command(MAIL_COMMANDS.setSenderPreference, {
        match: { type: 'address', value: 'photos@gallery.example' },
        screener: 'allow',
      });
      await deliver([picture]);
      await handle.db.transaction((tx) =>
        upsertBodies(tx, gmail, [
          { providerMessageId: picture.providerMessageId, html, text: 'Hi' },
        ]),
      );
      const { body: list } = await getJson<ThreadListResponse>(
        app,
        '/v1/mail/threads?view=inbox&limit=200',
      );
      const thread = ThreadListResponse.parse(list).threads.find((t) => t.subject === 'pictures')!;
      const { body: detail } = await getJson<{ messages: { id: string }[] }>(
        app,
        `/v1/mail/threads/${thread.id}`,
      );
      const messageId = detail.messages[0]!.id;
      const blocked = await getJson<{ remoteImages: number }>(
        app,
        `/v1/mail/messages/${messageId}/body`,
      );
      expect(blocked.body.remoteImages).toBe(1);
      await command(MAIL_COMMANDS.setSenderPreference, {
        match: { type: 'domain', value: 'gallery.example' },
        remoteImages: 'allow',
      });
      const allowed = await getJson<{ remoteImages: number; html: string }>(
        app,
        `/v1/mail/messages/${messageId}/body`,
      );
      expect(allowed.body.remoteImages).toBe(0);
      // A forged From of the allowed sender gets the normal prompt.
      const forged = from(
        'photos@gallery.example',
        { subject: 'forged pictures', internalDate: new Date(Date.UTC(2026, 6, 5, 1)) },
        true,
      );
      await deliver([forged]);
      await handle.db.transaction((tx) =>
        upsertBodies(tx, gmail, [
          { providerMessageId: forged.providerMessageId, html, text: 'Hi' },
        ]),
      );
      const [forgedRow] = await handle.db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.providerMessageId, forged.providerMessageId));
      const prompt = await getJson<{ remoteImages: number; remoteImagesAllowed?: boolean }>(
        app,
        `/v1/mail/messages/${forgedRow!.id}/body`,
      );
      expect(prompt.body).toMatchObject({ remoteImages: 1, remoteImagesAllowed: false });
      expect(allowed.body.html).toContain('src="https://images.example.test/a.png"');
      // The domain allow did not undo the address's screener decision.
      expect(await inbox()).toContain('pictures');
    });

    it('notifies only for incremental new mail, once per message; check-ins hold all but VIP', async () => {
      const batch = [
        from('bob@partner.example', {
          subject: 'listing mail',
          internalDate: new Date(Date.UTC(2026, 6, 6)),
        }),
      ];
      await deliver(batch, false);
      expect(await newMail()).not.toContain('listing mail');
      const once = from('bob@partner.example', {
        subject: 'only once',
        internalDate: new Date(Date.UTC(2026, 6, 7)),
      });
      await deliver([once]);
      await deliver([once]);
      expect((await newMail()).filter((subject) => subject === 'only once')).toHaveLength(1);
      await setSetting('home', {
        ...defaultUserSetting('home'),
        checkIns: { enabled: true, times: ['00:00'], timeZone: 'UTC' },
      });
      await command(MAIL_COMMANDS.setSenderPreference, {
        match: { type: 'address', value: 'boss@partner.example' },
        priority: 'vip',
      });
      await deliver([
        from('bob@partner.example', {
          subject: 'held mail',
          internalDate: new Date(Date.UTC(2026, 6, 8)),
        }),
        from('boss@partner.example', {
          subject: 'vip mail',
          internalDate: new Date(Date.UTC(2026, 6, 8)),
        }),
      ]);
      expect(await newMail()).toContain('vip mail');
      expect(await newMail()).not.toContain('held mail');
      await setSetting('home', defaultUserSetting('home'));
    });

    it('notifies from one copy of an account the user linked in two workspaces', async () => {
      const personal = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: personal, name: 'Personal', slug: personal, createdAt: new Date() });
      // An older copy of the same account in another workspace of the user's: it wins.
      const older = newId('mbx');
      await handle.db.insert(mailboxes).values({
        id: older,
        organizationId: personal,
        ownerType: 'user',
        ownerUserId: identity.userId,
        provider: 'gmail',
        address: SELF.toUpperCase(),
        status: 'ready',
        capabilities: {
          multiLabel: true,
          categories: false,
          folders: false,
          serverSearch: true,
          write: true,
        },
        authMethod: 'oauth',
        createdAt: new Date(Date.UTC(2020, 0, 1)),
      });
      await deliver([
        from('bob@partner.example', {
          subject: 'from the losing copy',
          internalDate: new Date(Date.UTC(2026, 6, 9)),
        }),
      ]);
      expect(await newMail()).not.toContain('from the losing copy');
      // Once that copy is being removed, this one notifies again.
      await handle.db.update(mailboxes).set({ status: 'removing' }).where(eq(mailboxes.id, older));
      await deliver([
        from('bob@partner.example', {
          subject: 'from the only copy',
          internalDate: new Date(Date.UTC(2026, 6, 10)),
        }),
      ]);
      expect(await newMail()).toContain('from the only copy');
      await handle.db.delete(mailboxes).where(eq(mailboxes.id, older));
    });

    it('lets the first claiming device show a notification', async () => {
      const [row] = await handle.db
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.userId, identity.userId))
        .limit(1);
      const desktop = await command(NOTIFICATION_COMMANDS.claim, {
        ids: [row!.id],
        deviceId: 'desktop-main-1',
      });
      const web = await command(NOTIFICATION_COMMANDS.claim, {
        ids: [row!.id],
        deviceId: 'web-tab-0001',
      });
      expect(desktop.result).toEqual({ claimed: [row!.id] });
      expect(web.result).toEqual({ claimed: [] });
    });

    it('unsubscribes with one click to a verified target, recording only the host', async () => {
      const url = 'https://lists.news.example.com/u/42?token=secret';
      const list = from('news@news.example.com', {
        subject: 'weekly news',
        internalDate: new Date(Date.UTC(2026, 6, 9)),
        capturedHeaders: listHeaders(url),
      });
      await command(MAIL_COMMANDS.setSenderPreference, {
        match: { type: 'domain', value: 'news.example.com' },
        screener: 'allow',
      });
      await deliver([list]);
      rawHeaders.set(list.providerMessageId, listHeaders(url));
      const { body: page } = await getJson<ThreadListResponse>(
        app,
        '/v1/mail/threads?view=inbox&limit=200',
      );
      const thread = ThreadListResponse.parse(page).threads.find(
        (t) => t.subject === 'weekly news',
      )!;
      const { body: detail } = await getJson<{
        messages: {
          id: Id<'msg'>;
          listId: string | null;
          unsubscribe: { https: string; oneClick: boolean } | null;
        }[];
      }>(app, `/v1/mail/threads/${thread.id}`);
      const stored = detail.messages[0]!;
      expect(stored.listId).toBe('weekly.news.example.com');
      expect(stored.unsubscribe).toMatchObject({ https: url, oneClick: true });
      expect(posts).toHaveLength(0);

      const result = await command(MAIL_COMMANDS.unsubscribe, { messageId: stored.id });
      expect(result.result).toEqual({
        method: 'one_click',
        status: 'confirmed',
        host: 'lists.news.example.com',
      });
      expect(posts).toEqual([
        { host: 'lists.news.example.com', body: 'List-Unsubscribe=One-Click' },
      ]);
      const [record] = await handle.db
        .select()
        .from(unsubscribes)
        .where(eq(unsubscribes.messageId, stored.id));
      expect(record).toMatchObject({
        method: 'one_click',
        host: 'lists.news.example.com',
        status: 'confirmed',
      });
      expect(JSON.stringify(record)).not.toContain('secret');

      // Headers that no longer verify fall back to the browser after confirmation.
      rawHeaders.set(
        list.providerMessageId,
        listHeaders(url).map((h) => (h.name === 'Subject' ? { ...h, value: 'tampered' } : h)),
      );
      const fallback = await command(MAIL_COMMANDS.unsubscribe, { messageId: stored.id });
      expect(fallback.result).toEqual({ method: 'browser', url, host: 'lists.news.example.com' });
      expect(posts).toHaveLength(1);
    });

    it('keeps sender state per organization', async () => {
      // The same user id in another organization: its preferences, contacts and thread
      // states must not leak into this organization's decisions or summaries.
      const elsewhere = newId('org');
      await handle.db.insert(senderPreferences).values({
        id: newId('spr'),
        organizationId: elsewhere,
        userId: identity.userId,
        matchType: 'domain',
        matchValue: 'leaky.example',
        screener: 'block',
      });
      await handle.db.insert(contactAddresses).values({
        organizationId: elsewhere,
        userId: identity.userId,
        address: 'friend@leaky.example',
        sentCount: 3,
      });
      await deliver([
        from('friend@leaky.example', {
          subject: 'two orgs',
          internalDate: new Date(Date.UTC(2026, 6, 10)),
        }),
      ]);
      // Not blocked by the other organization's rule, not known through its contacts.
      expect(await screener()).toContain('two orgs');

      const at = new Date(Date.UTC(2026, 6, 11, 9, 0));
      await setSetting('home', {
        ...defaultUserSetting('home'),
        checkIns: { enabled: true, times: ['09:00'], timeZone: 'UTC' },
      });
      const [other] = await handle.db
        .select({ threadId: threads.id })
        .from(threads)
        .where(eq(threads.mailboxId, gmail.id))
        .limit(2)
        .offset(1);
      await handle.db
        .insert(threadStates)
        .values({
          userId: identity.userId,
          organizationId: identity.organizationId,
          threadId: other!.threadId,
          mailboxId: gmail.id,
          heldSince: new Date(at.getTime() - 60_000),
        })
        .onConflictDoUpdate({
          target: [threadStates.userId, threadStates.threadId],
          set: {
            heldSince: new Date(at.getTime() - 60_000),
            screen: null,
            snoozedUntil: null,
            doneAt: null,
          },
        });
      // A held row stamped with the other organization (same user and thread ids) is not counted.
      await handle.db.execute(sql`
        insert into mail.thread_states (user_id, thread_id, organization_id, mailbox_id, held_since)
        select ${identity.userId}, t.id, ${elsewhere}, t.mailbox_id, ${new Date(at.getTime() - 30_000).toISOString()}::timestamptz
        from mail.threads t where t.mailbox_id = ${gmail.id} and t.id <> ${other!.threadId}
          and not exists (select 1 from mail.thread_states s where s.user_id = ${identity.userId} and s.thread_id = t.id)
        limit 1`);
      const sent = await sendCheckInSummaries(handle.db, new Date(at.getTime() + 60_000));
      expect(sent).toHaveLength(1);
      const summaries = (
        await handle.db
          .select({ data: notifications.data })
          .from(notifications)
          .where(eq(notifications.userId, identity.userId))
      )
        .map((row) => row.data as { kind: string; count?: number })
        .filter((data) => data.kind === 'check_in');
      expect(summaries).toEqual([{ kind: 'check_in', count: 1, checkpoint: at.toISOString() }]);
      expect(await sendCheckInSummaries(handle.db, new Date(at.getTime() + 120_000))).toHaveLength(
        0,
      );
      await setSetting('home', defaultUserSetting('home'));
    });

    it('screens forged mail "from" the user and never learns contacts from it', async () => {
      await deliver([
        from(
          SELF,
          {
            subject: 'forged from me',
            cc: [{ email: 'evil@attacker.example' }],
            internalDate: new Date(Date.UTC(2026, 6, 12)),
          },
          true,
        ),
      ]);
      expect(await inbox()).not.toContain('forged from me');
      expect(await screener()).toContain('forged from me');
      const learned = await handle.db
        .select({ address: contactAddresses.address })
        .from(contactAddresses)
        .where(eq(contactAddresses.address, 'evil@attacker.example'));
      expect(learned).toEqual([]);
    });

    it('applies block only to authenticated mail and re-judges a blocked thread on a real reply', async () => {
      await deliver([
        from(
          'spam@pest.example',
          { subject: 'forged pest', internalDate: new Date(Date.UTC(2026, 6, 13)) },
          true,
        ),
      ]);
      // Not blocked (and not archived): forged mail falls to the Screener.
      expect(await screener()).toContain('forged pest');
      const [pest] = await handle.db
        .select({ threadId: messages.threadId, providerThreadId: messages.providerThreadId })
        .from(messages)
        .where(eq(messages.subject, 'pest one'));
      // Earlier tests reuse threads; make sure this one is blocked.
      await handle.db
        .update(threadStates)
        .set({ screen: 'blocked' })
        .where(eq(threadStates.threadId, pest!.threadId!));
      await deliver([
        from('stranger@unknown.example', {
          subject: 'pest one',
          providerThreadId: pest!.providerThreadId,
          internalDate: new Date(Date.UTC(2026, 6, 13, 1)),
        }),
      ]);
      const [state] = await handle.db
        .select({ screen: threadStates.screen })
        .from(threadStates)
        .where(eq(threadStates.threadId, pest!.threadId!));
      expect(state!.screen).toBeNull();
      expect(await inbox()).toContain('pest one');
    });

    it('keeps a block when an authenticated stranger replies in the thread', async () => {
      const [pest] = await handle.db
        .select({ threadId: messages.threadId, providerThreadId: messages.providerThreadId })
        .from(messages)
        .where(eq(messages.subject, 'pest two'));
      await deliver([
        from('anyone@own-domain.example', {
          subject: 'pest two',
          providerThreadId: pest!.providerThreadId,
          internalDate: new Date(Date.UTC(2026, 6, 13, 2)),
        }),
      ]);
      const [state] = await handle.db
        .select({ screen: threadStates.screen })
        .from(threadStates)
        .where(eq(threadStates.threadId, pest!.threadId!));
      expect(state!.screen).toBe('blocked');
    });

    it('holds forged VIP mail like anyone else', async () => {
      await setSetting('home', {
        ...defaultUserSetting('home'),
        checkIns: { enabled: true, times: ['00:00'], timeZone: 'UTC' },
      });
      const forged = from(
        'boss@partner.example',
        { subject: 'forged vip', internalDate: new Date(Date.UTC(2026, 6, 14)) },
        true,
      );
      await deliver([forged]);
      const [row] = await handle.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.providerMessageId, forged.providerMessageId));
      const [state] = await handle.db
        .select({ heldSince: threadStates.heldSince })
        .from(threadStates)
        .where(eq(threadStates.threadId, row!.threadId!));
      expect(state?.heldSince).not.toBeNull();
      expect(await newMail()).not.toContain('forged vip');
      await setSetting('home', defaultUserSetting('home'));
    });

    it('sends a summary for "Check in now" and none during quiet hours', async () => {
      const manual = new Date(Date.UTC(2026, 6, 15, 14, 30));
      await setSetting('home', {
        ...defaultUserSetting('home'),
        checkIns: { enabled: true, times: ['09:00'], timeZone: 'UTC' },
        manualCheckInAt: manual.toISOString(),
      });
      const [thread] = await handle.db
        .select({ id: threads.id })
        .from(threads)
        .where(eq(threads.mailboxId, gmail.id))
        .limit(1)
        .offset(3);
      await handle.db
        .update(threadStates)
        .set({
          heldSince: new Date(manual.getTime() - 60_000),
          screen: null,
          snoozedUntil: null,
          doneAt: null,
        })
        .where(
          and(eq(threadStates.userId, identity.userId), eq(threadStates.threadId, thread!.id)),
        );
      await handle.db
        .insert(threadStates)
        .values({
          userId: identity.userId,
          organizationId: identity.organizationId,
          threadId: thread!.id,
          mailboxId: gmail.id,
          heldSince: new Date(manual.getTime() - 60_000),
        })
        .onConflictDoNothing();
      await setSetting('notifications', {
        ...defaultUserSetting('notifications'),
        quietHours: { start: '14:00', end: '15:00', timeZone: 'UTC' },
      });
      expect(await sendCheckInSummaries(handle.db, new Date(manual.getTime() + 60_000))).toEqual(
        [],
      );
      await setSetting('notifications', defaultUserSetting('notifications'));
      expect(
        await sendCheckInSummaries(handle.db, new Date(manual.getTime() + 60_000)),
      ).toHaveLength(1);
      const summaries = (
        await handle.db
          .select({ data: notifications.data })
          .from(notifications)
          .where(eq(notifications.userId, identity.userId))
      )
        .map((r) => r.data as { kind: string; checkpoint?: string })
        .filter((d) => d.kind === 'check_in' && d.checkpoint === manual.toISOString());
      expect(summaries).toHaveLength(1);
      await setSetting('home', defaultUserSetting('home'));
    });

    it('writes sender preferences and contacts per organization for a user in two', async () => {
      const second = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: second, name: 'Second', slug: second, createdAt: new Date() });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: second,
        userId: identity.userId,
        role: 'owner',
        createdAt: new Date(),
      });
      const other = await createMailApp(
        handle,
        {},
        { userId: identity.userId, organizationId: second },
      );
      try {
        const match = { type: 'address', value: 'shared@both.example' };
        expect(
          (await command(MAIL_COMMANDS.setSenderPreference, { match, screener: 'allow' })).status,
        ).toBe('applied');
        const response = await other.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: {
            id: newId('cmd'),
            type: MAIL_COMMANDS.setSenderPreference,
            payload: { match, screener: 'block' },
          },
        });
        expect(response.json<{ status: string }>().status).toBe('applied');
        const rows = await handle.db
          .select({
            organizationId: senderPreferences.organizationId,
            screener: senderPreferences.screener,
          })
          .from(senderPreferences)
          .where(eq(senderPreferences.matchValue, 'shared@both.example'));
        expect(rows.map((r) => [r.organizationId, r.screener]).sort()).toEqual(
          [
            [identity.organizationId, 'allow'],
            [second, 'block'],
          ].sort(),
        );
        // Contacts: sent mail in the second organization adds its own row.
        const box = await addMailbox(
          handle,
          { userId: identity.userId, organizationId: second },
          { address: SELF },
        );
        await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
        const sent = message({
          from: { email: SELF },
          to: [{ email: 'bob@partner.example' }],
          folders: ['SENT'],
        });
        await handle.db.transaction(async (tx) => {
          const result = await upsertMessages(tx, box, [sent]);
          await afterMessagesStored(tx, box, {
            messages: [sent],
            messageIds: result.messageIds,
            insertedIds: result.insertedIds,
            incremental: false,
          });
        });
        const contacts = await handle.db
          .select({ organizationId: contactAddresses.organizationId })
          .from(contactAddresses)
          .where(eq(contactAddresses.address, 'bob@partner.example'));
        expect(contacts.map((c) => c.organizationId).sort()).toEqual(
          [identity.organizationId, second].sort(),
        );
      } finally {
        await other.app.close();
      }
    });

    it('limits unsubscribe requests per user per minute', async () => {
      const [row] = await handle.db
        .select({ id: unsubscribes.messageId })
        .from(unsubscribes)
        .limit(1);
      const statuses: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        statuses.push((await command(MAIL_COMMANDS.unsubscribe, { messageId: row!.id! })).status);
      }
      const last = await command(MAIL_COMMANDS.unsubscribe, { messageId: row!.id! });
      expect(last.status).toBe('rejected');
      expect(last.error?.code).toBe('rate_limited');
    });
  });
}
