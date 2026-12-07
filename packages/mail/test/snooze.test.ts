// SPDX-License-Identifier: AGPL-3.0-only

// Snooze (set, wake on time, overdue wakes, cancel when re-inboxed elsewhere), done cleared by
// new mail, the check-in hold on arrivals, and the `sort_at` list order with cursors, position
// and anchors.
import { MAIL_COMMANDS, type ThreadListResponse, type ThreadSummary } from '@cophrase/contracts';
import { jobs, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { senderPreferences } from '../src/schema.ts';
import { SNOOZE_WAKE_JOB } from '../src/sync/schedule.ts';
import { wakeSnoozes } from '../src/triage/snooze.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { DRIVERS, createMailDatabase, getJson, message } from './helpers.ts';
import {
  drain,
  expectInvariant,
  harness,
  membershipOf,
  notificationsOf,
  threadRow,
  threadState,
  type Harness,
} from './writeback-helpers.ts';

const HOUR = 3_600_000;

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`snooze, done and sort_at (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'labels');
    });
    afterEach(async () => {
      await handle.db.delete(senderPreferences);
      await h.close();
    });

    const inbox = async (query = '') =>
      (
        await getJson<ThreadListResponse>(
          h.app,
          `/v1/mail/threads?view=inbox&mailboxId=${h.mailbox.id}${query}`,
        )
      ).body;
    const wake = () =>
      wakeSnoozes(handle.db, h.identity.organizationId, {
        now: () => h.clock.now,
        notifier: platformNotifier,
      });

    it('snoozes (archives), wakes on time to the top of the Inbox, and notifies', async () => {
      const old = await h.seed({ internalDate: new Date(h.clock.now - 10 * HOUR) });
      const newer = await h.seed({ internalDate: new Date(h.clock.now - HOUR) });
      const until = new Date(h.clock.now + 2 * HOUR);
      await h.command(MAIL_COMMANDS.snooze, {
        threadIds: [old.threadId],
        until: until.toISOString(),
      });
      expect((await inbox()).threads.map((t) => t.id)).toEqual([newer.threadId]);
      expect((await threadState(h, old.threadId))?.snoozedUntil?.getTime()).toBe(until.getTime());
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.kind, SNOOZE_WAKE_JOB));
      expect(job!.runAt.getTime()).toBe(until.getTime());
      await drain(h);
      expect([...h.provider.messages.get(old.providerMessageId)!.folders]).toEqual([]);

      h.clock.now = until.getTime() - 1;
      expect(await wake()).toEqual(until);
      expect((await threadState(h, old.threadId))?.snoozedUntil).not.toBeNull();

      h.clock.now = until.getTime();
      expect(await wake()).toBeNull();
      const state = await threadState(h, old.threadId);
      expect(state).toMatchObject({ snoozedUntil: null, wokeAt: new Date(h.clock.now) });
      const thread = await threadRow(h, old.threadId);
      expect(thread.sortAt.getTime()).toBe(h.clock.now);
      // Woken: first in the Inbox although its last message is the oldest.
      const listed = (await inbox()).threads;
      expect(listed.map((t) => t.id)).toEqual([old.threadId, newer.threadId]);
      expect(listed[0]!.sortAt).toBe(new Date(h.clock.now).toISOString());
      expect((await notificationsOf(h)).map((n) => n.data)).toEqual([
        { kind: 'snooze_wake', threadId: old.threadId, subject: thread.subject },
      ]);
      await expectInvariant(h);
      await drain(h);
      expect([...h.provider.messages.get(old.providerMessageId)!.folders]).toEqual(['INBOX']);
    });

    it('wakes overdue snoozes when it finally runs (the app was closed)', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.snooze, {
        threadIds: [a.threadId],
        until: new Date(h.clock.now + HOUR).toISOString(),
      });
      h.clock.now += 3 * 24 * HOUR;
      await wake();
      expect((await threadState(h, a.threadId))?.snoozedUntil).toBeNull();
      expect((await inbox()).threads.map((t) => t.id)).toEqual([a.threadId]);
    });

    it('cancels a snooze when the provider puts the thread back in the Inbox', async () => {
      const a = await h.seed({ providerMessageId: 'pm-s', providerThreadId: 'pt-s' });
      await h.command(MAIL_COMMANDS.snooze, {
        threadIds: [a.threadId],
        until: new Date(h.clock.now + HOUR).toISOString(),
      });
      await drain(h);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBeNull();
      // Moved back to the Inbox in the provider's own client.
      await h.providerUpsert([
        message({ providerMessageId: 'pm-s', providerThreadId: 'pt-s', folders: ['INBOX'] }),
      ]);
      expect((await threadState(h, a.threadId))?.snoozedUntil).toBeNull();
      h.clock.now += 2 * HOUR;
      await wake();
      expect((await threadState(h, a.threadId))?.wokeAt).toBeNull();
    });

    it('unsnoozing brings the thread back; snoozing is undoable', async () => {
      const a = await h.seed();
      const snooze = newId('cmd');
      await h.command(
        MAIL_COMMANDS.snooze,
        { threadIds: [a.threadId], until: new Date(h.clock.now + HOUR).toISOString() },
        snooze,
      );
      await h.command(MAIL_COMMANDS.undo, { commandIds: [snooze] });
      expect((await threadState(h, a.threadId))?.snoozedUntil).toBeNull();
      expect((await inbox()).threads.map((t) => t.id)).toEqual([a.threadId]);
      await h.command(MAIL_COMMANDS.snooze, {
        threadIds: [a.threadId],
        until: new Date(h.clock.now + HOUR).toISOString(),
      });
      await h.command(MAIL_COMMANDS.snooze, { threadIds: [a.threadId], until: null });
      expect((await threadState(h, a.threadId))?.snoozedUntil).toBeNull();
      expect((await inbox()).threads.map((t) => t.id)).toEqual([a.threadId]);
      await expectInvariant(h);
    });

    it('new mail clears done_at and holds the thread, except from VIP senders', async () => {
      const a = await h.seed({ providerMessageId: 'pm-d', providerThreadId: 'pt-d' });
      await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: true,
        done: true,
      });
      await drain(h);
      expect((await threadState(h, a.threadId))?.doneAt).not.toBeNull();
      await h.providerUpsert(
        [
          message({
            providerMessageId: 'pm-d2',
            providerThreadId: 'pt-d',
            from: { email: 'bob@example.com' },
          }),
        ],
        { incremental: true },
      );
      const state = await threadState(h, a.threadId);
      expect(state?.doneAt).toBeNull();
      expect(state?.heldSince).not.toBeNull();

      await handle.db.insert(senderPreferences).values({
        id: newId('spr'),
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        matchType: 'domain',
        matchValue: 'vip.example',
        priority: 'vip',
      });
      await h.providerUpsert(
        [
          message({
            providerMessageId: 'pm-v',
            providerThreadId: 'pt-v',
            from: { email: 'ceo@vip.example' },
            // A VIP passes the hold only with an authenticated From.
            capturedHeaders: [
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=pass header.from=vip.example',
              },
            ],
          }),
        ],
        { incremental: true },
      );
      const [vipThread] = (await inbox()).threads.filter((t) => t.subject === 'Subject pm-v');
      expect((await threadState(h, vipThread!.id))?.heldSince ?? null).toBeNull();
      // Listings (backfill, reconcile) never hold.
      await h.providerUpsert([message({ providerMessageId: 'pm-l', providerThreadId: 'pt-l' })]);
      const [listed] = (await inbox()).threads.filter((t) => t.subject === 'Subject pm-l');
      expect(await threadState(h, listed!.id)).toBeUndefined();
    });

    it('pages, positions and anchors on sort_at with ties', async () => {
      const at = new Date(h.clock.now - 5 * HOUR);
      const seeded = [];
      for (let index = 0; index < 5; index += 1) {
        // Three threads share one timestamp: ties broken by id.
        const date = index < 3 ? at : new Date(at.getTime() - (index + 1) * HOUR);
        seeded.push(await h.seed({ internalDate: date }));
      }
      const last = seeded.at(-1)!;
      await h.command(MAIL_COMMANDS.snooze, {
        threadIds: [last.threadId],
        until: new Date(h.clock.now + HOUR).toISOString(),
      });
      h.clock.now += HOUR;
      await wake();
      const all = (await inbox('&limit=50')).threads;
      expect(all[0]!.id).toBe(last.threadId);
      const sorted = [...all].sort(
        (a: ThreadSummary, b: ThreadSummary) =>
          (a.sortAt < b.sortAt ? 1 : a.sortAt > b.sortAt ? -1 : 0) || (a.id < b.id ? 1 : -1),
      );
      expect(all.map((t) => t.id)).toEqual(sorted.map((t) => t.id));
      // Pages of 1 and 2 cover the list exactly once (ties complete within a page).
      for (const limit of [1, 2]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const page: ThreadListResponse = await inbox(
            `&limit=${limit}${cursor ? `&after=${cursor}` : ''}`,
          );
          seen.push(...page.threads.map((t) => t.id));
          cursor = page.next;
        } while (cursor);
        expect(seen).toEqual(all.map((t) => t.id));
      }
      for (const [index, thread] of all.entries()) {
        const { body } = await getJson<{ index: number | null }>(
          h.app,
          `/v1/mail/threads/position?view=inbox&mailboxId=${h.mailbox.id}&threadId=${thread.id}`,
        );
        expect(body.index).toBe(index);
      }
      const { body: anchor } = await getJson<{ cursor: string | null }>(
        h.app,
        `/v1/mail/threads/anchor?view=inbox&mailboxId=${h.mailbox.id}&index=3`,
      );
      const from = await inbox(`&limit=50&after=${anchor.cursor}`);
      expect(from.threads.map((t) => t.id)).toEqual(all.slice(3).map((t) => t.id));
    });
  });
}
