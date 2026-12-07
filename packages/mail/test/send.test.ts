// SPDX-License-Identifier: AGPL-3.0-only

// The send pipeline end to end against the Gmail and Graph fakes, on PGlite and Postgres:
// queueing and the undo window, unsend against the claim, exactly once across lost responses, a
// killed run and a lost lease, recovery through `findSent`, retries, permanent failures,
// scheduled sends and the overdue hold, grant loss and re-link, the sent copy settled
// into its thread exactly once.
import { enqueueJob, jobs, notifications, userSettings, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createOutgoingSanitizer } from '@cophrase/sanitize';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureProviderDraft } from '../src/drafts/index.ts';
import { leaveProviderCopy } from '../src/drafts/move.ts';
import { setMailboxStatus } from '../src/repository.ts';
import { drafts, mailboxes, messages, threadStates } from '../src/schema.ts';
import { SendLeaseLost } from '../src/send/job.ts';
import {
  registerSendAuthorizer,
  registerSendGuard,
  registerSentHandler,
  type SendAttempt,
} from '../src/access-hooks.ts';
import { SEND_JOB } from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { mailboxRow } from './sync-helpers.ts';
import { ALICE, isSendRequest, sendHarness, type SendHarness } from './send-helpers.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Lease (30 s) + grace (60 s). */
const GRACE = 90 * SECOND;

for (const driver of DRIVERS) {
  for (const provider of ['gmail', 'microsoft'] as const) {
    describe.runIf(driver.enabled)(`send pipeline on ${provider} (${driver.name})`, () => {
      let handle: DatabaseHandle;
      let h: SendHarness;

      beforeEach(async () => {
        handle = await createMailDatabase(driver);
        h = await sendHarness(handle, provider);
      });
      afterEach(async () => {
        await h?.close();
        await handle?.close();
      });

      const send = (id: string, extra: Record<string, unknown> = {}) =>
        h.applied('mail.draft.send', { id, ...extra });
      const unsend = async (id: string) =>
        (await h.applied('mail.draft.unsend', { id })).result as {
          outcome: string;
          state?: string | null;
        };

      it('queues for the undo window, then sends once and settles the copy into its thread', async () => {
        const id = await h.draft();
        const queued = await send(id);
        expect(queued.result).toMatchObject({
          draftId: id,
          state: 'queued',
          scheduled: false,
          sendAt: new Date(h.clock.now + 10 * SECOND).toISOString(),
        });
        // Inside the undo window nothing reaches the provider.
        const early = await h.run();
        expect(early.nextAt?.toISOString()).toBe(new Date(h.clock.now + 10 * SECOND).toISOString());
        expect(h.deliveries()).toBe(0);

        h.clock.now += 10 * SECOND;
        await h.run();
        expect(h.deliveries()).toBe(1);
        const row = await h.draftRow(id);
        expect(row).toMatchObject({ state: 'sent', sendLeaseToken: null, failureCode: null });
        expect(row.sentProviderMessageId).toBeTruthy();
        expect(row.sentRfcMessageId).toBeTruthy();
        // The sent copy shows at once, in a thread.
        const [copy] = await handle.db
          .select()
          .from(messages)
          .where(eq(messages.providerMessageId, row.sentProviderMessageId!));
        expect(copy?.threadId).toBeTruthy();
        // A later sync keeps exactly one copy.
        await h.syncNow();
        expect(await h.localCopies(row.sentRfcMessageId!)).toHaveLength(1);
      });

      it('unsends inside the window and after send_at before a claim, with no provider call', async () => {
        const id = await h.draft();
        await send(id);
        expect(await unsend(id)).toMatchObject({ outcome: 'unsent' });
        expect((await h.draftRow(id)).state).toBe('editing');

        await send(id);
        h.clock.now += 15 * SECOND; // send_at passed, no claim yet
        expect(await unsend(id)).toMatchObject({ outcome: 'unsent' });
        await h.run();
        expect(h.deliveries()).toBe(0);
        expect((await h.draftRow(id)).state).toBe('editing');
      });

      it('loses cleanly to a claimed send: unsend answers too_late and the send completes', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        let during: unknown = null;
        await h.run({
          hooks: {
            afterAccepted: async () => {
              during = await unsend(id);
            },
          },
        });
        expect(during).toEqual({ outcome: 'too_late', state: 'sending' });
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(await unsend(id)).toEqual({ outcome: 'too_late', state: 'sent' });
        expect(h.deliveries()).toBe(1);
      });

      it('recovers a lost send response through findSent without sending twice', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        h.fetch.loseAfter = isSendRequest;
        await h.run();
        expect(h.deliveries()).toBe(1);
        const after = await h.draftRow(id);
        // Gmail: our call ended without an answer, so the draft stays sending (Outbox) with no
        // owner and recovery due soon. Graph's adapter re-reads the draft itself and returns the
        // receipt at once.
        expect(after).toMatchObject(
          provider === 'gmail' ? { state: 'sending', sendLeaseToken: null } : { state: 'sent' },
        );
        if (provider === 'gmail') {
          // A network error may have abandoned a request still executing: the first ask waits
          // lease + grace from `send_started_at`.
          expect(after.retryAt?.getTime()).toBe(after.sendStartedAt!.getTime() + GRACE);
          h.clock.now += 30 * SECOND;
          await h.run();
          expect((await h.draftRow(id)).state).toBe('sending');
        }

        h.clock.now += GRACE;
        await h.run();
        expect(h.deliveries()).toBe(1);
        expect((await h.draftRow(id)).state).toBe('sent');
      });

      it('a killed run between acceptance and commit: the next claim waits lease + grace, then finds it sent', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        await expect(
          h.run({
            hooks: {
              afterAccepted: () => Promise.reject(new Error('SIGKILL')),
            },
          }),
        ).rejects.toThrow('SIGKILL');
        expect(h.deliveries()).toBe(1);
        const killed = await h.draftRow(id);
        expect(killed.state).toBe('sending');
        expect(killed.sendStartedAt).not.toBeNull();

        // Inside lease + grace the dead run's call may still be in flight: wait.
        h.clock.now += 30 * SECOND;
        const waiting = await h.run();
        expect(waiting.nextAt?.getTime()).toBe(killed.sendStartedAt!.getTime() + GRACE);
        expect((await h.draftRow(id)).state).toBe('sending');

        h.clock.now = killed.sendStartedAt!.getTime() + GRACE;
        await h.run();
        expect(h.deliveries()).toBe(1);
        expect((await h.draftRow(id)).state).toBe('sent');
      });

      it('a lost lease between acceptance and commit writes nothing; the new claim recovers once', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        await expect(
          h.run({
            token: 'old-lease',
            hooks: {
              afterAccepted: async () => {
                // The old run stalls past its lease; a new claim takes over and finishes.
                h.clock.now += GRACE;
                await h.run({ token: 'new-lease' });
              },
            },
          }),
        ).rejects.toBeInstanceOf(SendLeaseLost);
        expect(h.deliveries()).toBe(1);
        const row = await h.draftRow(id);
        expect(row.state).toBe('sent');
        expect(await h.localCopies(row.sentRfcMessageId!)).toHaveLength(1);
      });

      it('concurrent claims send once', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        const results = await Promise.allSettled([
          h.run({ token: 'a' }),
          h.run({ token: 'b' }),
          h.run({ token: 'c' }),
        ]);
        // A run that lost the draft to another stops without writing.
        for (const result of results) {
          if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(SendLeaseLost);
        }
        expect(h.deliveries()).toBe(1);
        expect((await h.draftRow(id)).state).toBe('sent');
      });

      it.runIf(driver.name === 'postgres')(
        'concurrent claims send exactly once, 50 times over (real row locks)',
        async () => {
          for (let round = 1; round <= 50; round += 1) {
            const id = await h.draft({ subject: `Round ${round}` });
            await send(id);
            h.clock.now += 10 * SECOND;
            const results = await Promise.allSettled([
              h.run({ token: `a${round}` }),
              h.run({ token: `b${round}` }),
              h.run({ token: `c${round}` }),
            ]);
            const row = await h.draftRow(id);
            // One line per round on failure: who rejected with what, and where the draft is.
            expect({
              round,
              deliveries: h.deliveries(),
              // One run saved the provider draft: a second claimant never ran a save of its own.
              draftsCreated: h.draftsCreated(),
              state: row.state,
              lastErrorCode: row.lastErrorCode,
              failureCode: row.failureCode,
              rejected: results
                .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
                .map((r) => (r.reason as Error).name)
                .filter((name) => name !== 'SendLeaseLost'),
            }).toEqual({
              round,
              deliveries: round,
              draftsCreated: round,
              state: 'sent',
              lastErrorCode: null,
              failureCode: null,
              rejected: [],
            });
          }
        },
        600_000,
      );

      it('retries a network error before the request and a 429, keeping the draft in the Outbox', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        h.fetch.failBefore = isSendRequest;
        await h.run();
        expect(h.deliveries()).toBe(0);
        expect((await h.draftRow(id)).state).toBe('sending');
        h.clock.now += GRACE;
        // findSent: the draft is still there unsent → sent again.
        await h.run();
        expect(h.deliveries()).toBe(1);
        expect((await h.draftRow(id)).state).toBe('sent');

        // A 429 on the send call: a gateway may answer it for a request the provider still
        // takes, so recovery asks after the Retry-After instead of sending again on a guess.
        const second = await h.draft({ subject: 'Throttled' });
        await send(second);
        h.clock.now += 10 * SECOND;
        h.fetch.respond = {
          match: isSendRequest,
          status: 429,
          after: false,
          retryAfterSeconds: 20,
        };
        await h.run();
        const throttled = await h.draftRow(second);
        expect(throttled).toMatchObject({ state: 'sending', sendLeaseToken: null });
        expect(throttled.sendStartedAt).not.toBeNull();
        expect(throttled.retryAt!.getTime()).toBeGreaterThanOrEqual(h.clock.now + 20 * SECOND);
        h.clock.now = throttled.retryAt!.getTime();
        await h.run();
        expect((await h.draftRow(second)).state).toBe('sent');
        expect(h.deliveries()).toBe(2);
      });

      it('fails permanently on a refused send, notifies, and keeps the draft editable', async () => {
        if (provider === 'gmail') h.gmail.setDailySendLimit(0);
        else h.graph.setGrantedScopes(['Mail.ReadWrite']);
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        await h.run();
        const row = await h.draftRow(id);
        expect(row).toMatchObject({
          state: 'failed',
          failureCode: provider === 'gmail' ? 'sending_limit' : 'send_not_allowed',
        });
        expect(h.deliveries()).toBe(0);
        const [notice] = await handle.db.select().from(notifications);
        expect(notice?.data).toMatchObject({ kind: 'send_failed', draftId: id });
        // Failed drafts can be sent again (the composer edits or retries them).
        if (provider === 'gmail') h.gmail.setDailySendLimit(null);
        else h.graph.setGrantedScopes(['Mail.ReadWrite', 'Mail.Send']);
        await send(id);
        h.clock.now += 10 * SECOND;
        await h.run();
        expect((await h.draftRow(id)).state).toBe('sent');
      });

      it('refuses unsendable recipients at send and fails them in the job', async () => {
        const id = await h.draft({
          addresses: { to: [{ email: 'not an address' }], cc: [], bcc: [] },
        });
        const refused = await h.command('mail.draft.send', { id });
        expect(refused).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
        expect((await h.draftRow(id)).state).toBe('editing');

        const queued = await h.draft({
          addresses: { to: [{ email: 'bad@@example' }], cc: [], bcc: [] },
          state: 'queued',
          sendAt: new Date(h.clock.now),
        });
        await h.run();
        expect(await h.draftRow(queued)).toMatchObject({
          state: 'failed',
          failureCode: 'invalid_recipient',
        });
      });

      it('scheduled sends fire on time; more than an hour late they are held', async () => {
        const onTime = await h.draft({ subject: 'On time' });
        const at = new Date(h.clock.now + 2 * 3_600_000);
        await send(onTime, { sendAt: at.toISOString() });
        expect((await h.draftRow(onTime)).scheduled).toBe(true);
        // Before its time nothing goes; the job is due exactly then.
        h.clock.now = at.getTime() - 3 * MINUTE;
        expect((await h.run()).nextAt?.getTime()).toBe(at.getTime());
        h.clock.now = at.getTime();
        await h.run();
        expect((await h.draftRow(onTime)).state).toBe('sent');

        // Up to an hour late it still sends.
        const late = await h.draft({ subject: 'Late' });
        await send(late, { sendAt: new Date(h.clock.now + MINUTE).toISOString() });
        h.clock.now += 60 * MINUTE;
        await h.run();
        expect((await h.draftRow(late)).state).toBe('sent');

        // The app was closed past its time by more than an hour: held for the user.
        const held = await h.draft({ subject: 'Held' });
        await send(held, { sendAt: new Date(h.clock.now + MINUTE).toISOString() });
        // An undo-window send pressed just before quitting always goes.
        const undo = await h.draft({ subject: 'Undo window' });
        await send(undo);
        h.clock.now += 3 * 3_600_000;
        await h.run();
        expect(await h.draftRow(held)).toMatchObject({ state: 'failed', failureCode: 'overdue' });
        expect((await h.draftRow(undo)).state).toBe('sent');
        expect(h.deliveries()).toBe(3);
        const notices = await handle.db.select().from(notifications);
        expect(notices.map((n) => n.data)).toContainEqual(
          expect.objectContaining({ kind: 'send_failed', draftId: held, code: 'overdue' }),
        );
      });

      it('grant loss pauses the queue; a re-link resumes it', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        // The provider refuses the token and the refresh fails: the grant is gone.
        if (provider === 'gmail') h.gmail.setAccessToken('rotated-elsewhere');
        else h.graph.accessToken = 'rotated-elsewhere';
        const paused = await h.run();
        expect(paused).toEqual({ nextAt: null, paused: true });
        expect((await mailboxRow(handle, h.mailbox.id))?.status).toBe('reconnect_required');
        expect(await h.draftRow(id)).toMatchObject({ state: 'queued', sendStartedAt: null });
        // While paused nothing is tried.
        h.clock.now += 3_600_000;
        expect(await h.run()).toEqual({ nextAt: null, paused: true });
        expect(h.deliveries()).toBe(0);

        // Re-link: valid credentials, the mailbox syncs again; the undo-window send goes at once.
        h.credentials.invalid.delete(h.mailbox.id);
        h.grant('relinked');
        if (provider === 'gmail') h.gmail.setAccessToken('relinked');
        else h.graph.accessToken = 'relinked';
        await handle.db.transaction((tx) => setMailboxStatus(tx, h.mailbox, 'ready'));
        await h.run();
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(h.deliveries()).toBe(1);
      });

      it('sends a draft the drafts job already saved, without a second provider draft', async () => {
        // Saved to the provider as the drafts job does, then edited locally (unsaved revision).
        const id = await h.draft();
        const [mailbox] = await handle.db
          .select()
          .from(mailboxes)
          .where(eq(mailboxes.id, h.mailbox.id));
        const adapter = await h.sync.engine.adapterFor(handle.db, mailbox!);
        const saved = await ensureProviderDraft(
          {
            db: handle.db,
            mailbox: mailbox!,
            adapter,
            options: { outgoing: createOutgoingSanitizer(), blobs: h.blobs },
            now: () => h.clock.now,
          },
          id,
        );
        expect(saved?.upToDate).toBe(true);
        const providerDrafts = () =>
          provider === 'gmail' ? h.gmail.draftList().length : h.graph.draftList().length;
        expect(providerDrafts()).toBe(1);
        await handle.db
          .update(drafts)
          .set({ subject: 'Plans (edited)', revision: sql`${drafts.revision} + 1` })
          .where(eq(drafts.id, id));

        await send(id);
        h.clock.now += 10 * SECOND;
        await h.run();
        const row = await h.draftRow(id);
        expect(row.state).toBe('sent');
        expect(h.deliveries()).toBe(1);
        // The job saved the edit to the same provider draft and learnt its new version: no 412,
        // no copy, nothing left in Drafts.
        expect(providerDrafts()).toBe(0);
        const savedRef = saved!.ref as { draftId?: string; id?: string };
        expect(row.providerDraftId).toBe(savedRef.draftId ?? savedRef.id);
        const copies = await handle.db
          .select()
          .from(drafts)
          .where(and(eq(drafts.mailboxId, h.mailbox.id), eq(drafts.notice, 'provider_copy')));
        expect(copies).toHaveLength(0);
        // The edited revision is what went out (the Gmail fake keeps the raw message).
        if (provider === 'gmail') {
          expect(h.gmail.rawMessage(row.sentProviderMessageId!)).toContain('Plans (edited)');
        }
      });

      it('a 503 before or a 504 after the provider took the send: recovery, one delivery', async () => {
        const before = await h.draft({ subject: 'Unavailable' });
        await send(before);
        h.clock.now += 10 * SECOND;
        h.fetch.respond = { match: isSendRequest, status: 503, after: false };
        await h.run();
        expect(h.deliveries()).toBe(0);
        expect((await h.draftRow(before)).state).toBe('sending');
        for (let i = 0; i < 6 && (await h.draftRow(before)).state === 'sending'; i += 1) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        expect((await h.draftRow(before)).state).toBe('sent');
        expect(h.deliveries()).toBe(1);

        const after = await h.draft({ subject: 'Gateway timeout' });
        await send(after);
        h.clock.now += 10 * SECOND;
        h.fetch.respond = { match: isSendRequest, status: 504, after: true };
        await h.run();
        expect(h.deliveries()).toBe(2);
        for (let i = 0; i < 6 && (await h.draftRow(after)).state === 'sending'; i += 1) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        expect((await h.draftRow(after)).state).toBe('sent');
        // Accepted once, never sent again.
        expect(h.deliveries()).toBe(2);
      });

      it('offline during recovery never uses up the window; back online it sends once', async () => {
        const id = await h.draft();
        await send(id);
        h.clock.now += 10 * SECOND;
        // The send reaches the provider, its answer is lost, and the laptop goes offline.
        h.fetch.loseAfter = (url, init) => {
          const match = isSendRequest(url, init);
          if (match) h.fetch.offline = true;
          return match;
        };
        await h.run();
        expect(h.deliveries()).toBe(1);
        for (let elapsed = 0; elapsed < 15 * MINUTE; elapsed += 30 * SECOND) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        expect((await h.draftRow(id)).state).toBe('sending');
        h.fetch.offline = false;
        for (let i = 0; i < 4 && (await h.draftRow(id)).state === 'sending'; i += 1) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(h.deliveries()).toBe(1);
      });

      it('holds an overdue scheduled send before resending in recovery', async () => {
        const id = await h.draft();
        const at = new Date(h.clock.now + MINUTE);
        await send(id, { sendAt: at.toISOString() });
        h.clock.now = at.getTime();
        h.fetch.failBefore = isSendRequest;
        await h.run();
        expect((await h.draftRow(id)).state).toBe('sending');
        // Offline past the hour: when recovery finds the draft unsent, it is held, not sent.
        h.clock.now = at.getTime() + 61 * MINUTE;
        await h.run();
        expect(await h.draftRow(id)).toMatchObject({ state: 'failed', failureCode: 'overdue' });
        expect(h.deliveries()).toBe(0);
      });

      it('credits whoever queued the send at the sent point, not the draft author', async () => {
        // Someone else's draft a send authorizer lets the caller send.
        const author = newId('usr');
        const id = await h.draft({ userId: author });
        const sentBy: Id<'usr'>[] = [];
        const unregister = [
          registerSendAuthorizer(
            (_tx, attempt) => Promise.resolve(attempt.draftId === id),
            'test-authorizer',
          ),
          registerSentHandler((_tx, event) => {
            if (event.draftId === id) sentBy.push(event.sentBy);
            return Promise.resolve();
          }, 'test-sent-by'),
        ];
        try {
          await send(id);
          expect((await h.draftRow(id)).sendRequestedBy).toBe(h.identity.userId);
          h.clock.now += 10 * SECOND;
          await h.run();
          expect(await h.draftRow(id)).toMatchObject({ state: 'sent', userId: author });
          expect(sentBy).toEqual([h.identity.userId]);
        } finally {
          for (const drop of unregister) drop();
        }
      });

      it('sets the follow-up reminder on the sent thread', async () => {
        const id = await h.draft();
        const remindAt = new Date(h.clock.now + 2 * 86_400_000);
        await send(id, { remind: { at: remindAt.toISOString() } });
        h.clock.now += 10 * SECOND;
        await h.run();
        const row = await h.draftRow(id);
        expect(row).toMatchObject({ state: 'sent', remindAt: null });
        const [copy] = await handle.db
          .select()
          .from(messages)
          .where(eq(messages.providerMessageId, row.sentProviderMessageId!));
        const [state] = await handle.db
          .select()
          .from(threadStates)
          .where(and(eq(threadStates.threadId, copy!.threadId!)));
        expect(state).toMatchObject({
          remindAt,
          remindIfNoReply: true,
          remindAfterMessageId: copy!.id,
          remindSetBy: 'user',
        });
      });
    });
  }

  describe.runIf(driver.enabled)(`send pipeline provider specifics (${driver.name})`, () => {
    let handle: DatabaseHandle;
    beforeEach(async () => {
      handle = await createMailDatabase(driver);
    });
    afterEach(async () => {
      await handle?.close();
    });

    it('Gmail: search lag and a rewritten Message-ID still end in one send', async () => {
      const h = await sendHarness(handle, 'gmail');
      try {
        h.gmail.setRewriteMessageIds(true);
        h.gmail.setSearchLag(3);
        const id = await h.draft();
        await h.applied('mail.draft.send', { id });
        h.clock.now += 10 * SECOND;
        h.fetch.loseAfter = isSendRequest;
        await h.run();
        for (let i = 0; i < 8 && (await h.draftRow(id)).state !== 'sent'; i += 1) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        const row = await h.draftRow(id);
        expect(row.state).toBe('sent');
        expect(h.deliveries()).toBe(1);
        // The receipt records the Message-ID Gmail stored.
        expect(row.sentRfcMessageId).toBe(h.gmail.deliveries[0]!.storedMessageId);
      } finally {
        await h.close();
      }
    });

    it('Gmail: not found for ten minutes ends in outcome_unknown, never sent', async () => {
      const h = await sendHarness(handle, 'gmail');
      try {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id });
        h.clock.now += 10 * SECOND;
        h.fetch.loseAfter = isSendRequest;
        await h.run();
        // Sent, but its Sent copy is gone before we look (deleted elsewhere): never found.
        h.gmail.deleteMessage(h.gmail.deliveries[0]!.messageId);
        const started = (await h.draftRow(id)).sendStartedAt!.getTime();
        for (let i = 0; i < 30 && (await h.draftRow(id)).state === 'sending'; i += 1) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        const row = await h.draftRow(id);
        expect(row).toMatchObject({ state: 'failed', failureCode: 'outcome_unknown' });
        expect(h.clock.now - started).toBeGreaterThanOrEqual(10 * MINUTE);
        expect(h.deliveries()).toBe(1);

        // "Send again" is a new message: a new Message-ID, no link to the old provider draft.
        await h.applied('mail.draft.send', { id });
        const requeued = await h.draftRow(id);
        expect(requeued.rfcMessageId).not.toBe(row.rfcMessageId);
        expect(requeued).toMatchObject({ providerRef: null, providerDraftId: null });
        h.clock.now += 10 * SECOND;
        await h.run();
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(h.deliveries()).toBe(2);
        expect(h.gmail.deliveries[1]!.rfcMessageId).toBe(requeued.rfcMessageId);
      } finally {
        await h.close();
      }
    });

    it('Graph: isDraft false with a delayed Sent copy is sent; a 404 is never read as sent', async () => {
      const h = await sendHarness(handle, 'microsoft');
      try {
        h.graph.setSentCopyLag(5);
        const id = await h.draft();
        await h.applied('mail.draft.send', { id });
        h.clock.now += 10 * SECOND;
        h.fetch.loseAfter = isSendRequest;
        await h.run();
        h.clock.now += GRACE;
        await h.run();
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(h.deliveries()).toBe(1);

        // Never sent and the provider draft discarded elsewhere: 404, nothing in Sent Items.
        const gone = await h.draft({ subject: 'Discarded elsewhere' });
        await h.applied('mail.draft.send', { id: gone });
        h.clock.now += 10 * SECOND;
        h.fetch.failBefore = isSendRequest;
        await h.run();
        const row = await h.draftRow(gone);
        expect(h.graph.discardDraftByMessageId(row.rfcMessageId)).toBe(true);
        for (let i = 0; i < 30 && (await h.draftRow(gone)).state === 'sending'; i += 1) {
          h.clock.now += 30 * SECOND;
          await h.run();
        }
        expect(await h.draftRow(gone)).toMatchObject({
          state: 'failed',
          failureCode: 'outcome_unknown',
        });
        expect(h.deliveries()).toBe(1);
      } finally {
        await h.close();
      }
    });

    it('a claim held by a live job is left alone; once its lease expires it is taken over', async () => {
      const h = await sendHarness(handle, 'gmail');
      try {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id });
        h.clock.now += 10 * SECOND;
        // Claimed long ago by a run whose job still holds a live lease (a slow save, say).
        const jobId = await enqueueJob(handle.db, {
          kind: SEND_JOB,
          payload: { mailboxId: h.mailbox.id },
          organizationId: h.identity.organizationId,
        });
        await handle.db
          .update(jobs)
          .set({
            status: 'running',
            leaseToken: 'held',
            leaseExpiresAt: sql`now() + interval '60 seconds'`,
          })
          .where(eq(jobs.id, jobId));
        await handle.db
          .update(drafts)
          .set({
            state: 'sending',
            sendLeaseToken: 'held',
            sendClaimedAt: sql`now() - interval '1 hour'`,
          })
          .where(eq(drafts.id, id));
        const left = await h.run({ token: 'other' });
        expect(left).toEqual({ nextAt: new Date(h.clock.now + 30 * SECOND), paused: false });
        expect(await h.draftRow(id)).toMatchObject({ state: 'sending', sendLeaseToken: 'held' });
        expect(h.draftsCreated()).toBe(0);

        // The job's lease expired (the run died): the claim is taken over and sent once.
        await handle.db
          .update(jobs)
          .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
          .where(eq(jobs.id, jobId));
        await h.run({ token: 'other' });
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(h.deliveries()).toBe(1);
        expect(h.draftsCreated()).toBe(1);
      } finally {
        await h.close();
      }
    });

    it('a claim without a job is taken over only once it is a lease old (database clock)', async () => {
      const h = await sendHarness(handle, 'gmail');
      try {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id });
        h.clock.now += 10 * SECOND;
        // Just claimed by a run with no job row: it may be alive.
        await handle.db
          .update(drafts)
          .set({ state: 'sending', sendLeaseToken: 'held', sendClaimedAt: sql`now()` })
          .where(eq(drafts.id, id));
        // The app clock jumping ahead changes nothing: the age is measured by the database.
        h.clock.now += 3_600_000;
        const left = await h.run({ token: 'other' });
        expect(left).toEqual({ nextAt: new Date(h.clock.now + 30 * SECOND), paused: false });
        expect(await h.draftRow(id)).toMatchObject({ state: 'sending', sendLeaseToken: 'held' });
        expect(h.draftsCreated()).toBe(0);

        await handle.db
          .update(drafts)
          .set({ sendClaimedAt: sql`now() - interval '31 seconds'` })
          .where(eq(drafts.id, id));
        await h.run({ token: 'other' });
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(h.deliveries()).toBe(1);
      } finally {
        await h.close();
      }
    });

    describe('send options on every path', () => {
      // A sample guard and handlers that record the options each hook sees, by path.
      const OPTIONS = { sampleReview: { confirmed: true } };
      let h: SendHarness;
      let seen: {
        path: string;
        draftId: string;
        userId?: string;
        options: SendAttempt['options'];
      }[];
      let unregister: (() => void)[];
      /** Drafts the sample authorizer lets the caller send. */
      let allowed: Set<string>;

      beforeEach(async () => {
        h = await sendHarness(handle, 'gmail');
        seen = [];
        allowed = new Set();
        const record =
          (path: string) =>
          (
            attempt: { draftId: string; ctx?: { userId: string } } & Pick<SendAttempt, 'options'>,
          ) => {
            seen.push({
              path,
              draftId: attempt.draftId,
              ...(attempt.ctx ? { userId: attempt.ctx.userId } : {}),
              options: attempt.options,
            });
          };
        const check = record('check');
        const restore = record('restore');
        const authorize = record('authorize');
        const sent = record('sent');
        unregister = [
          registerSendGuard(
            {
              check: (_tx, attempt) => Promise.resolve(check(attempt)),
              restore: (_tx, attempt) => Promise.resolve(restore(attempt)),
            },
            'sample-guard',
          ),
          registerSendAuthorizer((_tx, attempt) => {
            authorize(attempt);
            return Promise.resolve(allowed.has(attempt.draftId));
          }, 'sample-authorizer'),
          registerSentHandler((_tx, event) => Promise.resolve(sent(event)), 'sample-sent'),
        ];
      });
      afterEach(async () => {
        for (const drop of unregister) drop();
        await h.close();
      });

      const paths = (id: string) =>
        seen
          .filter((entry) => entry.draftId === id)
          .map(({ path, options }) => ({ path, options }));

      it('reach the guard when queued, are stored, and are absent when the send has none', async () => {
        const first = await h.draft();
        await h.applied('mail.draft.send', { id: first, options: OPTIONS });
        expect((await h.draftRow(first)).sendOptions).toEqual(OPTIONS);
        const second = await h.draft();
        await h.applied('mail.draft.send', { id: second });
        expect((await h.draftRow(second)).sendOptions).toBeNull();
        expect(paths(first)).toEqual([{ path: 'check', options: OPTIONS }]);
        expect(paths(second)).toEqual([{ path: 'check', options: undefined }]);
      });

      it('reach the send authorizer for someone else’s draft', async () => {
        const id = await h.draft({ userId: newId('usr') });
        allowed.add(id);
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        expect(paths(id)).toEqual([
          { path: 'authorize', options: OPTIONS },
          { path: 'check', options: OPTIONS },
        ]);
      });

      it('reach restore on undo, which clears them', async () => {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        await h.applied('mail.draft.unsend', { id });
        expect(paths(id)).toEqual([
          { path: 'check', options: OPTIONS },
          { path: 'restore', options: OPTIONS },
        ]);
        expect(await h.draftRow(id)).toMatchObject({ state: 'editing', sendOptions: null });
      });

      it('reach the sent handlers when a scheduled send fires, then are cleared', async () => {
        const id = await h.draft();
        const at = new Date(h.clock.now + 30 * MINUTE);
        await h.applied('mail.draft.send', { id, sendAt: at.toISOString(), options: OPTIONS });
        h.clock.now = at.getTime();
        await h.run();
        expect(paths(id)).toEqual([
          { path: 'check', options: OPTIONS },
          { path: 'sent', options: OPTIONS },
        ]);
        expect(await h.draftRow(id)).toMatchObject({ state: 'sent', sendOptions: null });
      });

      it('reach the sent handlers after the send job retried the send', async () => {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        h.clock.now += 10 * SECOND;
        h.fetch.failBefore = isSendRequest;
        await h.run();
        expect(await h.draftRow(id)).toMatchObject({ state: 'sending', sendOptions: OPTIONS });
        h.clock.now += GRACE;
        await h.run();
        expect(h.deliveries()).toBe(1);
        expect(paths(id)).toEqual([
          { path: 'check', options: OPTIONS },
          { path: 'sent', options: OPTIONS },
        ]);
      });

      it('are replaced when a failed draft is queued again', async () => {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        h.gmail.setDailySendLimit(0);
        h.clock.now += 10 * SECOND;
        await h.run();
        expect((await h.draftRow(id)).state).toBe('failed');
        h.gmail.setDailySendLimit(null);
        await h.applied('mail.draft.send', { id });
        expect((await h.draftRow(id)).sendOptions).toBeNull();
        h.clock.now += 10 * SECOND;
        await h.run();
        expect(paths(id)).toEqual([
          { path: 'check', options: OPTIONS },
          { path: 'check', options: undefined },
          { path: 'sent', options: undefined },
        ]);
      });

      it('are cleared when a queued draft is edited back to editing', async () => {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        const { revision } = await h.draftRow(id);
        const response = await h.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: {
            id: newId('cmd'),
            type: 'mail.draft.save',
            expectedRevision: revision,
            payload: { id, patch: { subject: 'Edited' } },
          },
        });
        expect(response.json()).toMatchObject({ status: 'applied' });
        expect(await h.draftRow(id)).toMatchObject({ state: 'editing', sendOptions: null });
        // Only undo send calls `restore`.
        expect(paths(id)).toEqual([{ path: 'check', options: OPTIONS }]);
      });

      it('are cleared when a queued draft is discarded', async () => {
        // A provider copy keeps the discarded row until the drafts job deletes it there.
        const id = await h.draft({ providerDraftId: 'provider-draft-1' });
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        await h.applied('mail.draft.discard', { id });
        const row = await h.draftRow(id);
        expect(row.discardedAt).not.toBeNull();
        expect(row).toMatchObject({ state: 'editing', sendOptions: null });
      });

      it('are not copied to the row a move leaves for the old provider copy', async () => {
        const id = await h.draft({ providerDraftId: 'provider-draft-2' });
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        const before = await h.draftRow(id);
        expect(before.sendOptions).toEqual(OPTIONS);
        // As the save that moves it does first: the moved row releases its old provider link.
        await handle.db.update(drafts).set({ providerDraftId: null }).where(eq(drafts.id, id));
        const left = await handle.db.transaction((tx) =>
          leaveProviderCopy(tx, before, h.clock.now),
        );
        expect(left).not.toBeNull();
        expect(await h.draftRow(left!)).toMatchObject({ movedToId: id, sendOptions: null });
      });

      it('reach the send authorizer for the caller’s own draft on a mailbox they may not send from', async () => {
        const id = await h.draft();
        // The mailbox now belongs to someone else: the caller's draft on it needs an authorizer.
        await handle.db
          .update(mailboxes)
          .set({ ownerUserId: newId('usr') })
          .where(eq(mailboxes.id, h.mailbox.id));
        const refused = await h.command('mail.draft.send', { id, options: OPTIONS });
        expect(refused).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
        allowed.add(id);
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        expect(paths(id)).toEqual([
          { path: 'authorize', options: OPTIONS },
          { path: 'authorize', options: OPTIONS },
          { path: 'check', options: OPTIONS },
        ]);
      });

      it('reach restore under the author when another member queued the send', async () => {
        const id = await h.draft();
        await h.applied('mail.draft.send', { id, options: OPTIONS });
        // As if another member had queued it with their options (a send authorizer let them).
        const other = newId('usr');
        const theirs = { sampleReview: { confirmed: false } };
        await handle.db
          .update(drafts)
          .set({ sendRequestedBy: other, sendOptions: theirs })
          .where(eq(drafts.id, id));
        await h.applied('mail.draft.unsend', { id });
        expect(seen.filter((entry) => entry.draftId === id && entry.path === 'restore')).toEqual([
          { path: 'restore', draftId: id, userId: h.identity.userId, options: theirs },
        ]);
      });
    });

    it('reads the undo delay from compose settings', async () => {
      const h = await sendHarness(handle, 'gmail');
      try {
        await handle.db.insert(userSettings).values({
          organizationId: h.identity.organizationId,
          userId: h.identity.userId,
          key: 'compose',
          value: { undoSendSeconds: 0 },
        });
        const id = await h.draft();
        const queued = await h.applied('mail.draft.send', { id });
        expect(queued.result).toMatchObject({ sendAt: new Date(h.clock.now).toISOString() });
        await h.run();
        expect((await h.draftRow(id)).state).toBe('sent');
        expect(ALICE.email).toBe(h.gmail.deliveries[0]!.to[0]);
      } finally {
        await h.close();
      }
    });
  });
}
