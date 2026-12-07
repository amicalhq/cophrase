// SPDX-License-Identifier: AGPL-3.0-only

// The write-back job against a scripted provider: per-attribute independence and revert with a
// notice, stale compare-and-set, transient retries and giving up, lease loss mid-batch, removal
// and paused queues, provider changes while pending, settle with complete and per-folder
// placements, and messages gone at the provider.
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { enqueueJob, jobs, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mailboxes, writebackOps } from '../src/schema.ts';
import {
  LeaseLost,
  MIN_THROTTLED_DELAY_MS,
  runWriteback,
  throttledDelay,
} from '../src/writeback/job.ts';
import { CredentialFailure } from '../src/sync/adapters.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { DRIVERS, createMailDatabase, message } from './helpers.ts';
import { gate } from './writeback-fake.ts';
import {
  drain,
  expectInvariant,
  harness,
  membershipOf,
  messageRow,
  notificationsOf,
  opsOf,
  type Harness,
} from './writeback-helpers.ts';

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`write-back job (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'labels');
    });
    afterEach(async () => {
      await h.close();
    });

    it('keeps attributes independent: a refused star reverts with a notice, read lands', async () => {
      const a = await h.seed({ unread: true });
      const star = newId('cmd');
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true }, star);
      await h.command(MAIL_COMMANDS.setRead, { messageIds: [a.messageId], read: true });
      h.provider.failItem = (op) =>
        op.kind === 'set_flags' && op.starred !== undefined
          ? new ProviderError('invalid_request', 'refused')
          : null;
      await drain(h);
      const row = await messageRow(h, a.messageId);
      expect(row).toMatchObject({
        unread: false,
        unreadProviderState: 'synced',
        starred: false,
        starredProviderState: 'failed',
      });
      expect(h.provider.messages.get(a.providerMessageId)).toMatchObject({
        unread: false,
        starred: false,
      });
      const notices = await notificationsOf(h);
      expect(notices.map((n) => n.data)).toEqual([
        {
          kind: 'write_failed',
          commandId: star,
          mailboxId: h.mailbox.id,
          count: 1,
          code: 'invalid_request',
        },
      ]);
      await expectInvariant(h);
    });

    it('a stale op applies when its base still holds, and completes when the provider is at its target', async () => {
      const a = await h.seed();
      const b = await h.seed();
      await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId, b.threadId],
        archived: true,
      });
      // The provider is unreachable for a while; meanwhile the user's other client changed mail.
      h.provider.throwNext.push(new ProviderError('network', 'offline'));
      await h.writeback(3000);
      // `a` gained a label (its Inbox, the archived attribute, is unchanged): applied. `b` was
      // archived elsewhere: already at the target, nothing to write.
      h.provider.messages.get(a.providerMessageId)!.folders.add('Label_1');
      h.provider.messages.get(b.providerMessageId)!.folders.delete('INBOX');
      h.clock.now += 11 * 60_000;
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['Label_1']);
      expect(await notificationsOf(h)).toEqual([]);
      expect(await membershipOf(h, b.messageId, 'INBOX')).toBeNull();
      expect(await membershipOf(h, a.messageId, 'Label_1')).toBe('synced');
      // After the failed first call, only `a` is sent again.
      const removes = h.provider.applyCalls
        .slice(1)
        .flat()
        .filter((op) => op.kind === 'remove_labels');
      expect(removes.flatMap((op) => op.targets.map((t) => t.providerMessageId))).not.toContain(
        b.providerMessageId,
      );
      await expectInvariant(h);
    });

    it('pulls rate-throttled writes forward once one lands, and reports them pending', async () => {
      const a = await h.seed();
      const b = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [b.messageId], starred: true });
      const refusal = { status: 403, reason: 'rateLimitExceeded', throttle: 'rate' as const };
      h.provider.failItem = () =>
        new ProviderError('rate_limited', 'Gmail messages/:id/modify: 403', null, refusal);
      expect(await h.writeback(3000)).toMatchObject({ throttledPending: true });
      // `b` waits far longer than `a` (as if refused more often).
      const ops = await opsOf(h);
      const opB = ops.find((op) => op.messageId === b.messageId)!;
      await h.handle.db
        .update(writebackOps)
        .set({ dueAt: new Date(h.clock.now + 60_000) })
        .where(eq(writebackOps.id, opB.id));
      // Gmail lets requests in again: `a` lands and brings `b` along in the same run.
      h.provider.failItem = null;
      const result = await h.writeback(1000);
      expect(result.throttledPending).toBeUndefined();
      expect(await opsOf(h)).toEqual([]);
      const starred = h.provider.applyCalls
        .slice(-2)
        .flat()
        .flatMap((op) => op.targets.map((t) => t.providerMessageId));
      expect(starred).toEqual([a.providerMessageId, b.providerMessageId]);
      await expectInvariant(h);
    });

    it('retries a throttled write on a short schedule and logs the provider refusal', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      const refusal = {
        status: 429,
        reason: 'rateLimitExceeded',
        apiStatus: 'RESOURCE_EXHAUSTED',
        throttle: 'rate' as const,
      };
      h.provider.failItem = () =>
        new ProviderError('rate_limited', 'Gmail messages/:id/modify: 429', null, refusal);
      // Without Retry-After: 1 s growing ×1.5 to 2.5 s (jitter 1.0 with random 0.5).
      const delays: number[] = [];
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await h.writeback(delays.at(-1) ?? 3000);
        const [op] = await opsOf(h);
        expect(op).toMatchObject({ state: 'queued', attempts: attempt });
        delays.push(op!.dueAt.getTime() - h.clock.now);
      }
      expect(delays).toEqual([1000, 1500, 2250, 2500, 2500]);
      expect(throttledDelay(1, 'concurrency', 0.5)).toBe(500);
      expect(throttledDelay(9, 'concurrency', 0.5)).toBe(4000);
      expect(throttledDelay(1, 'rate', 0)).toBe(750);
      expect(throttledDelay(1, 'rate', 1)).toBe(1250);
      // A Retry-After is honoured as given.
      h.provider.failItem = () =>
        new ProviderError('rate_limited', 'slow down', 4_000, { ...refusal, retryAfterMs: 4_000 });
      await h.writeback(8000);
      let [op] = await opsOf(h);
      expect(op!.dueAt.getTime() - h.clock.now).toBe(4000);
      // `Retry-After: 0` (or a past date) is floored, not a retry on every poll.
      h.provider.failItem = () =>
        new ProviderError('rate_limited', 'slow down', 0, { ...refusal, retryAfterMs: 0 });
      await h.writeback(4000);
      [op] = await opsOf(h);
      expect(op!.dueAt.getTime() - h.clock.now).toBe(MIN_THROTTLED_DELAY_MS);
      // Five minutes after the command, the usual backoff (2 s doubled per attempt, ≤ 5 min).
      h.provider.failItem = () =>
        new ProviderError('rate_limited', 'Gmail messages/:id/modify: 429', null, refusal);
      await h.writeback(5 * 60_000);
      [op] = await opsOf(h);
      expect(op!.dueAt.getTime() - h.clock.now).toBe(
        Math.min(300_000, 2000 * 2 ** (op!.attempts - 1)),
      );

      // Logs: the refusal per op (debug) and counted per kind in the run summary (info), with
      // identifiers and numbers only.
      const debug = h.logs.find((l) => l.message === 'write-back op');
      expect(debug?.obj).toMatchObject({
        outcome: 'retry',
        code: 'rate_limited',
        httpStatus: 429,
        reason: 'rateLimitExceeded',
        apiStatus: 'RESOURCE_EXHAUSTED',
        throttle: 'rate',
      });
      const summaries = h.logs.filter((l) => l.message === 'write-back run');
      expect(summaries[0]?.obj).toMatchObject({
        retried: 1,
        refusals: { '429 rateLimitExceeded RESOURCE_EXHAUSTED rate': 1 },
      });
      expect(summaries.find((l) => 'maxRetryAfterMs' in l.obj)?.obj).toMatchObject({
        maxRetryAfterMs: 4000,
      });
      // As a whole JSON string value: short fake ids like "m4" also occur inside generated TypeIDs.
      expect(JSON.stringify(h.logs)).not.toContain(JSON.stringify(a.providerMessageId));
      h.provider.failItem = null;
    });

    it('retries transient errors with backoff and Retry-After, then gives up after a day', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      h.provider.failItem = () => new ProviderError('rate_limited', 'slow down', 30_000);
      await h.writeback(3000);
      let [op] = await opsOf(h);
      expect(op).toMatchObject({ state: 'queued', attempts: 1, lastErrorCode: 'rate_limited' });
      expect(op!.dueAt.getTime() - h.clock.now).toBe(30_000);
      h.provider.failItem = () => new ProviderError('network', 'down');
      await h.writeback(30_000);
      [op] = await opsOf(h);
      // 2 s doubled for the second attempt, jitter 1.0 (random 0.5).
      expect(op!.dueAt.getTime() - h.clock.now).toBe(4000);
      expect((await messageRow(h, a.messageId)).starredProviderState).toBe('pending');
      await h.writeback(25 * 3_600_000);
      expect((await opsOf(h)).filter((o) => o.kind !== 'settle')).toEqual([]);
      expect(await messageRow(h, a.messageId)).toMatchObject({
        starred: false,
        starredProviderState: 'failed',
      });
      expect((await notificationsOf(h)).map((n) => (n.data as { code: string }).code)).toEqual([
        'network',
      ]);
      await expectInvariant(h);
    });

    it('a run that lost its lease mid-batch writes nothing; the next run completes once', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      const jobId = await enqueueJob(handle.db, {
        kind: 'mail.writeback',
        payload: { mailboxId: h.mailbox.id },
      });
      await handle.db
        .update(jobs)
        .set({
          status: 'running',
          leaseToken: 'first',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .where(eq(jobs.id, jobId));
      const hold = gate();
      const entered = gate();
      h.provider.beforeApply = async () => {
        entered.open();
        await hold.promise;
      };
      h.clock.now += 3000;
      const deps = {
        adapterFor: (db: typeof handle.db, row: typeof mailboxes.$inferSelect) =>
          h.sync.engine.adapterFor(db, row),
        notifier: platformNotifier,
        now: () => h.clock.now,
        random: () => 0.5,
      };
      const first = runWriteback(handle.db, h.mailbox.id, deps, {
        lease: { jobId, token: 'first' },
      });
      await entered.promise;
      // The lease expires and another worker claims the job while the call is in flight.
      await handle.db.update(jobs).set({ leaseToken: 'second' }).where(eq(jobs.id, jobId));
      hold.open();
      await expect(first).rejects.toBeInstanceOf(LeaseLost);
      // Nothing written: the op is still in flight under the dead lease; still pending.
      const [stuck] = await opsOf(h);
      expect(stuck).toMatchObject({ state: 'in_flight', leaseToken: 'first' });
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('pending_remove');
      await expectInvariant(h);
      h.provider.beforeApply = null;
      await runWriteback(handle.db, h.mailbox.id, deps, { lease: { jobId, token: 'second' } });
      await runWriteback(handle.db, h.mailbox.id, deps, { lease: { jobId, token: 'second' } });
      // Re-sent (set-state ops are idempotent) and completed once.
      expect(h.provider.applyCalls).toHaveLength(2);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBeNull();
      expect(await opsOf(h)).toEqual([]);
      await expectInvariant(h);
    });

    it('removing the mailbox purges its queue; a running batch then completes nothing', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      const hold = gate();
      const entered = gate();
      h.provider.beforeApply = async () => {
        entered.open();
        await hold.promise;
      };
      const running = h.writeback(3000);
      await entered.promise;
      const removed = await h.command(MAIL_COMMANDS.remove, { mailboxId: h.mailbox.id });
      expect(removed.status).toBe('applied');
      hold.open();
      await running;
      expect(await opsOf(h)).toEqual([]);
      expect((await h.writeback(0)).nextAt).toBeNull();
    });

    it('a credential a re-link replaced retries instead of pausing the queue', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      await handle.db
        .update(mailboxes)
        .set({ credentialRef: 'sec_new' })
        .where(eq(mailboxes.id, h.mailbox.id));
      h.provider.throwNext.push(new CredentialFailure('auth_revoked', 'sec_old'));
      const result = await h.writeback(3000);
      expect(result.paused).toBe(false);
      const [mailbox] = await handle.db
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.id, h.mailbox.id));
      expect(mailbox!.status).not.toBe('reconnect_required');
      await drain(h);
      expect(h.provider.messages.get(a.providerMessageId)!.starred).toBe(true);
    });

    it('auth_revoked pauses the queue; after a re-link it resumes', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      h.provider.throwNext.push(new ProviderError('auth_revoked', 'revoked'));
      const paused = await h.writeback(3000);
      expect(paused).toEqual({ nextAt: null, paused: true });
      const [mailbox] = await handle.db
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.id, h.mailbox.id));
      expect(mailbox!.status).toBe('reconnect_required');
      const [op] = await opsOf(h);
      expect(op).toMatchObject({ state: 'queued', attempts: 0, leaseToken: null });
      await expectInvariant(h);
      // A re-link (credentials replaced, mailbox connecting again).
      await handle.db
        .update(mailboxes)
        .set({ status: 'ready' })
        .where(eq(mailboxes.id, h.mailbox.id));
      h.credentials.invalid.clear();
      await h.sync.engine.dropAdapter(h.mailbox.id);
      await drain(h);
      expect(h.provider.messages.get(a.providerMessageId)!.starred).toBe(true);
      expect((await messageRow(h, a.messageId)).starredProviderState).toBe('synced');
    });

    it('provider data on another attribute lands while one is pending, and survives settle', async () => {
      const a = await h.seed({ providerMessageId: 'pm-a', providerThreadId: 'pt-a' });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      // Sync: the provider still shows INBOX (not yet written) and the user starred it elsewhere.
      h.provider.messages.get('pm-a')!.starred = true;
      await h.providerUpsert([
        message({ providerMessageId: 'pm-a', providerThreadId: 'pt-a', starred: true }),
      ]);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('pending_remove');
      expect((await messageRow(h, a.messageId)).starred).toBe(true);
      await drain(h);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBeNull();
      expect((await messageRow(h, a.messageId)).starred).toBe(true);
      // Our own echo arriving later changes nothing.
      await h.providerUpsert([
        message({
          providerMessageId: 'pm-a',
          providerThreadId: 'pt-a',
          starred: true,
          folders: [],
        }),
      ]);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBeNull();
      await expectInvariant(h);
    });

    it('settle recovers provider changes skipped while pending (complete label sets)', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      // Changed at the provider while pending; the history page that said so was consumed.
      h.provider.messages.get(a.providerMessageId)!.folders.add('Label_2');
      await drain(h);
      expect(await membershipOf(h, a.messageId, 'Label_2')).toBe('synced');
    });

    it('a message gone at the provider completes as a no-op and is removed by settle', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      h.provider.messages.delete(a.providerMessageId);
      await drain(h);
      expect(await opsOf(h)).toEqual([]);
      expect((await messageRow(h, a.messageId)).deletedAt).not.toBeNull();
      expect(await notificationsOf(h)).toEqual([]);
    });
  });

  describe.runIf(driver.enabled)(`write-back settle on a folder provider (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'folders');
    });
    afterEach(async () => {
      await h.close();
    });

    it('merges per-folder write state only for the folders it covers', async () => {
      const a = await h.seed({ folders: ['inbox', 'projects'] });
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      // The provider's per-folder answer names only one folder (placementsComplete: false).
      h.provider.messages.get(a.providerMessageId)!.folders = new Set(['inbox']);
      await drain(h);
      // `projects` was not covered by the answer, so its membership stays.
      expect(await membershipOf(h, a.messageId, 'projects')).toBe('synced');
      expect(await membershipOf(h, a.messageId, 'inbox')).toBe('synced');
      expect((await messageRow(h, a.messageId)).starred).toBe(true);
    });

    it('drops a stale move whose message the provider moved elsewhere, and reverts it', async () => {
      const a = await h.seed({ folders: ['inbox'] });
      const archive = newId('cmd');
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true }, archive);
      h.provider.throwNext.push(new ProviderError('network', 'offline'));
      await h.writeback(3000);
      // Filed into another folder by the user's other client: neither base nor target.
      h.provider.messages.get(a.providerMessageId)!.folders = new Set(['projects']);
      h.clock.now += 11 * 60_000;
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['projects']);
      expect((await notificationsOf(h)).map((n) => n.data)).toEqual([
        expect.objectContaining({ kind: 'write_failed', commandId: archive, code: 'stale' }),
      ]);
      expect(await membershipOf(h, a.messageId, 'archive')).toBeNull();
      expect(await membershipOf(h, a.messageId, 'projects')).toBe('synced');
      await expectInvariant(h);
    });

    it('a move that failed permanently goes back to its source folder', async () => {
      const a = await h.seed({ folders: ['inbox'] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      h.provider.failItem = () => new ProviderError('missing_target', 'no such folder');
      await drain(h);
      expect(await membershipOf(h, a.messageId, 'inbox')).toBe('synced');
      expect(await membershipOf(h, a.messageId, 'archive')).toBeNull();
      expect((await notificationsOf(h)).map((n) => (n.data as { code: string }).code)).toEqual([
        'missing_target',
      ]);
      await expectInvariant(h);
    });
  });
}
