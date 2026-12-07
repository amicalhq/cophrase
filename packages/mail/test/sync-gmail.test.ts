// SPDX-License-Identifier: AGPL-3.0-only

// The sync engine end to end against the Gmail fake, on PGlite and Postgres.
import type { ServerEvent } from '@cophrase/contracts';
import { jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FilesystemBlobCache } from '../src/blob-cache.ts';
import { attachments, labels, messageBodies, messageLabels, messages } from '../src/schema.ts';
import { SYNC_JOB, scheduleMailboxSync } from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase, syncStateOf } from './helpers.ts';
import {
  liveMessages,
  mailboxRow,
  recent,
  syncHarness,
  threadCount,
  type SyncHarness,
} from './sync-helpers.ts';

const me = { name: 'Test User', email: 'user@cophrase.test' };
const alice = { name: 'Alice', email: 'alice@example.test' };

function input(n: number, date: Date, extra: Record<string, unknown> = {}) {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date,
    text: `Plain body ${n}`,
    html: `<p>HTML body ${n}</p>`,
    ...extra,
  };
}

async function bodyOf(handle: DatabaseHandle, providerMessageId: string) {
  const [row] = await handle.db
    .select({ text: messageBodies.text, createdAt: messageBodies.createdAt })
    .from(messageBodies)
    .innerJoin(messages, eq(messages.id, messageBodies.messageId))
    .where(eq(messages.providerMessageId, providerMessageId));
  return row;
}

async function labelsOf(handle: DatabaseHandle, providerMessageId: string): Promise<string[]> {
  const rows = await handle.db
    .select({ providerId: labels.providerId })
    .from(messageLabels)
    .innerJoin(messages, eq(messages.id, messageLabels.messageId))
    .innerJoin(labels, eq(labels.id, messageLabels.labelId))
    .where(eq(messages.providerMessageId, providerMessageId));
  return rows.map((row) => row.providerId!).sort();
}

async function messageRow(handle: DatabaseHandle, providerMessageId: string) {
  const [row] = await handle.db
    .select()
    .from(messages)
    .where(eq(messages.providerMessageId, providerMessageId));
  return row;
}

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`sync engine on the Gmail fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;
    let blobDir: string;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      blobDir = await mkdtemp(join(tmpdir(), 'cophrase-sync-'));
      harness = await syncHarness(handle, {
        adapters: { fetch: fake.fetch, gmail: { sleep: () => Promise.resolve() } },
        pageSize: 40,
        blobCache: new FilesystemBlobCache({ dir: blobDir }),
        // The fake has no quota here; the per-minute ledger would pace this test for minutes.
        gmailQuota: false,
      });
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
    });
    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
      await rm(blobDir, { recursive: true, force: true });
    });

    it('takes the cursor first, paints the inbox, backfills newest first and prefetches recent bodies', async () => {
      const work = fake.createLabel('Work');
      for (let i = 0; i < 90; i += 1) fake.insertMessage(input(i, recent(i, 12 * 3_600_000)));
      fake.insertMessage(input(100, recent(1)), { labelIds: ['SENT'] });
      fake.insertMessage(input(101, recent(2)), { labelIds: [work] });
      const ancient = fake.insertMessage(input(102, new Date(Date.now() - 400 * 86_400_000)));

      await harness.runUntilIdle(mailboxId);

      // The history cursor came before any listing; the first listing was the inbox page.
      const paths = fake.requests.map((request) => request.path);
      const firstList = fake.requests.find((request) => request.path === 'messages');
      expect(paths.indexOf('profile')).toBeLessThan(paths.indexOf('messages'));
      expect(firstList?.query.getAll('labelIds')).toEqual(['INBOX']);
      expect(firstList?.query.get('maxResults')).toBe('50');

      expect(await liveMessages(handle, mailboxId)).toHaveLength(92);
      expect(await messageRow(handle, ancient)).toBeUndefined();
      const mailbox = await mailboxRow(handle, mailboxId);
      expect(mailbox?.status).toBe('ready');
      const state = await syncStateOf(handle.db, mailboxId);
      expect(state?.cursor).toMatch(/^\d+$/);
      expect(state?.metadataSince?.getTime()).toBe(mailbox?.syncTargetSince.getTime());
      expect(state?.status).toBe('incremental');

      // Bodies: everything within 30 days, nothing older.
      const bodies = await handle.db
        .select({ date: messages.internalDate })
        .from(messageBodies)
        .innerJoin(messages, eq(messages.id, messageBodies.messageId));
      const cutoff = Date.now() - 30 * 86_400_000;
      expect(bodies.length).toBe(
        (await liveMessages(handle, mailboxId)).filter((m) => m.internalDate.getTime() >= cutoff)
          .length,
      );
      expect(bodies.every((body) => body.date.getTime() >= cutoff)).toBe(true);
      expect(state?.bodiesSince?.getTime()).toBeLessThanOrEqual(cutoff + 60_000);

      // The read API serves what was synced.
      const list = await harness.app.inject({ url: '/v1/mail/threads?view=inbox&limit=200' });
      expect(list.json<{ threads: unknown[] }>().threads).toHaveLength(90);
    });

    it('applies incremental adds, flag and label changes, moves and deletes', async () => {
      const work = fake.createLabel('Work');
      const a = fake.insertMessage(input(1, recent(1)));
      const b = fake.insertMessage(input(2, recent(2)));
      const c = fake.insertMessage(input(3, recent(3)));
      const d = fake.insertMessage(input(4, recent(4)));
      await harness.runUntilIdle(mailboxId);
      expect((await messageRow(handle, a))?.unread).toBe(true);

      const added = fake.insertMessage(input(5, new Date()));
      fake.modifyMessage(a, { remove: ['UNREAD'], add: ['STARRED'] });
      fake.modifyMessage(b, { add: [work] });
      fake.modifyMessage(c, { add: [work], remove: ['INBOX'] });
      fake.deleteMessage(d);
      await harness.runUntilIdle(mailboxId);

      expect(await messageRow(handle, added)).toMatchObject({ deletedAt: null });
      expect(await messageRow(handle, a)).toMatchObject({ unread: false, starred: true });
      expect(await labelsOf(handle, b)).toEqual(['INBOX', work].sort());
      expect(await labelsOf(handle, c)).toEqual([work]);
      expect((await messageRow(handle, d))?.deletedAt).not.toBeNull();
      expect(await threadCount(handle, mailboxId)).toBeGreaterThanOrEqual(4);
    });

    it('recovers from an expired history cursor with a reconcile pass that keeps bodies', async () => {
      const kept = fake.insertMessage(input(1, recent(1)));
      const gone = fake.insertMessage(input(2, recent(2)));
      await harness.runUntilIdle(mailboxId);
      const before = await bodyOf(handle, kept);
      expect(before?.text).toContain('Plain body 1');

      fake.expireHistory();
      fake.deleteMessage(gone);
      const fresh = fake.insertMessage(input(3, new Date()));
      fake.modifyMessage(kept, { remove: ['UNREAD'] });
      await harness.runUntilIdle(mailboxId);

      expect((await messageRow(handle, gone))?.deletedAt).not.toBeNull();
      expect(await messageRow(handle, fresh)).toMatchObject({ deletedAt: null });
      expect(await messageRow(handle, kept)).toMatchObject({ unread: false, deletedAt: null });
      // The body was not refetched or replaced.
      expect((await bodyOf(handle, kept))?.createdAt).toEqual(before?.createdAt);
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
    });

    it('refreshes a rejected access token once, and needs reconnecting once the grant is revoked', async () => {
      fake.insertMessage(input(1, recent(1)));
      await harness.runUntilIdle(mailboxId);

      fake.setAccessToken('rotated-token');
      harness.credentials.onRefresh = () => 'rotated-token';
      fake.insertMessage(input(2, new Date()));
      await harness.runUntilIdle(mailboxId);
      expect(harness.credentials.refreshes).toBe(1);
      expect(await liveMessages(handle, mailboxId)).toHaveLength(2);

      fake.revokeAccess();
      harness.credentials.onRefresh = () => {
        throw new ProviderError('auth_revoked', 'invalid_grant');
      };
      const result = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
      expect(result.delayMs).toBeNull();
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('reconnect_required');
      expect((await syncStateOf(handle.db, mailboxId))?.errorCode).toBe('auth_revoked');
      expect(harness.credentials.invalid.get(mailboxId)).toBe('auth_revoked');
      // Nothing runs until the mailbox is linked again.
      expect((await harness.sync.engine.syncMailbox(handle.db, mailboxId)).delayMs).toBeNull();
    });

    it('runs as one job per mailbox, notifies clients per batch, and reschedules itself', async () => {
      for (let i = 0; i < 30; i += 1) fake.insertMessage(input(i, recent(i)));
      const seen: ServerEvent[] = [];
      const unsubscribe = harness.events.subscribe(harness.identity.organizationId, (event) =>
        seen.push(event),
      );
      const runner = createJobRunner({
        db: handle.db,
        jobs: harness.sync.jobs,
        events: harness.events,
        pollIntervalMs: 10,
      });
      // A duplicate request does not create a second job.
      await handle.db.transaction(async (tx) => {
        await scheduleMailboxSync(tx, {
          id: mailboxId,
          organizationId: harness.identity.organizationId,
        });
      });
      await runner.drain();
      await new Promise((resolve) => setTimeout(resolve, 20));
      unsubscribe();
      expect(seen.some((event) => event.type === 'changes')).toBe(true);
      expect(await liveMessages(handle, mailboxId)).toHaveLength(30);
      const queued = await handle.db.select().from(jobs).where(eq(jobs.kind, SYNC_JOB));
      const pending = queued.filter((job) => job.status === 'queued');
      expect(pending).toHaveLength(1);
      expect(pending[0]!.runAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    });

    it('removes a mailbox: status first, then a resumable purge of mail, blobs and the credential', async () => {
      const id = fake.insertMessage(
        input(1, recent(1), {
          html: '<p><img src="cid:logo@x"></p>',
          attachments: [
            {
              filename: 'logo.png',
              mimeType: 'image/png',
              content: new Uint8Array([1, 2, 3]),
              contentId: '<logo@x>',
            },
          ],
        }),
      );
      for (let i = 2; i < 12; i += 1) fake.insertMessage(input(i, recent(i)));
      await harness.runUntilIdle(mailboxId);
      const [att] = await handle.db.select().from(attachments);
      expect(att).toBeDefined();
      // Fetch the attachment so it lands in the blob cache.
      const blob = await harness.app.inject({ url: `/v1/mail/blobs/attachments/${att!.id}` });
      expect(blob.statusCode).toBe(200);
      const [cached] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, att!.id));
      expect(cached?.blobCacheKey).toMatch(/^[0-9a-f]{64}$/);
      expect(await messageRow(handle, id)).toBeDefined();

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type: 'mail.mailbox.remove', payload: { mailboxId } },
      });
      expect(response.json()).toMatchObject({ status: 'applied' });
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('removing');
      // Removing mailboxes leave every view at once and do not sync.
      const list = await harness.app.inject({ url: '/v1/mail/threads?view=inbox' });
      expect(list.json<{ threads: unknown[] }>().threads).toHaveLength(0);
      expect((await harness.sync.engine.syncMailbox(handle.db, mailboxId)).delayMs).toBeNull();

      const runner = createJobRunner({
        db: handle.db,
        jobs: harness.sync.jobs,
        pollIntervalMs: 10,
      });
      await runner.drain();
      expect(await mailboxRow(handle, mailboxId)).toBeUndefined();
      expect(await handle.db.select().from(messages)).toHaveLength(0);
      expect(await handle.db.select().from(labels)).toHaveLength(0);
      expect(harness.credentials.removed.has(mailboxId)).toBe(true);
      const cache = new FilesystemBlobCache({ dir: blobDir });
      expect(await cache.get(cached!.blobCacheKey!)).toBeNull();
      const remaining = await handle.db.select().from(jobs).where(eq(jobs.status, 'queued'));
      expect(remaining.filter((job) => job.kind !== 'mail.sync-scheduler')).toHaveLength(0);
    });

    it('re-syncs every mailbox after a restore rebuilt the database', async () => {
      fake.insertMessage(input(1, recent(1)));
      await harness.runUntilIdle(mailboxId);
      // What a rebuild leaves: the backed-up mailbox row, none of the mail or sync state.
      await handle.db.delete(messages);
      await handle.db.execute(`delete from mail.sync_states`);
      await handle.db.delete(labels);
      await harness.sync.afterRestore(handle.db);
      await harness.sync.afterRestore(handle.db); // idempotent
      await harness.runUntilIdle(mailboxId);
      expect(await liveMessages(handle, mailboxId)).toHaveLength(1);
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
    });
  });
}
