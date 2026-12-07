// SPDX-License-Identifier: AGPL-3.0-only

// Two server processes on one database, as during a blue/green rollout (Postgres only,
// TEST_DATABASE_URL): two job runners on separate pools run each job exactly once, keep one
// scheduled job per kind, and a stopping (old) process hands its running job to the other
// without using an attempt. Kinds only one version knows stay with that version.
import { createDatabase, enqueueJob, jobs as jobsTable, type DatabaseHandle } from '@cophrase/db';
import { createTestPostgres, testPostgresUrl, type TestPostgres } from '@cophrase/db/testing';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createJobRunner, ensureScheduledJobs, type JobDefinition } from '../src/jobs.ts';

const enabled = testPostgresUrl() !== undefined;

describe.skipIf(!enabled)('job runners in two processes on one database', () => {
  let database: TestPostgres;
  let poolA: DatabaseHandle;
  let poolB: DatabaseHandle;

  beforeAll(async () => {
    database = await createTestPostgres();
    poolA = await createDatabase({ databaseUrl: database.databaseUrl, poolMax: 6 });
    poolB = await createDatabase({ databaseUrl: database.databaseUrl, poolMax: 6 });
  });
  afterAll(async () => {
    await poolA?.close();
    await poolB?.close();
    await database?.close();
  });

  it('runs every job exactly once across both runners', async () => {
    const runs = new Map<string, string[]>();
    const definition = (worker: string): JobDefinition => ({
      handle: async ({ job }) => {
        runs.set(job.id, [...(runs.get(job.id) ?? []), worker]);
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
    });
    const ids: Id<'job'>[] = [];
    for (let i = 0; i < 60; i += 1) {
      ids.push(await enqueueJob(database.db, { kind: 'overlap.work' }));
    }
    const a = createJobRunner({
      db: poolA.db,
      jobs: { 'overlap.work': definition('a') },
      pollIntervalMs: 10,
      workerId: 'worker:a',
    });
    const b = createJobRunner({
      db: poolB.db,
      jobs: { 'overlap.work': definition('b') },
      pollIntervalMs: 10,
      workerId: 'worker:b',
    });
    await Promise.all([a.start(), b.start()]);
    try {
      await vi.waitFor(
        async () => {
          const done = await database.db
            .select({ id: jobsTable.id })
            .from(jobsTable)
            .where(and(inArray(jobsTable.id, ids), eq(jobsTable.status, 'succeeded')));
          expect(done).toHaveLength(ids.length);
        },
        { timeout: 20_000, interval: 50 },
      );
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
    expect(runs.size).toBe(ids.length);
    for (const workers of runs.values()) expect(workers).toHaveLength(1);
    const byWorker = [...runs.values()].flat();
    expect(byWorker.filter((worker) => worker === 'a').length).toBeGreaterThan(0);
    expect(byWorker.filter((worker) => worker === 'b').length).toBeGreaterThan(0);
  });

  it('keeps one scheduled job per kind when both processes schedule at once', async () => {
    const scheduled: Record<string, JobDefinition> = {
      'overlap.daily': { handle: () => Promise.resolve(), schedule: { everyMs: 86_400_000 } },
      'overlap.hourly': { handle: () => Promise.resolve(), schedule: { everyMs: 3_600_000 } },
    };
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        ensureScheduledJobs((i % 2 === 0 ? poolA : poolB).db, scheduled),
      ),
    );
    const rows = await database.db
      .select({ kind: jobsTable.kind })
      .from(jobsTable)
      .where(inArray(jobsTable.kind, Object.keys(scheduled)));
    expect(rows.map((row) => row.kind).sort()).toEqual(['overlap.daily', 'overlap.hourly']);
  });

  it('hands a running job from the stopping process to the other without using an attempt', async () => {
    const id = await enqueueJob(database.db, { kind: 'overlap.long', maxAttempts: 1 });
    let startedOnA!: () => void;
    const started = new Promise<void>((resolve) => (startedOnA = resolve));
    const completedBy: string[] = [];
    const a = createJobRunner({
      db: poolA.db,
      jobs: {
        'overlap.long': {
          handle: ({ signal }) =>
            new Promise<void>((_resolve, reject) => {
              startedOnA();
              signal.addEventListener('abort', () => reject(signal.reason as Error));
            }),
        },
      },
      pollIntervalMs: 10,
    });
    await a.start();
    await started;
    // The new revision is up while the old one still runs the job: it must not take it.
    const b = createJobRunner({
      db: poolB.db,
      jobs: {
        'overlap.long': {
          handle: () => {
            completedBy.push('b');
            return Promise.resolve();
          },
        },
      },
      pollIntervalMs: 10,
    });
    await b.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(completedBy).toEqual([]);
      // The old revision stops: its job goes back to the queue and the new one runs it.
      await a.stop(20);
      await vi.waitFor(
        async () => {
          const [row] = await database.db.select().from(jobsTable).where(eq(jobsTable.id, id));
          expect(row).toMatchObject({ status: 'succeeded', attempts: 1 });
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(completedBy).toEqual(['b']);
    } finally {
      await b.stop();
    }
  });

  it('leaves a kind only the new version knows to the new version', async () => {
    const id = await enqueueJob(database.db, { kind: 'overlap.new_kind' });
    const old = createJobRunner({
      db: poolA.db,
      jobs: { 'overlap.other': { handle: () => Promise.resolve() } },
    });
    expect(await old.drain()).toBe(0);
    const ran: string[] = [];
    const current = createJobRunner({
      db: poolB.db,
      jobs: {
        'overlap.new_kind': {
          handle: ({ job }) => {
            ran.push(job.id);
            return Promise.resolve();
          },
        },
      },
    });
    expect(await current.drain()).toBe(1);
    expect(ran).toEqual([id]);
  });
});
