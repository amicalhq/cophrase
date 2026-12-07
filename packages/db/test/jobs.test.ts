// SPDX-License-Identifier: AGPL-3.0-only

import { newId, type Id } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../src/database.ts';
import {
  claimJob,
  completeJob,
  defaultBackoffMs,
  enqueueJob,
  failJob,
  releaseJob,
  renewLease,
} from '../src/jobs.ts';
import { jobs } from '../src/schema/platform.ts';
import { DRIVERS } from './drivers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`job queue on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await driver.create();
    });
    afterAll(async () => {
      await handle?.close();
    });

    const kind = () => `test.${newId('job').slice(4, 14)}`;

    // Expires a running job's lease on the database clock instead of sleeping past a short one.
    const expireLease = (id: Id<'job'>) =>
      handle.db
        .update(jobs)
        .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(jobs.id, id));

    it('runs two jobs in flight at once without deadlock', async () => {
      const { db } = handle;
      const k = kind();
      const ids = [
        await enqueueJob(db, { kind: k, payload: { n: 1 } }),
        await enqueueJob(db, { kind: k, payload: { n: 2 } }),
      ];

      const first = await claimJob(db, 'worker-1', [k], 10_000);
      const second = await claimJob(db, 'worker-2', [k], 10_000);
      expect(new Set([first!.id, second!.id])).toEqual(new Set(ids));
      expect(await claimJob(db, 'worker-3', [k], 10_000)).toBeUndefined();

      // Both handlers run concurrently outside any transaction, querying and renewing leases.
      const handler = async (job: NonNullable<typeof first>) => {
        for (let i = 0; i < 3; i += 1) {
          await db.select().from(jobs).where(eq(jobs.id, job.id));
          expect(await renewLease(db, job, 10_000)).toBe(true);
          await sleep(5);
        }
        expect(await completeJob(db, job)).toBe(true);
      };
      await Promise.all([handler(first!), handler(second!)]);

      const rows = await db
        .select()
        .from(jobs)
        .where(sql`${jobs.id} in (${ids[0]}, ${ids[1]})`);
      expect(rows.map((row) => row.status)).toEqual(['succeeded', 'succeeded']);
      expect(rows.every((row) => row.attempts === 1 && row.leaseOwner === null)).toBe(true);
    });

    it('reclaims a job whose lease expired, and the old worker loses it', async () => {
      const { db } = handle;
      const k = kind();
      const id = await enqueueJob(db, { kind: k });
      const claimed = await claimJob(db, 'dead-worker', [k], 10_000);
      expect(claimed).toMatchObject({
        id,
        status: 'running',
        attempts: 1,
        leaseOwner: 'dead-worker',
      });
      expect(await claimJob(db, 'other', [k], 10_000)).toBeUndefined();
      await expireLease(id);
      const reclaimed = await claimJob(db, 'new-worker', [k], 10_000);
      expect(reclaimed).toMatchObject({ id, attempts: 2, leaseOwner: 'new-worker' });
      expect(await renewLease(db, claimed!, 10_000)).toBe(false);
      expect(await completeJob(db, claimed!)).toBe(false);
      expect(await failJob(db, claimed!, new Error('late'))).toBe('lost');
      expect(await completeJob(db, reclaimed!)).toBe(true);
    });

    it('a stale handler cannot finish an attempt the same worker claimed again', async () => {
      const { db } = handle;
      const k = kind();
      const id = await enqueueJob(db, { kind: k });
      const stale = await claimJob(db, 'worker', [k], 10_000);
      await expireLease(id);
      const fresh = await claimJob(db, 'worker', [k], 10_000);
      expect(fresh).toMatchObject({ id, attempts: 2, leaseOwner: 'worker' });
      expect(fresh!.leaseToken).not.toBe(stale!.leaseToken);
      expect(await renewLease(db, stale!, 10_000)).toBe(false);
      expect(await completeJob(db, stale!)).toBe(false);
      expect(await failJob(db, stale!, 'stale')).toBe('lost');
      const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
      expect(row).toMatchObject({
        status: 'running',
        leaseToken: fresh!.leaseToken,
        lastError: null,
      });
      expect(await completeJob(db, fresh!)).toBe(true);
    });

    it('marks an expired job failed once attempts are used up', async () => {
      const { db } = handle;
      const k = kind();
      const id = await enqueueJob(db, { kind: k, maxAttempts: 1 });
      await claimJob(db, 'w', [k], 10_000);
      await expireLease(id);
      expect(await claimJob(db, 'w2', [k], 1000)).toBeUndefined();
      const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
      expect(row).toMatchObject({ status: 'failed', lastError: 'lease expired' });
    });

    it('retries failures with backoff, then fails permanently', async () => {
      const { db } = handle;
      const k = kind();
      const id = await enqueueJob(db, { kind: k, maxAttempts: 2 });
      const first = await claimJob(db, 'w', [k], 1000);
      // The backoff is far longer than any plausible gap between statements, so "not due yet"
      // cannot flip to "due" when the database is slow (parallel suites share one Postgres).
      const backoffMs = 10 * 60_000;
      expect(await failJob(db, first!, new Error('boom'), { backoffMs: () => backoffMs })).toBe(
        'retrying',
      );
      // run_at is the database's now() plus the backoff: check it against the database clock.
      const [timing] = await db
        .select({
          delayMs: sql<number>`(extract(epoch from (${jobs.runAt} - now())) * 1000)::float8`,
        })
        .from(jobs)
        .where(eq(jobs.id, id));
      const delayMs = timing!.delayMs;
      expect(delayMs).toBeGreaterThan(backoffMs - 30_000);
      expect(delayMs).toBeLessThanOrEqual(backoffMs);
      expect(await claimJob(db, 'w', [k], 1000)).toBeUndefined();
      // Make the backoff elapse by moving run_at into the past instead of sleeping.
      await db
        .update(jobs)
        .set({ runAt: sql`now() - interval '1 second'` })
        .where(eq(jobs.id, id));
      const second = await claimJob(db, 'w', [k], 1000);
      expect(second).toMatchObject({ id, attempts: 2, lastError: 'boom' });
      expect(await failJob(db, second!, 'again')).toBe('failed');
      const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
      expect(row).toMatchObject({
        status: 'failed',
        lastError: 'again',
        leaseOwner: null,
        leaseToken: null,
      });
    });

    it('fails permanently on request even with attempts left', async () => {
      const { db } = handle;
      const k = kind();
      await enqueueJob(db, { kind: k, maxAttempts: 5 });
      const job = await claimJob(db, 'w', [k], 1000);
      expect(await failJob(db, job!, 'fatal', { permanent: true })).toBe('failed');
      expect(await claimJob(db, 'w', [k], 1000)).toBeUndefined();
    });

    it('releases a claimed job without consuming an attempt, once', async () => {
      const { db } = handle;
      const k = kind();
      const id = await enqueueJob(db, { kind: k, maxAttempts: 1 });
      const claimed = await claimJob(db, 'worker-1', [k], 10_000);
      expect(claimed?.attempts).toBe(1);
      expect(await releaseJob(db, claimed!)).toBe(true);
      expect(await releaseJob(db, claimed!)).toBe(false);
      const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
      expect(row).toMatchObject({ status: 'queued', attempts: 0, leaseToken: null });
      const again = await claimJob(db, 'worker-2', [k], 10_000);
      expect(again).toMatchObject({ id, attempts: 1 });
      expect(await releaseJob(db, claimed!)).toBe(false);
      expect(await completeJob(db, again!)).toBe(true);
    });

    it('respects run_at and kinds', async () => {
      const { db } = handle;
      const k = kind();
      await enqueueJob(db, { kind: k, runAt: new Date(Date.now() + 60_000) });
      expect(await claimJob(db, 'w', [k], 1000)).toBeUndefined();
      expect(await claimJob(db, 'w', [], 1000)).toBeUndefined();
      const id = await enqueueJob(db, { kind: k, organizationId: newId('org') });
      expect(await claimJob(db, 'w', ['other.kind'], 1000)).toBeUndefined();
      expect((await claimJob(db, 'w', [k], 1000))?.id).toBe(id);
    });

    it('queues a keyed job once while it is pending, and again once it runs', async () => {
      const { db } = handle;
      const k = kind();
      const first = await enqueueJob(db, { kind: k, key: 'org_a', payload: { n: 1 } });
      expect(await enqueueJob(db, { kind: k, key: 'org_a', payload: { n: 2 } })).toBe(first);
      // Another key, another kind with the same key, and unkeyed jobs are separate.
      const other = await enqueueJob(db, { kind: k, key: 'org_b' });
      const otherKind = await enqueueJob(db, { kind: `${k}.x`, key: 'org_a' });
      const unkeyed = [await enqueueJob(db, { kind: k }), await enqueueJob(db, { kind: k })];
      expect(new Set([first, other, otherKind, ...unkeyed]).size).toBe(5);
      const [row] = await db.select().from(jobs).where(eq(jobs.id, first));
      expect(row).toMatchObject({ key: 'org_a', payload: { n: 1 } });

      // Claimed (running): a new trigger queues again, and that one is deduplicated in turn.
      const claimed = await claimJob(db, 'w', [k], 10_000);
      expect(claimed?.id).toBe(first);
      const again = await enqueueJob(db, { kind: k, key: 'org_a' });
      expect(again).not.toBe(first);
      expect(await enqueueJob(db, { kind: k, key: 'org_a' })).toBe(again);
      expect(await completeJob(db, claimed!)).toBe(true);
    });
  });
}

describe('defaultBackoffMs', () => {
  it('doubles and caps at one hour', () => {
    expect([1, 2, 3].map(defaultBackoffMs)).toEqual([1000, 2000, 4000]);
    expect(defaultBackoffMs(30)).toBe(3_600_000);
  });
});
