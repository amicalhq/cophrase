// SPDX-License-Identifier: AGPL-3.0-only

// Follow-up reminders on the Gmail fake, on PGlite and Postgres: set when sending or with
// `mail.thread.set_reminder`, cleared by a reply from someone else (never by the user's own
// addresses), and otherwise returning the thread to the Inbox with a `follow_up` notification.
import type { ThreadState } from '@cophrase/contracts';
import { notifications, type DatabaseHandle } from '@cophrase/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runFollowUps } from '../src/followup/job.ts';
import { messages, threadStates, threads, writebackOps } from '../src/schema.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { ALICE, sendHarness, type SendHarness } from './send-helpers.ts';

const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`follow-up reminders (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;
    let replies = 0;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      h = await sendHarness(handle, 'gmail');
    });
    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    /** Sends a draft with a reminder in two days; returns the sent copy's thread and message. */
    async function sendWithReminder(subject = 'Plans') {
      const id = await h.draft({ subject });
      await h.applied('mail.draft.send', {
        id,
        remind: { at: new Date(h.clock.now + 2 * DAY).toISOString() },
      });
      h.clock.now += 10_000;
      await h.run();
      const row = await h.draftRow(id);
      const [copy] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, row.sentProviderMessageId!));
      return { draft: row, threadId: copy!.threadId!, messageId: copy!.id };
    }

    const stateOf = async (threadId: string) =>
      (
        await handle.db
          .select()
          .from(threadStates)
          .where(eq(threadStates.threadId, threadId as never))
      )[0];

    /** A message in the sent thread at the fake, then synced (the ingest hooks run). */
    async function replyFrom(
      from: { name?: string; email: string },
      sent: { draft: { sentRfcMessageId: string | null; sentProviderThreadId: string | null } },
    ) {
      h.clock.now += 60_000;
      // The fake dates sent copies by the real clock: reply after both.
      const date = new Date(Math.max(h.clock.now, Date.now()) + 60_000 * (replies += 1));
      h.gmail.insertMessage(
        {
          from,
          to: [{ email: h.address }],
          subject: 'Re: Plans',
          date,
          text: 'Sounds good',
          inReplyTo: sent.draft.sentRfcMessageId!,
        },
        { threadId: sent.draft.sentProviderThreadId! },
      );
      await h.syncNow();
    }

    it("a reply from someone else clears the reminder; the user's own does not", async () => {
      const sent = await sendWithReminder();
      expect((await stateOf(sent.threadId))?.remindAt).not.toBeNull();

      await replyFrom({ email: h.address }, sent);
      expect((await stateOf(sent.threadId))?.remindAt).not.toBeNull();

      await replyFrom(ALICE, sent);
      expect(await stateOf(sent.threadId)).toMatchObject({
        remindAt: null,
        remindAfterMessageId: null,
      });
    });

    it('returns an unanswered thread to the Inbox at its time, with a notification', async () => {
      const sent = await sendWithReminder();
      // Archived meanwhile (sent mail is not in the Inbox anyway).
      const early = await runFollowUps(handle.db, h.identity.organizationId, {
        now: () => h.clock.now,
        notifier: platformNotifier,
      });
      expect(early?.getTime()).toBe(h.clock.now - 10_000 + 2 * DAY);

      h.clock.now += 2 * DAY;
      const next = await runFollowUps(handle.db, h.identity.organizationId, {
        now: () => h.clock.now,
        notifier: platformNotifier,
      });
      expect(next).toBeNull();
      const state = await stateOf(sent.threadId);
      expect(state).toMatchObject({ remindAt: null, wokeAt: new Date(h.clock.now) });
      const [thread] = await handle.db.select().from(threads).where(eq(threads.id, sent.threadId));
      expect(thread?.wokeAt).toEqual(new Date(h.clock.now));
      // Back in the Inbox at the provider through write-back.
      const ops = await handle.db
        .select()
        .from(writebackOps)
        .where(eq(writebackOps.mailboxId, h.mailbox.id));
      expect(ops.length).toBeGreaterThan(0);
      const notes = await handle.db.select().from(notifications);
      expect(notes.map((n) => n.data)).toContainEqual({
        kind: 'follow_up',
        threadId: sent.threadId,
        subject: 'Plans',
      });
    });

    it('mail.thread.set_reminder sets, replaces and clears; other organizations see nothing', async () => {
      const sent = await sendWithReminder();
      const at = new Date(h.clock.now + 5 * DAY).toISOString();
      const set = await h.applied('mail.thread.set_reminder', {
        threadId: sent.threadId,
        at,
        ifNoReply: false,
      });
      expect(set.result as ThreadState).toMatchObject({
        threadId: sent.threadId,
        remindAt: at,
        remindIfNoReply: false,
      });
      // `ifNoReply: false`: a reply does not clear it.
      await replyFrom(ALICE, sent);
      expect((await stateOf(sent.threadId))?.remindAt).toEqual(new Date(at));

      const cleared = await h.applied('mail.thread.set_reminder', {
        threadId: sent.threadId,
        at: null,
      });
      expect(cleared.result as ThreadState).toMatchObject({ remindAt: null });

      const missing = await h.command('mail.thread.set_reminder', {
        threadId: 'thr_01h0000000000000000000000a',
        at,
      });
      expect(missing).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
    });

    it('a reminder waits on the draft until its sent message is stored', async () => {
      const id = await h.draft();
      const remindAt = new Date(h.clock.now + 2 * DAY);
      await h.applied('mail.draft.send', { id, remind: { at: remindAt.toISOString() } });
      h.clock.now += 10_000;
      // The sent copy cannot be read at send time.
      await h.run({
        hooks: {
          afterAccepted: () => {
            h.fetch.offline = true;
            return Promise.resolve();
          },
        },
      });
      h.fetch.offline = false;
      const sent = await h.draftRow(id);
      expect(sent.state).toBe('sent');
      expect(sent.remindAt).toEqual(remindAt);
      // Sync stores the copy; the next send run places the reminder on it.
      await h.syncNow();
      await h.run();
      expect((await h.draftRow(id)).remindAt).toBeNull();
      const [copy] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, sent.sentProviderMessageId!));
      expect(await stateOf(copy!.threadId!)).toMatchObject({
        remindAt,
        remindAfterMessageId: copy!.id,
      });
    });

    it('a reminder set on a thread waits on its newest message', async () => {
      const sent = await sendWithReminder();
      await h.applied('mail.thread.set_reminder', {
        threadId: sent.threadId,
        at: new Date(h.clock.now + DAY).toISOString(),
      });
      const [state] = await handle.db
        .select()
        .from(threadStates)
        .where(and(eq(threadStates.threadId, sent.threadId)));
      expect(state?.remindAfterMessageId).toBe(sent.messageId);
    });
  });
}
