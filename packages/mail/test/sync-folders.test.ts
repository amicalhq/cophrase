// SPDX-License-Identifier: AGPL-3.0-only

// The sync engine end to end against folder providers: the Graph fake (PGlite and Postgres)
// and Greenmail over IMAP (Docker; skipped locally without it).
import type { DatabaseHandle } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { GraphFake } from '@cophrase/mail-providers/graph/fake';
import {
  GREENMAIL_USER,
  GreenmailDriver,
  greenmailEnabled,
  startGreenmail,
  type Greenmail,
} from '@cophrase/mail-providers/imap/testing';
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notifications } from '@cophrase/db';
import { labels, messageBodies, messageLabels, messages, writebackOps } from '../src/schema.ts';
import { runWriteback } from '../src/writeback/job.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { DRIVERS, createMailDatabase, syncStateOf } from './helpers.ts';
import { liveMessages, mailboxRow, recent, syncHarness, type SyncHarness } from './sync-helpers.ts';

const me = { name: 'Test User', email: 'user@cophrase.test' };
const alice = { name: 'Alice', email: 'alice@example.test' };

function input(n: number, date: Date) {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date,
    text: `Plain body ${n}`,
    html: `<p>HTML body ${n}</p>`,
    messageId: `<sync-${n}-${date.getTime()}@cophrase.test>`,
  };
}

/** Live messages by subject, with the provider IDs of the folders holding them. */
async function placements(handle: DatabaseHandle, mailboxId: Id<'mbx'>) {
  const rows = await handle.db
    .select({ subject: messages.subject, folder: labels.providerId, deletedAt: messages.deletedAt })
    .from(messages)
    .leftJoin(messageLabels, eq(messageLabels.messageId, messages.id))
    .leftJoin(labels, eq(labels.id, messageLabels.labelId))
    .where(eq(messages.mailboxId, mailboxId));
  const result = new Map<string, string[]>();
  for (const row of rows) {
    if (row.deletedAt) continue;
    const list = result.get(row.subject) ?? [];
    if (row.folder) list.push(row.folder);
    result.set(row.subject, list);
  }
  return result;
}

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`sync engine on the Graph fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GraphFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GraphFake();
      harness = await syncHarness(handle, {
        adapters: {
          fetch: fake.fetch,
          graph: { baseUrl: fake.baseUrl, sleep: () => Promise.resolve(), deltaPageSize: 10 },
        },
        pageSize: 10,
      });
      mailboxId = await harness.addMailbox('microsoft');
      harness.credentials.setOAuth(mailboxId, fake.accessToken);
    });
    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    it('backfills every folder, inbox first, with per-folder cursors and coverage', async () => {
      const projects = fake.createFolder('Projects');
      for (let i = 0; i < 25; i += 1) await fake.addMessage(input(i, recent(i)));
      for (let i = 30; i < 35; i += 1) await fake.addMessage(input(i, recent(i)), projects);
      await fake.addMessage(input(40, recent(1)), fake.wellKnownId('sentitems'));

      await harness.runUntilIdle(mailboxId);

      // First paint (the inbox listing) came before any delta round.
      const urls = fake.requests.map((request) => request.url);
      const firstList = urls.findIndex((url) => url.includes('/messages?'));
      const firstDelta = urls.findIndex((url) => url.includes('/messages/delta'));
      expect(urls[firstList]).toContain(encodeURIComponent(fake.wellKnownId('inbox')));
      expect(firstList).toBeLessThan(firstDelta);

      const placed = await placements(handle, mailboxId);
      expect(placed.size).toBe(31);
      expect(placed.get('Message 30')).toEqual([projects]);
      expect(placed.get('Message 40')).toEqual([fake.wellKnownId('sentitems')]);
      const mailbox = await mailboxRow(handle, mailboxId);
      expect(mailbox?.status).toBe('ready');
      expect((await syncStateOf(handle.db, mailboxId))?.metadataSince?.getTime()).toBe(
        mailbox?.syncTargetSince.getTime(),
      );
      expect((await handle.db.select().from(messageBodies)).length).toBe(31);
    });

    it('applies adds, flags, moves and deletes incrementally', async () => {
      const projects = fake.createFolder('Projects');
      const a = await fake.addMessage(input(1, recent(1)));
      const b = await fake.addMessage(input(2, recent(2)));
      const c = await fake.addMessage(input(3, recent(3)));
      const d = await fake.addMessage(input(4, recent(4)));
      await harness.runUntilIdle(mailboxId);

      await fake.addMessage(input(5, new Date()));
      fake.setFlags(a, { unread: false, starred: true });
      fake.move(b, projects);
      fake.softDelete(c);
      fake.hardDelete(d);
      await harness.runUntilIdle(mailboxId);

      const placed = await placements(handle, mailboxId);
      expect(placed.get('Message 5')).toEqual([fake.wellKnownId('inbox')]);
      expect(placed.get('Message 2')).toEqual([projects]);
      expect(placed.get('Message 3')).toEqual([fake.wellKnownId('deleteditems')]);
      expect(placed.has('Message 4')).toBe(false);
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, a));
      expect(row).toMatchObject({ unread: false, starred: true });
    });

    it('reconciles a folder whose delta token expired', async () => {
      const kept = await fake.addMessage(input(1, recent(1)));
      const gone = await fake.addMessage(input(2, recent(2)));
      await harness.runUntilIdle(mailboxId);
      fake.expireDeltaTokens();
      fake.hardDelete(gone);
      fake.setFlags(kept, { unread: false });
      await fake.addMessage(input(3, new Date()));
      await harness.runUntilIdle(mailboxId);

      const placed = await placements(handle, mailboxId);
      expect([...placed.keys()].sort()).toEqual(['Message 1', 'Message 3']);
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, kept));
      expect(row?.unread).toBe(false);
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
    });
  });
}

describe.runIf(greenmailEnabled())('sync engine on Greenmail (IMAP)', () => {
  let server: Greenmail;
  let driverImap: GreenmailDriver;

  beforeAll(async () => {
    server = await startGreenmail();
    driverImap = new GreenmailDriver(server);
  });
  afterAll(async () => {
    await driverImap?.close();
    await server?.stop();
  });

  for (const driver of DRIVERS) {
    describe.runIf(driver.enabled)(driver.name, () => {
      let handle: DatabaseHandle;
      let harness: SyncHarness;
      let mailboxId: Id<'mbx'>;
      const imap = () => ({ host: server.host, port: server.imapPort, security: 'tls' as const });

      beforeEach(async () => {
        await driverImap.reset();
        handle = await createMailDatabase(driver);
        harness = await syncHarness(handle, {
          // Greenmail's self-signed certificate on 127.0.0.1 (desktop mode: no host policy).
          adapters: { imap: { tls: { rejectUnauthorized: false } } },
          pageSize: 10,
        });
        mailboxId = await harness.addMailbox('imap', { address: GREENMAIL_USER });
        harness.credentials.setPassword(mailboxId, {
          kind: 'password',
          username: server.user,
          password: server.password,
          imap: imap(),
        });
      });
      afterEach(async () => {
        await harness.close();
        await harness.sync.close();
        await handle.close();
      });

      it('backfills, follows adds, flags, moves and deletes, and survives a UIDVALIDITY reset', async () => {
        const projects = await driverImap.createFolder('Projects');
        for (let i = 0; i < 12; i += 1) await driverImap.addMessage(input(i, recent(i)));
        await driverImap.addMessage(input(20, recent(20)), projects);
        await harness.runUntilIdle(mailboxId);

        let placed = await placements(handle, mailboxId);
        expect(placed.size).toBe(13);
        expect(placed.get('Message 20')).toEqual([projects]);
        expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
        // Linked as read-only (CAPABILITIES.imap); the first connect reports MOVE/UIDPLUS writes.
        expect((await mailboxRow(handle, mailboxId))?.capabilities).toMatchObject({
          write: true,
          move: true,
        });

        const ids = [...(await liveMessages(handle, mailboxId))]
          .sort((x, y) => x.subject.localeCompare(y.subject))
          .map((row) => ({ subject: row.subject, id: row.providerMessageId }));
        const idOf = (subject: string) => ids.find((row) => row.subject === subject)!.id;
        await driverImap.addMessage(input(30, new Date()));
        await driverImap.setFlags(idOf('Message 1'), { unread: false, starred: true });
        await driverImap.move(idOf('Message 2'), projects);
        await driverImap.remove(idOf('Message 3'));
        await harness.runUntilIdle(mailboxId);

        placed = await placements(handle, mailboxId);
        expect(placed.get('Message 30')).toEqual(['INBOX']);
        expect(placed.get('Message 2')).toEqual([projects]);
        expect(placed.has('Message 3')).toBe(false);
        const [flagged] = await handle.db
          .select()
          .from(messages)
          .where(eq(messages.providerMessageId, idOf('Message 1')));
        expect(flagged).toMatchObject({ unread: false, starred: true });

        // A reset gives every folder a new UIDVALIDITY (and here empties the account).
        await driverImap.reset();
        await driverImap.addMessage(input(40, new Date()));
        await harness.runUntilIdle(mailboxId);
        placed = await placements(handle, mailboxId);
        expect([...placed.keys()]).toEqual(['Message 40']);
      });

      it('Done without an Archive folder changes nothing and says so; with one, it archives', async () => {
        await (await driverImap.admin()).mailboxDelete('Archive');
        const messageId = await driverImap.addMessage(input(1, recent(1)));
        await harness.runUntilIdle(mailboxId);
        const [row] = await handle.db
          .select({ id: messages.id, threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.providerMessageId, messageId));
        const done = async () => {
          const id = newId('cmd');
          const response = await harness.app.inject({
            method: 'POST',
            url: '/v1/commands',
            payload: {
              id,
              type: MAIL_COMMANDS.archive,
              payload: { threadIds: [row!.threadId], archived: true, done: true },
            },
          });
          return { id, body: response.json<unknown>() };
        };

        const first = await done();
        expect(first.body).toMatchObject({
          status: 'applied',
          result: { affected: 0, skipped: [{ id: row!.threadId, reason: 'move_unsupported' }] },
        });
        // Still in the Inbox here and at the server, nothing queued, and the user is told why.
        expect((await placements(handle, mailboxId)).get('Message 1')).toEqual(['INBOX']);
        expect(await handle.db.select().from(writebackOps)).toEqual([]);
        expect((await handle.db.select().from(notifications)).map((notice) => notice.data)).toEqual(
          [
            {
              kind: 'write_failed',
              commandId: first.id,
              mailboxId,
              count: 1,
              code: 'no_archive_folder',
            },
          ],
        );

        // The fix the notice gives: an Archive folder, then a sync.
        await driverImap.createFolder('Archive');
        await harness.runUntilIdle(mailboxId);
        const second = await done();
        expect(second.body).toMatchObject({
          status: 'applied',
          result: { affected: 1, skipped: [] },
        });
        await runWriteback(
          handle.db,
          mailboxId,
          {
            adapterFor: (db, mailbox) => harness.sync.engine.adapterFor(db, mailbox),
            notifier: platformNotifier,
            now: () => Date.now() + 10_000,
            random: () => 0.5,
          },
          { lease: { token: 'lease-archive' } },
        );
        expect((await driverImap.find(messageId)).map((p) => p.folder)).toEqual(['Archive']);
      });

      it('marks the mailbox for reconnecting when the password is rejected', async () => {
        harness.credentials.setPassword(mailboxId, {
          kind: 'password',
          username: server.user,
          password: 'wrong-password',
          imap: imap(),
        });
        const result = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
        expect(result.delayMs).toBeNull();
        expect((await mailboxRow(handle, mailboxId))?.status).toBe('reconnect_required');
        expect((await syncStateOf(handle.db, mailboxId))?.errorCode).toBe('auth_failed');
      });
    });
  }

  // An IMAP archive through the real write-back job on the COPY path (MOVE masked), crashing
  // between COPY and UID EXPUNGE: the retry carries the bound persisted before the first
  // attempt, so the copy is recognised: no duplicate, no loss.
  for (const driver of DRIVERS) {
    describe.runIf(driver.enabled)(`write-back on Greenmail (${driver.name})`, () => {
      let handle: DatabaseHandle;
      let harness: SyncHarness;
      let mailboxId: Id<'mbx'>;
      const crash = { on: false };

      beforeEach(async () => {
        await driverImap.reset();
        handle = await createMailDatabase(driver);
        harness = await syncHarness(handle, {
          adapters: {
            imap: {
              tls: { rejectUnauthorized: false },
              maskCapabilities: ['MOVE'],
              writeHooks: {
                afterCopy: () => {
                  if (crash.on) throw new Error('simulated crash between COPY and EXPUNGE');
                },
              },
            },
          },
          pageSize: 10,
        });
        mailboxId = await harness.addMailbox('imap', { address: GREENMAIL_USER });
        harness.credentials.setPassword(mailboxId, {
          kind: 'password',
          username: server.user,
          password: server.password,
          imap: { host: server.host, port: server.imapPort, security: 'tls' },
        });
      });
      afterEach(async () => {
        await harness.close();
        await harness.sync.close();
        await handle.close();
      });

      let runs = 0;
      const writeback = (atMs: number) =>
        runWriteback(
          handle.db,
          mailboxId,
          {
            adapterFor: (db, row) => harness.sync.engine.adapterFor(db, row),
            notifier: platformNotifier,
            now: () => Date.now() + atMs,
            random: () => 0.5,
          },
          { lease: { token: `lease-${(runs += 1)}` } },
        );

      it('a crash between COPY and UID EXPUNGE: the retry leaves one copy in Archive', async () => {
        const messageId = await driverImap.addMessage(input(1, recent(1)));
        await harness.runUntilIdle(mailboxId);
        const [row] = await handle.db
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.providerMessageId, messageId));
        const response = await harness.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: {
            id: newId('cmd'),
            type: MAIL_COMMANDS.archive,
            payload: { threadIds: [row!.threadId], archived: true },
          },
        });
        expect(response.json()).toMatchObject({ status: 'applied', result: { affected: 1 } });

        crash.on = true;
        await writeback(10_000);
        const [op] = await handle.db.select().from(writebackOps);
        expect(op).toMatchObject({ kind: 'move', state: 'queued', boundUidnext: 1 });
        expect((await driverImap.find(messageId)).map((p) => p.folder)).toEqual([
          'Archive',
          'INBOX',
        ]);

        crash.on = false;
        await writeback(60_000);
        const after = await driverImap.find(messageId);
        expect(after.map((p) => p.folder)).toEqual(['Archive']);
        expect(
          (await handle.db.select().from(writebackOps)).filter((o) => o.kind === 'move'),
        ).toEqual([]);
        // The engine holds the message in Archive at the copy's UID.
        const placed = await handle.db
          .select({ folder: labels.providerId, uid: messageLabels.uid })
          .from(messageLabels)
          .innerJoin(labels, eq(labels.id, messageLabels.labelId))
          .innerJoin(messages, eq(messages.id, messageLabels.messageId))
          .where(eq(messages.providerMessageId, messageId));
        expect(placed).toEqual([{ folder: 'Archive', uid: after[0]!.uid }]);
      });
    });
  }
});
