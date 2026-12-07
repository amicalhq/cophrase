// SPDX-License-Identifier: AGPL-3.0-only

import { DEMO_COMMANDS, type ChangesResponse } from '@cophrase/contracts';
import {
  changes,
  commands as commandsTable,
  enqueueJob,
  jobs as jobsTable,
  type DatabaseHandle,
  ensureLocalIdentity,
} from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serverJobs } from '../src/boot.ts';
import { createJobRunner, ensureScheduledJobs, type JobDefinition } from '../src/jobs.ts';
import { COUNT_NOTES_JOB } from '../src/modules/notes-demo/index.ts';
import { DAY_MS, PRUNE_CHANGES_JOB, pruneChangesJob } from '../src/retention.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createTestApp,
  createTestDatabase,
  getJson,
  sendCommand,
  testConfig,
} from './helpers.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const jobStatus = async (handle: DatabaseHandle, id: string) =>
  (
    await handle.db
      .select()
      .from(jobsTable)
      .where(eq(jobsTable.id, id as `job_${string}`))
  )[0];

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`job runner on ${driver.name}`, () => {
    let handle: DatabaseHandle;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('runs two jobs in flight at once, renews leases and completes them', async () => {
      const started: string[] = [];
      const release = deferred();
      const bothStarted = deferred();
      const definitions: Record<string, JobDefinition> = {
        'test.slow': {
          async handle({ job }) {
            started.push(job.id);
            if (started.length === 2) bothStarted.resolve();
            await release.promise;
          },
        },
      };
      const a = await enqueueJob(handle.db, { kind: 'test.slow' });
      const b = await enqueueJob(handle.db, { kind: 'test.slow' });
      const runner = createJobRunner({
        db: handle.db,
        jobs: definitions,
        concurrency: 2,
        pollIntervalMs: 10,
        // Renewed every second. A shorter lease can expire while a loaded machine stalls the
        // renewal, and the runner then claims the same job again into its second slot.
        leaseMs: 3000,
      });
      await runner.start();
      try {
        await bothStarted.promise;
        expect(runner.running).toBe(2);
        expect(new Set(started)).toEqual(new Set([a, b]));
        const before = (await jobStatus(handle, a))!.leaseExpiresAt!.getTime();
        await vi.waitFor(
          async () => {
            const after = (await jobStatus(handle, a))!.leaseExpiresAt!.getTime();
            expect(after).toBeGreaterThan(before);
          },
          { timeout: 10_000, interval: 25 },
        );
        expect((await jobStatus(handle, a))!.status).toBe('running');
        release.resolve();
        await vi.waitFor(
          async () => {
            expect((await jobStatus(handle, a))!.status).toBe('succeeded');
            expect((await jobStatus(handle, b))!.status).toBe('succeeded');
          },
          // Only latency: on a loaded machine the two completions can take seconds.
          { timeout: 10_000, interval: 25 },
        );
      } finally {
        release.resolve();
        await runner.stop();
      }
    });

    it('runs an interactive job in a reserved slot while long jobs fill the others', async () => {
      const release = deferred();
      const ran = deferred();
      const definitions: Record<string, JobDefinition> = {
        'test.long': { handle: () => release.promise },
        'test.write': { interactive: true, handle: () => Promise.resolve(ran.resolve()) },
      };
      await enqueueJob(handle.db, { kind: 'test.long' });
      await enqueueJob(handle.db, { kind: 'test.long' });
      const runner = createJobRunner({
        db: handle.db,
        jobs: definitions,
        concurrency: 2,
        interactiveSlots: 1,
        pollIntervalMs: 10,
      });
      await runner.start();
      try {
        await vi.waitFor(() => expect(runner.running).toBe(2), { timeout: 3000, interval: 10 });
        // Both normal slots are busy; the interactive job still runs.
        await enqueueJob(handle.db, { kind: 'test.write' });
        await ran.promise;
        // A third long job does not take the reserved slot.
        const third = await enqueueJob(handle.db, { kind: 'test.long' });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((await jobStatus(handle, third))!.status).toBe('queued');
      } finally {
        release.resolve();
        await runner.stop();
      }
    });

    it('records failures for retry and stops gracefully', async () => {
      const id = await enqueueJob(handle.db, { kind: 'test.fails', maxAttempts: 1 });
      const runner = createJobRunner({
        db: handle.db,
        jobs: { 'test.fails': { handle: () => Promise.reject(new Error('boom')) } },
        pollIntervalMs: 10,
      });
      expect(await runner.drain()).toBe(1);
      const job = await jobStatus(handle, id);
      expect(job).toMatchObject({ status: 'failed', lastError: 'boom' });
      await runner.start();
      await runner.stop();
    });

    it('releases a running job on stop without consuming an attempt', async () => {
      const started = deferred();
      const id = await enqueueJob(handle.db, { kind: 'test.stoppable', maxAttempts: 1 });
      const runner = createJobRunner({
        db: handle.db,
        jobs: {
          'test.stoppable': {
            handle: ({ signal }) =>
              new Promise<void>((_resolve, reject) => {
                started.resolve();
                signal.addEventListener('abort', () => reject(signal.reason as Error));
              }),
          },
        },
        pollIntervalMs: 10,
      });
      await runner.start();
      await started.promise;
      await runner.stop(50);
      expect(await jobStatus(handle, id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        leaseToken: null,
      });
      // With its one attempt intact, the next runner can still run it.
      const next = createJobRunner({
        db: handle.db,
        jobs: { 'test.stoppable': { handle: () => Promise.resolve() } },
      });
      expect(await next.drain()).toBe(1);
      expect((await jobStatus(handle, id))!.status).toBe('succeeded');
    });

    it('schedules recurring kinds: core retention and the notes count job daily', async () => {
      const definitions = serverJobs(DEMO_MODULES, testConfig());
      expect(Object.keys(definitions).sort()).toEqual([COUNT_NOTES_JOB, PRUNE_CHANGES_JOB].sort());
      expect(definitions[PRUNE_CHANGES_JOB]?.schedule).toEqual({ everyMs: DAY_MS });
      expect(definitions[COUNT_NOTES_JOB]?.schedule).toEqual({ everyMs: DAY_MS });
      const runner = createJobRunner({ db: handle.db, jobs: definitions, pollIntervalMs: 10 });
      expect(await runner.drain()).toBe(0);
      await ensureScheduledJobs(handle.db, definitions);
      await ensureScheduledJobs(handle.db, definitions);
      // Ensured twice: one job per kind, due now; running it schedules the next one a day out.
      expect(await runner.drain()).toBe(2);
      const queued = await handle.db
        .select()
        .from(jobsTable)
        .where(sql`${jobsTable.kind} in (${PRUNE_CHANGES_JOB}, ${COUNT_NOTES_JOB})`);
      const pending = queued.filter((job) => job.status === 'queued');
      expect(pending).toHaveLength(2);
      for (const job of pending) {
        expect(job.runAt.getTime()).toBeGreaterThan(Date.now() + DAY_MS - 60_000);
      }
      expect(queued.filter((job) => job.status === 'succeeded')).toHaveLength(2);
    });

    it("adds the identity provider's jobs and refuses a kind registered twice", () => {
      const providerJob = { handle: () => Promise.resolve() };
      const definitions = serverJobs(DEMO_MODULES, testConfig(), { 'provider.prune': providerJob });
      expect(definitions['provider.prune']).toBe(providerJob);
      expect(() =>
        serverJobs(DEMO_MODULES, testConfig(), { [PRUNE_CHANGES_JOB]: providerJob }),
      ).toThrow(`Job kind "${PRUNE_CHANGES_JOB}" is registered twice`);
    });

    it('the retention job prunes changes older than the retention window', async () => {
      const identity = await ensureLocalIdentity(handle.db);
      const { app } = await createTestApp(handle, { identity });
      try {
        const old = await sendCommand(app, DEMO_COMMANDS.create, { id: newId('dmn'), text: 'old' });
        await sendCommand(app, DEMO_COMMANDS.create, { id: newId('dmn'), text: 'new' });
        const oldSeq = old.body.status === 'applied' ? old.body.seq! : '';
        await handle.db
          .update(changes)
          .set({ createdAt: new Date(Date.now() - 31 * DAY_MS) })
          .where(eq(changes.seq, BigInt(oldSeq)));
        const oldCommand = old.body.id;
        await handle.db
          .update(commandsTable)
          .set({ createdAt: new Date(Date.now() - 31 * DAY_MS) })
          .where(eq(commandsTable.id, oldCommand));
        const runner = createJobRunner({
          db: handle.db,
          jobs: { [PRUNE_CHANGES_JOB]: pruneChangesJob(30, Date.now, { batchSize: 1 }) },
        });
        await enqueueJob(handle.db, { kind: PRUNE_CHANGES_JOB });
        expect(await runner.drain()).toBe(1);
        const expired = await getJson(app, '/v1/changes?cursor=0');
        expect(expired).toMatchObject({
          status: 410,
          body: { code: 'cursor_expired', details: { prunedThroughSeq: oldSeq } },
        });
        const rest = await getJson<ChangesResponse>(app, `/v1/changes?cursor=${oldSeq}`);
        expect(rest.body.changes.map((c) => (c.data as { text: string }).text)).toEqual(['new']);
        const remaining = await handle.db.select({ id: commandsTable.id }).from(commandsTable);
        expect(remaining.map((row) => row.id)).not.toContain(oldCommand);
        expect(remaining.length).toBeGreaterThan(0);
      } finally {
        await app.close();
      }
    });
  });
}
