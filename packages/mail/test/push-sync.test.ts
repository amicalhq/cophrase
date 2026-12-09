// SPDX-License-Identifier: AGPL-3.0-only

// Push sync end to end with the fakes: a notification makes the next sync pick the change up
// within seconds while polling has slowed down; subscriptions renew before expiry, a failed or
// lapsed one is logged and polling returns to its normal interval; removing the mailbox (or
// turning calendar off) removes its subscriptions at the provider. On PGlite and Postgres.
import { jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createJobRunner } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setMailboxServices } from '../src/repository.ts';
import { messages, providerSubscriptions } from '../src/schema.ts';
import { PUSH_JOB, PUSH_NOT_SUPPORTED } from '../src/push/service.ts';
import { SYNC_JOB, ensureMailboxJob } from '../src/sync/index.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { collectingLog, pushHarness, type PushHarness } from './push-helpers.ts';
import { recent } from './sync-helpers.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const MINUTE = 60_000;
const DAY = 86_400_000;
const alice = { name: 'Alice', email: 'alice@example.com' };
const me = { name: 'Me', email: 'user@cophrase.test' };
const input = (n: number, date: Date) => ({
  from: alice,
  to: [me],
  subject: `Message ${n}`,
  date,
  text: `Body ${n}`,
});

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`push sync (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: PushHarness;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      h = await pushHarness(handle);
    });
    afterEach(async () => {
      await h.close();
      await handle.close();
    });

    const live = async (mailboxId: Id<'mbx'>) =>
      (await handle.db.select().from(messages).where(eq(messages.mailboxId, mailboxId))).filter(
        (row) => row.deletedAt === null,
      );

    async function syncJob(mailboxId: Id<'mbx'>) {
      const [job] = await h.queued(SYNC_JOB, mailboxId);
      return job;
    }

    /** Runs due jobs until `done` holds; the elapsed time. */
    async function drainUntil(
      done: () => Promise<boolean>,
      timeoutMs = 5000 * TIMING_SCALE,
    ): Promise<number> {
      const runner = createJobRunner({ db: handle.db, jobs: h.sync.jobs, pollIntervalMs: 10 });
      const started = Date.now();
      while (!(await done())) {
        if (Date.now() - started > timeoutMs) throw new Error('timed out');
        await runner.drain();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return Date.now() - started;
    }

    for (const provider of ['gmail', 'microsoft'] as const) {
      it(`${provider}: a notification brings the next sync forward from the slow poll`, async () => {
        const mailboxId = await h.addMailbox(provider);
        await h.sync.push!.reconcile(handle.db, mailboxId, { log: collectingLog() });
        expect((await h.rows(mailboxId))[0]).toMatchObject({ resource: 'mail', status: 'active' });
        const notify = async () => {
          if (provider === 'gmail') {
            expect(await h.pubsub.push(h.gmail.push.notification())).toBe(204);
          } else expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
        };

        // The first sync runs to idle. Nothing was delivered yet: it keeps the normal poll.
        await ensureMailboxJob(handle.db, SYNC_JOB, {
          id: mailboxId,
          organizationId: h.identity.organizationId,
        });
        await drainUntil(
          async () => (await syncJob(mailboxId))!.runAt.getTime() > Date.now() + 30_000,
        );
        expect((await syncJob(mailboxId))!.runAt.getTime()).toBeLessThan(Date.now() + 2 * MINUTE);

        // The first delivery syncs at once; from then on it polls every 15 minutes.
        if (provider === 'gmail') h.gmail.insertMessage(input(1, recent(1)));
        else await h.graph.addMessage(input(1, recent(1)));
        await notify();
        await drainUntil(async () => (await live(mailboxId)).length === 1);
        await drainUntil(
          async () => (await syncJob(mailboxId))!.runAt.getTime() > Date.now() + 2 * MINUTE,
        );
        expect((await syncJob(mailboxId))!.runAt.getTime()).toBeGreaterThan(
          Date.now() + 14 * MINUTE,
        );

        // New mail: nothing picks it up until the provider says so.
        if (provider === 'gmail') h.gmail.insertMessage(input(2, new Date()));
        else await h.graph.addMessage(input(2, new Date()));
        const runner = createJobRunner({ db: handle.db, jobs: h.sync.jobs });
        expect(await runner.drain()).toBe(0);
        expect(await live(mailboxId)).toHaveLength(1);

        await notify();
        const elapsed = await drainUntil(async () => (await live(mailboxId)).length === 2);
        expect(elapsed).toBeLessThan(5000 * TIMING_SCALE);
      });
    }

    it('a notification during a run makes its successor run at once', async () => {
      const mailboxId = await h.addMailbox('microsoft');
      await h.sync.push!.reconcile(handle.db, mailboxId, { log: collectingLog() });
      const ref = { id: mailboxId, organizationId: h.identity.organizationId };
      const startedAt = Date.now() - 10;
      // Live but silent: the endpoint has not proven reachable, so polling stays normal.
      expect(await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, startedAt)).toBe(
        60_000,
      );
      expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
      expect(await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, startedAt)).toBe(50);
      // The next run started after the notification: delivered and live, so the slow poll.
      expect(
        await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, Date.now() + 1000),
      ).toBe(15 * MINUTE);
    });

    it('a recreated subscription, and a Gmail watch whose last delivery is stale, poll normally', async () => {
      const graphBox = await h.addMailbox('microsoft', { address: 'graph@cophrase.test' });
      const gmailBox = await h.addMailbox('gmail');
      const graphRef = { id: graphBox, organizationId: h.identity.organizationId };
      const gmailRef = { id: gmailBox, organizationId: h.identity.organizationId };
      const log = collectingLog();
      await h.sync.push!.reconcile(handle.db, graphBox, { log });
      await h.sync.push!.reconcile(handle.db, gmailBox, { log });
      expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
      h.gmail.insertMessage(input(1, recent(1)));
      expect(await h.pubsub.push(h.gmail.push.notification())).toBe(204);
      const later = () => h.now() + 1000;
      expect(await h.sync.push!.nextPollDelay(handle.db, graphRef, 'mail', 60_000, later())).toBe(
        15 * MINUTE,
      );
      expect(await h.sync.push!.nextPollDelay(handle.db, gmailRef, 'mail', 60_000, later())).toBe(
        15 * MINUTE,
      );
      // Graph lost it; the new subscription has delivered nothing yet.
      const [sub] = h.graph.subscriptions.live();
      expect(await h.graph.subscriptions.emitLifecycle(sub!.id, 'subscriptionRemoved')).toBe(202);
      await h.sync.push!.reconcile(handle.db, graphBox, { log });
      expect((await h.rows(graphBox))[0]).toMatchObject({ status: 'active', lastNotifiedAt: null });
      expect(await h.sync.push!.nextPollDelay(handle.db, graphRef, 'mail', 60_000, later())).toBe(
        60_000,
      );
      // The Gmail row is renewed daily and keeps its last delivery, until that is a week old.
      h.advance(6 * DAY + MINUTE);
      await h.sync.push!.reconcile(handle.db, gmailBox, { log });
      const [watch] = await h.rows(gmailBox);
      expect(watch!.lastSequence).toBe(String(h.gmail.historyId));
      expect(await h.sync.push!.nextPollDelay(handle.db, gmailRef, 'mail', 60_000, later())).toBe(
        15 * MINUTE,
      );
      h.advance(DAY);
      await h.sync.push!.reconcile(handle.db, gmailBox, { log });
      expect(await h.sync.push!.nextPollDelay(handle.db, gmailRef, 'mail', 60_000, later())).toBe(
        60_000,
      );
    });

    it('renews before expiry, recreates what the provider lost, and keeps polling meanwhile', async () => {
      const gmailBox = await h.addMailbox('gmail', { address: 'user@cophrase.test' });
      const graphBox = await h.addMailbox('microsoft', { address: 'other@cophrase.test' });
      const log = collectingLog();
      const first = await h.sync.push!.reconcile(handle.db, graphBox, { log });
      await h.sync.push!.reconcile(handle.db, gmailBox, { log });
      const [graphRow] = await h.rows(graphBox);
      // The next look is a day before the Graph subscription's 2-day expiry.
      expect(first!.at.getTime()).toBeLessThanOrEqual(graphRow!.expiresAt!.getTime() - DAY);

      // Nothing is due yet: no provider calls.
      const calls = h.gmail.push.calls.length;
      await h.sync.push!.reconcile(handle.db, gmailBox, { log });
      expect(h.gmail.push.calls.length).toBe(calls);

      // A day and a bit later both renew (Graph with a PATCH, Gmail by calling watch again).
      h.advance(DAY + MINUTE);
      await h.sync.push!.reconcile(handle.db, graphBox, { log });
      await h.sync.push!.reconcile(handle.db, gmailBox, { log });
      const [renewed] = await h.rows(graphBox);
      expect(renewed!.externalId).toBe(graphRow!.externalId);
      expect(renewed!.expiresAt!.getTime()).toBeGreaterThan(graphRow!.expiresAt!.getTime());
      expect(h.gmail.push.calls.slice(calls)).toEqual(['watch']);

      // Graph dropped it: the renewal finds it gone and creates a new one.
      h.graph.subscriptions.drop(renewed!.externalId!);
      h.advance(DAY + MINUTE);
      await h.sync.push!.reconcile(handle.db, graphBox, { log });
      const [recreated] = await h.rows(graphBox);
      expect(recreated).toMatchObject({ status: 'active' });
      expect(recreated!.externalId).not.toBe(renewed!.externalId);
      expect(h.graph.subscriptions.live().map((sub) => sub.id)).toEqual([recreated!.externalId]);
      expect(log.warnings).toEqual([]);
    });

    it('a failed subscription is logged, retried with backoff, and polling stays normal', async () => {
      const mailboxId = await h.addMailbox('microsoft');
      const ref = { id: mailboxId, organizationId: h.identity.organizationId };
      h.graph.subscriptions.failCreates(1, 503);
      const log = collectingLog();
      const next = await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect((await h.rows(mailboxId))[0]).toMatchObject({
        status: 'failed',
        errorCode: 'provider',
        failureCount: 1,
      });
      expect(log.warnings.map((w) => w.message)).toEqual([
        'push subscription failed; polling at the normal interval',
      ]);
      expect(next!.at.getTime()).toBeLessThanOrEqual(Date.now() + 2 * MINUTE);
      expect(await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, Date.now())).toBe(
        60_000,
      );
      // The retry succeeds; once it has delivered, polling slows down.
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect((await h.rows(mailboxId))[0]).toMatchObject({ status: 'active', failureCount: 0 });
      expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
      expect(await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, h.now() + 1000)).toBe(
        15 * MINUTE,
      );
    });

    it('a renewal the provider keeps refusing backs off instead of retrying every second', async () => {
      const mailboxId = await h.addMailbox('microsoft');
      const log = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      // Inside the renewal window: the live row is due, and every renewal fails.
      h.advance(DAY + MINUTE);
      h.graph.subscriptions.failRenewals(5, 400);
      let previous = 0;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const next = await h.sync.push!.reconcile(handle.db, mailboxId, { log });
        const delay = next!.at.getTime() - h.now();
        expect(delay).toBeGreaterThan(59_000);
        expect(delay).toBeGreaterThan(previous);
        previous = delay;
      }
    });

    it('a subscription Graph refuses to renew is replaced; refusals log Graph’s code and message', async () => {
      const mailboxId = await h.addMailbox('microsoft');
      const log = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      const [before] = await h.rows(mailboxId);
      h.advance(DAY + MINUTE);
      // A refusal worth retrying is logged with what Graph said, and the renewal waits.
      h.graph.subscriptions.failRenewals(1, 429, {
        code: 'ApplicationThrottled',
        message: 'Application is over its MailboxConcurrency limit.',
      });
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect(log.warnings.at(-1)).toMatchObject({
        message: 'push subscription failed; polling at the normal interval',
        obj: {
          event: 'push_subscription_failed',
          code: 'rate_limited',
          status: 429,
          providerCode: 'ApplicationThrottled',
          providerMessage: 'Application is over its MailboxConcurrency limit.',
        },
      });
      expect(JSON.stringify(log.warnings)).not.toContain(h.graph.accessToken);
      // Graph says the subscription itself can't be renewed: a new one replaces it.
      h.graph.subscriptions.failRenewals(1, 400, {
        code: 'ExtensionError',
        message:
          'Operation: Update; Exception: [Status Code: BadRequest; Reason: Subscription was not found.]',
      });
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      const [after] = await h.rows(mailboxId);
      expect(after).toMatchObject({ status: 'active', failureCount: 0, errorCode: null });
      expect(after!.externalId).not.toBe(before!.externalId);
      expect(h.graph.subscriptions.live().map((sub) => sub.id)).toEqual([after!.externalId]);
      expect(log.warnings.at(-1)).toMatchObject({
        message: 'push subscription not renewable; creating a new one',
        obj: { status: 400, providerCode: 'ExtensionError' },
      });
      expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
    });

    it('a failed renewal keeps the live subscription until it lapses, then polling is normal', async () => {
      const mailboxId = await h.addMailbox('microsoft');
      const ref = { id: mailboxId, organizationId: h.identity.organizationId };
      const log = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
      h.advance(DAY + MINUTE);
      h.graph.subscriptions.failRenewals(1, 503);
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect((await h.rows(mailboxId))[0]).toMatchObject({
        status: 'active',
        errorCode: 'provider',
      });
      expect(await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, h.now())).toBe(
        15 * MINUTE,
      );

      // No further renewal: past its expiry the sweep marks it lapsed and logs it.
      h.advance(DAY);
      expect(await h.sync.push!.nextPollDelay(handle.db, ref, 'mail', 60_000, Date.now())).toBe(
        60_000,
      );
      const sweepLog = collectingLog();
      await h.sync.push!.sweep(handle.db, sweepLog);
      expect((await h.rows(mailboxId))[0]).toMatchObject({
        status: 'lapsed',
        errorCode: 'expired',
      });
      expect(sweepLog.warnings.map((w) => w.message)).toEqual([
        'push subscription lapsed; polling at the normal interval',
      ]);

      // The sync job's successor after an idle run is the normal poll again.
      await ensureMailboxJob(handle.db, SYNC_JOB, ref);
      const runner = createJobRunner({ db: handle.db, jobs: h.sync.jobs });
      await runner.drain();
      const [job] = await h.queued(SYNC_JOB, mailboxId);
      expect(job!.runAt.getTime()).toBeLessThan(h.now() + 2 * MINUTE);
    });

    it('the sweep queues a push job for linked mailboxes that lack one', async () => {
      const gmailBox = await h.addMailbox('gmail');
      await h.sync.push!.sweep(handle.db, collectingLog());
      expect(await h.queued(PUSH_JOB, gmailBox)).toHaveLength(1);
      const runner = createJobRunner({ db: handle.db, jobs: h.sync.jobs });
      await runner.drain();
      expect((await h.rows(gmailBox))[0]).toMatchObject({ kind: 'gmail_watch', status: 'active' });
      // The job keeps itself scheduled (renewal, new calendars).
      expect(await h.queued(PUSH_JOB, gmailBox)).toHaveLength(1);
    });

    it('tries a calendar Google will not watch again only after a week, polling meanwhile', async () => {
      const mailboxId = await h.addMailbox('gmail', { services: ['mail', 'calendar'] });
      h.sync.push!.setCalendarTargets(() =>
        Promise.resolve(['user@cophrase.test', 'holidays@group.v.calendar.google.com']),
      );
      h.calendar.push.unwatchable.add('holidays@group.v.calendar.google.com');
      const first = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log: first });
      expect(first.warnings).toHaveLength(1);
      const refused = (await h.rows(mailboxId)).find(
        (row) => row.target === 'holidays@group.v.calendar.google.com',
      );
      expect(refused).toMatchObject({ status: 'failed', errorCode: PUSH_NOT_SUPPORTED });
      expect(h.calendar.push.live()).toHaveLength(1);
      // The next runs leave it alone: no call to Google, no warning.
      h.advance(60 * 60_000);
      const again = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log: again });
      expect(again.warnings).toEqual([]);
      // A week on, it is tried once more.
      h.advance(7 * 24 * 60 * 60_000);
      const weekly = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log: weekly });
      expect(weekly.warnings).toHaveLength(1);
    });

    it('removing the mailbox removes its subscriptions at the provider', async () => {
      const graphBox = await h.addMailbox('microsoft', { address: 'graph@cophrase.test' });
      const gmailBox = await h.addMailbox('gmail', { services: ['mail', 'calendar'] });
      h.sync.push!.setCalendarTargets(() => Promise.resolve(['user@cophrase.test']));
      for (const id of [graphBox, gmailBox]) {
        await h.sync.push!.reconcile(handle.db, id, { log: collectingLog() });
      }
      expect(h.graph.subscriptions.live()).toHaveLength(1);
      expect(h.gmail.push.watch).not.toBeNull();
      expect(h.calendar.push.live()).toHaveLength(1);
      for (const mailboxId of [graphBox, gmailBox]) {
        const response = await h.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: { id: newId('cmd'), type: 'mail.mailbox.remove', payload: { mailboxId } },
        });
        expect(response.json()).toMatchObject({ status: 'applied' });
      }
      const runner = createJobRunner({ db: handle.db, jobs: h.sync.jobs });
      await runner.drain();
      expect(h.graph.subscriptions.live()).toEqual([]);
      expect(h.gmail.push.watch).toBeNull();
      expect(h.calendar.push.live()).toEqual([]);
      expect(await handle.db.select().from(providerSubscriptions)).toEqual([]);
      expect(
        await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, PUSH_JOB), eq(jobs.status, 'queued'))),
      ).toEqual([]);
    });

    it('removal also stops a subscription whose renewal failed', async () => {
      const mailboxId = await h.addMailbox('microsoft');
      const log = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      const [sub] = h.graph.subscriptions.live();
      expect(await h.graph.subscriptions.emitLifecycle(sub!.id, 'reauthorizationRequired')).toBe(
        202,
      );
      h.graph.subscriptions.failRenewals(1, 503);
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect((await h.rows(mailboxId))[0]).toMatchObject({ status: 'failed', externalId: sub!.id });
      await handle.db.execute(
        sql`update mail.mailboxes set status = 'removing' where id = ${mailboxId}`,
      );
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect(h.graph.subscriptions.live()).toEqual([]);
      expect(await h.rows(mailboxId)).toEqual([]);
    });

    it('turning calendar off removes its channels; mail push stays', async () => {
      const mailboxId = await h.addMailbox('gmail', { services: ['mail', 'calendar'] });
      h.sync.push!.setCalendarTargets(() => Promise.resolve(['user@cophrase.test']));
      await h.sync.push!.reconcile(handle.db, mailboxId, { log: collectingLog() });
      expect((await h.rows(mailboxId)).map((r) => r.resource).sort()).toEqual(['calendar', 'mail']);
      await handle.db.transaction((tx) =>
        setMailboxServices(tx, { id: mailboxId, organizationId: h.identity.organizationId }, [
          'mail',
        ]),
      );
      await h.sync.push!.reconcile(handle.db, mailboxId, { log: collectingLog() });
      expect((await h.rows(mailboxId)).map((r) => r.resource)).toEqual(['mail']);
      expect(h.calendar.push.live()).toEqual([]);
      expect(h.gmail.push.watch).not.toBeNull();
    });
  });
}
