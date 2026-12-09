// SPDX-License-Identifier: AGPL-3.0-only

// Contacts: authenticated inbound senders recorded at ingest (never forged, spam or self), the
// backfill from synced mail (idempotent, merged with live counts by `greatest`),
// `GET /v1/mail/contacts/suggest` ranking and exclusions (hidden, blocked), "Remove from
// suggestions", and autocomplete latency over 10k addresses.
import {
  COMPOSE_COMMANDS,
  type CommandResponse,
  type ContactSuggestResponse,
} from '@cophrase/contracts';
import { organizationSettings, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKFILL_MARKER,
  CONTACTS_SINCE_KEY,
  backfillContacts,
  backfillContactsOnce,
} from '../src/contacts/backfill.ts';
import { recordReceived, recordSent } from '../src/contacts/record.ts';
import { onInbound, type IngestedMessage } from '../src/hooks.ts';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { contactAddresses, messages, sendAsAliases, senderPreferences } from '../src/schema.ts';
import { sentToAddresses } from '../src/senders/resolve.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`contacts on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle));
      gmail = await addMailbox(handle, identity, { address: 'me@example.test' });
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await handle.db.delete(contactAddresses);
      await handle.db.delete(senderPreferences);
    });

    const contact = async (address: string) =>
      (
        await handle.db
          .select()
          .from(contactAddresses)
          .where(
            and(
              eq(contactAddresses.organizationId, identity.organizationId),
              eq(contactAddresses.userId, identity.userId),
              eq(contactAddresses.address, address),
            ),
          )
      )[0];

    async function suggest(q: string, limit?: number) {
      const response = await getJson<ContactSuggestResponse>(
        app,
        `/v1/mail/contacts/suggest?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
      );
      expect(response.status).toBe(200);
      return response.body.suggestions;
    }

    async function command(type: string, payload: object): Promise<CommandResponse> {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      return response.json<CommandResponse>();
    }

    function inbound(overrides: Partial<IngestedMessage>): IngestedMessage {
      return {
        messageId: newId('msg'),
        threadId: null,
        providerMessageId: newId('msg'),
        rfcMessageId: null,
        from: { name: 'Ana', email: 'ana@example.test' },
        to: [{ email: 'me@example.test' }],
        cc: [],
        bcc: [],
        internalDate: new Date('2026-10-01T10:00:00Z'),
        fromAuthenticated: true,
        listMail: false,
        listId: null,
        folders: ['inbox'],
        calendarMethod: null,
        calendarPart: null,
        ...overrides,
      };
    }

    it('records authenticated inbound senders only, never spam, lists or own addresses', async () => {
      await handle.db.insert(sendAsAliases).values({
        id: newId('sas'),
        organizationId: identity.organizationId,
        mailboxId: gmail.id,
        address: 'alias@example.test',
      });
      await handle.db.transaction((tx) =>
        onInbound(tx, {
          mailbox: gmail,
          userId: identity.userId,
          self: 'me@example.test',
          canAuthenticate: true,
          incremental: true,
          messages: [
            inbound({}),
            inbound({
              internalDate: new Date('2026-10-02T10:00:00Z'),
              from: { name: 'Ana B', email: 'Ana@Example.test' },
            }),
            inbound({
              from: { name: 'Forged', email: 'boss@example.test' },
              fromAuthenticated: false,
            }),
            inbound({ from: { email: 'unjudged@example.test' }, fromAuthenticated: null }),
            inbound({ from: { email: 'spam@example.test' }, folders: ['spam'] }),
            inbound({ from: { email: 'ME@example.test' } }),
            inbound({ from: { email: 'news@list.test' }, listMail: true, listId: 'news.list' }),
            inbound({ from: { email: 'promo@list.test' }, listMail: true }),
            inbound({ from: { email: 'Alias@Example.test' } }),
          ],
        }),
      );
      expect(await contact('ana@example.test')).toMatchObject({
        receivedCount: 2,
        sentCount: 0,
        displayName: 'Ana B',
        lastReceivedAt: new Date('2026-10-02T10:00:00Z'),
      });
      for (const address of [
        'boss@example.test',
        'unjudged@example.test',
        'spam@example.test',
        'me@example.test',
        'news@list.test',
        'promo@list.test',
        'alias@example.test',
      ]) {
        expect(await contact(address)).toBeUndefined();
      }
    });

    it('keeps received-only and hidden addresses unknown to the screener', async () => {
      const owner = { organizationId: identity.organizationId, userId: identity.userId };
      await handle.db.transaction((tx) =>
        recordReceived(tx, owner, [{ address: 'new@example.test', at: new Date() }]),
      );
      await command(COMPOSE_COMMANDS.setContactHidden, {
        address: 'hidden@example.test',
        hidden: true,
      });
      expect(
        await sentToAddresses(handle.db, owner, ['new@example.test', 'hidden@example.test']),
      ).toEqual(new Set());
      await handle.db.transaction((tx) =>
        recordSent(tx, owner, [{ address: 'new@example.test', at: new Date() }]),
      );
      expect(await sentToAddresses(handle.db, owner, ['new@example.test'])).toEqual(
        new Set(['new@example.test']),
      );
    });

    it('ranks sent-to addresses by count and recency above received-only ones', async () => {
      const now = Date.now();
      const owner = { organizationId: identity.organizationId, userId: identity.userId };
      await handle.db.transaction(async (tx) => {
        await recordSent(tx, owner, [
          // 20 sends ten months ago weigh less than one this week (30-day half-life)...
          {
            address: 'old-frequent@example.test',
            name: 'Olga',
            count: 20,
            at: new Date(now - 300 * DAY),
          },
          // ...and ten three weeks ago more than three yesterday.
          { address: 'busy@example.test', count: 10, at: new Date(now - 20 * DAY) },
          { address: 'recent@example.test', name: 'Rita', count: 3, at: new Date(now - DAY) },
          { address: 'once@example.test', count: 1, at: new Date(now - 2 * DAY) },
        ]);
        await recordReceived(tx, owner, [
          { address: 'newsletter@example.test', name: 'News', count: 500, at: new Date(now) },
          { address: 'rita.friend@example.test', name: 'Rita F', count: 2, at: new Date(now) },
        ]);
      });
      expect((await suggest('')).map((s) => s.address)).toEqual([
        'busy@example.test',
        'recent@example.test',
        'once@example.test',
        'old-frequent@example.test',
        'newsletter@example.test',
        'rita.friend@example.test',
      ]);
      // Name or address, case-insensitive.
      expect((await suggest('RITA')).map((s) => s.address)).toEqual([
        'recent@example.test',
        'rita.friend@example.test',
      ]);
      expect((await suggest('olga'))[0]).toMatchObject({
        address: 'old-frequent@example.test',
        name: 'Olga',
        sentCount: 20,
        receivedCount: 0,
      });
      expect(await suggest('', 2)).toHaveLength(2);
      // LIKE wildcards are plain text.
      expect(await suggest('%')).toEqual([]);
      expect(await suggest('_')).toEqual([]);
    });

    it('never suggests hidden or blocked addresses', async () => {
      const owner = { organizationId: identity.organizationId, userId: identity.userId };
      const at = new Date();
      await handle.db.transaction((tx) =>
        recordSent(tx, owner, [
          { address: 'keep@ok.test', at },
          { address: 'hide@ok.test', at },
          { address: 'blocked@ok.test', at },
          { address: 'anyone@spam.test', at },
          { address: 'allowed@spam.test', at },
        ]),
      );
      await handle.db.insert(senderPreferences).values([
        {
          id: newId('spr'),
          organizationId: identity.organizationId,
          userId: identity.userId,
          matchType: 'address',
          matchValue: 'blocked@ok.test',
          screener: 'block',
        },
        {
          id: newId('spr'),
          organizationId: identity.organizationId,
          userId: identity.userId,
          matchType: 'domain',
          matchValue: 'spam.test',
          screener: 'block',
        },
        {
          id: newId('spr'),
          organizationId: identity.organizationId,
          userId: identity.userId,
          matchType: 'address',
          matchValue: 'allowed@spam.test',
          screener: 'allow',
        },
      ]);
      expect(
        await command(COMPOSE_COMMANDS.setContactHidden, { address: 'Hide@OK.test', hidden: true }),
      ).toMatchObject({ status: 'applied', result: { address: 'hide@ok.test', hidden: true } });
      expect((await suggest('')).map((s) => s.address).sort()).toEqual([
        'allowed@spam.test',
        'keep@ok.test',
      ]);
      // Showing it again brings it back; hiding an unknown address keeps it hidden later.
      await command(COMPOSE_COMMANDS.setContactHidden, { address: 'hide@ok.test', hidden: false });
      await command(COMPOSE_COMMANDS.setContactHidden, { address: 'later@ok.test', hidden: true });
      await handle.db.transaction((tx) =>
        recordSent(tx, owner, [{ address: 'later@ok.test', at }]),
      );
      expect((await suggest('ok.test')).map((s) => s.address).sort()).toEqual([
        'hide@ok.test',
        'keep@ok.test',
      ]);
    });

    it('scopes suggestions to the caller', async () => {
      const other = await otherIdentity(handle);
      await handle.db.transaction((tx) =>
        recordSent(tx, other, [{ address: 'secret@other.test', at: new Date() }]),
      );
      expect(await suggest('secret')).toEqual([]);
    });

    it('backfills from synced mail, idempotently and without double counting', async () => {
      const box = await addMailbox(handle, identity, { address: 'me2@example.test' });
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      const day = (n: number) => new Date(Date.UTC(2026, 8, n));
      const fixtures = [
        message({
          folders: ['SENT'],
          from: { email: 'me2@example.test' },
          to: [{ name: 'Bo', email: 'bo@example.test' }, { email: 'me@example.test' }],
          cc: [{ email: 'cy@example.test' }],
          internalDate: day(1),
        }),
        message({
          folders: ['SENT'],
          from: { email: 'me2@example.test' },
          to: [{ name: 'Bo Brown', email: 'BO@example.test' }],
          internalDate: day(3),
        }),
        message({
          folders: ['INBOX'],
          from: { name: 'Di', email: 'di@example.test' },
          internalDate: day(2),
        }),
        message({
          folders: ['INBOX'],
          from: { name: 'Di', email: 'di@example.test' },
          internalDate: day(4),
        }),
        message({
          folders: ['INBOX'],
          from: { email: 'forged@example.test' },
          internalDate: day(4),
        }),
        message({ folders: ['SPAM'], from: { email: 'junk@example.test' }, internalDate: day(4) }),
        message({ folders: ['DRAFT'], draft: true, to: [{ email: 'draft@example.test' }] }),
        message({ folders: ['INBOX'], from: { email: 'news@list.test' }, internalDate: day(4) }),
      ];
      const stored = await handle.db.transaction((tx) => upsertMessages(tx, box, fixtures));
      const idOf = (i: number) => stored.messageIds.get(fixtures[i]!.providerMessageId)!;
      await handle.db
        .update(messages)
        .set({ fromAuthenticated: true })
        .where(inArray(messages.id, [2, 3, 5, 7].map(idOf)));
      await handle.db
        .update(messages)
        .set({ listId: 'news.list.test' })
        .where(eq(messages.id, idOf(7)));
      // Counted live already (an earlier sync), plus one send the backfill cannot see.
      await handle.db.transaction((tx) =>
        recordSent(tx, identity, [{ address: 'bo@example.test', count: 3, at: day(5) }]),
      );
      // Live recording started now: a mailbox linked later is never scanned.
      await handle.db
        .insert(organizationSettings)
        .values({
          organizationId: identity.organizationId,
          key: CONTACTS_SINCE_KEY,
          value: new Date(Date.now() + 1000).toISOString(),
        })
        .onConflictDoUpdate({
          target: [organizationSettings.organizationId, organizationSettings.key],
          set: { value: new Date(Date.now() + 1000).toISOString() },
        });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const later = await addMailbox(handle, identity, { address: 'me3@example.test' });
      await handle.db.transaction((tx) => upsertFolders(tx, later, GMAIL_FOLDERS));
      await handle.db.transaction((tx) =>
        upsertMessages(tx, later, [
          message({
            folders: ['SENT'],
            from: { email: 'me3@example.test' },
            to: [{ email: 'late@example.test' }],
          }),
        ]),
      );

      // A failed run releases its claim.
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        backfillContactsOnce(handle.db, identity, { signal: aborted.signal }),
      ).rejects.toThrow();
      const first = await backfillContactsOnce(handle.db, identity, { batchSize: 2 });
      expect(first).toMatchObject({ mailboxes: 2 });
      expect(first!.messages).toBeGreaterThanOrEqual(7);
      // Once per user.
      expect(await backfillContactsOnce(handle.db, identity)).toBeNull();
      expect(await contact('late@example.test')).toBeUndefined();
      expect(await contact(BACKFILL_MARKER)).toMatchObject({ sentCount: 0, receivedCount: 0 });
      expect(await suggest('')).not.toContainEqual(
        expect.objectContaining({ address: BACKFILL_MARKER }),
      );
      // Merging again (as a restore would) changes nothing.
      await backfillContacts(handle.db, identity, new Date(Date.now() - 2000));
      expect(await contact('bo@example.test')).toMatchObject({
        sentCount: 3,
        lastSentAt: day(5),
        displayName: 'Bo Brown',
      });
      expect(await contact('cy@example.test')).toMatchObject({ sentCount: 1, receivedCount: 0 });
      expect(await contact('di@example.test')).toMatchObject({
        receivedCount: 2,
        lastReceivedAt: day(4),
        displayName: 'Di',
      });
      for (const address of [
        'me@example.test',
        'forged@example.test',
        'junk@example.test',
        'draft@example.test',
        'news@list.test',
      ]) {
        expect(await contact(address)).toBeUndefined();
      }
    });

    // A timing check: the full gate runs it, `pnpm test:quick` (parallel, loaded machine) does not.
    it.skipIf(process.env.TEST_QUICK === '1')(
      `answers within 50 ms p95 over 10k addresses`,
      async () => {
        await handle.db.execute(sql`
        insert into mail.contact_addresses (organization_id, user_id, address, display_name,
          sent_count, last_sent_at, received_count, last_received_at)
        select ${identity.organizationId}, ${identity.userId},
          'person' || i || '@domain' || (i % 50) || '.test', 'Person ' || i,
          case when i % 3 = 0 then i % 17 else 0 end,
          case when i % 3 = 0 then now() - (i || ' minutes')::interval end,
          i % 7, now() - (i || ' seconds')::interval
        from generate_series(1, 10000) i`);
        const queries = [
          '',
          'p',
          'pe',
          'per',
          'person1',
          'person12',
          'domain7',
          'person 99',
          'zzz',
        ];
        const timings: number[] = [];
        for (let round = 0; round < 6; round += 1) {
          for (const q of queries) {
            const start = performance.now();
            await suggest(q);
            timings.push(performance.now() - start);
          }
        }
        timings.sort((a, b) => a - b);
        const p95 = timings[Math.floor(timings.length * 0.95)]!;
        expect(p95).toBeLessThan(50 * TIMING_SCALE);
      },
    );
  });
}
