// SPDX-License-Identifier: AGPL-3.0-only

// Calendar job kinds defined by mail for the calendar module (no-ops until its
// parts supply their work), mail's scheduler self-heal for them, and mailbox removal cancelling
// queued calendar jobs.
import { jobs, type DatabaseHandle } from '@cophrase/db';
import { defineModule, type JobContext } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CALENDAR_JOBS,
  CALENDAR_JOB_KEYS,
  SCHEDULER_JOB,
  calendarJobDefinitions,
  ensureKeyedJobTx,
  registerCalendarJob,
} from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { syncHarness, type SyncHarness } from './sync-helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar job kinds on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let harness: SyncHarness;
    const cleanups: Array<() => void> = [];

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      harness = await syncHarness(handle);
    });
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });
    afterAll(async () => {
      await harness?.close();
      await handle?.close();
    });

    const ctx = (payload: unknown) =>
      ({
        db: handle.db,
        job: { id: 'job_01h0000000000000000000000a', payload, leaseToken: 't' },
        signal: new AbortController().signal,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        notifyChanges: () => {},
      }) as unknown as JobContext;

    const queued = async (kind: string, field: string, value: string) =>
      handle.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, kind),
            eq(jobs.status, 'queued'),
            sql`${jobs.payload}->>${field} = ${value}`,
          ),
        );

    it('defines every calendar kind for the calendar module; writeback is interactive', () => {
      const definitions = calendarJobDefinitions();
      expect(Object.keys(definitions).sort()).toEqual(Object.values(CALENDAR_JOBS).sort());
      for (const kind of Object.values(CALENDAR_JOBS)) {
        expect(definitions[kind].maxAttempts, kind).toBe(20);
        // Mail does not run them (its kinds start with `mail.`).
        expect(harness.sync.jobs[kind], kind).toBeUndefined();
      }
      expect(definitions[CALENDAR_JOBS.writeback].interactive).toBe(true);
      expect(definitions[CALENDAR_JOBS.sync].interactive).toBeUndefined();
      expect(CALENDAR_JOB_KEYS[CALENDAR_JOBS.reminders]).toBe('organizationId');
      // A module with id `calendar` may carry them.
      expect(() => defineModule({ id: 'calendar', jobs: definitions })).not.toThrow();
    });

    it('completes without work until registered, then delegates', async () => {
      const job = calendarJobDefinitions()[CALENDAR_JOBS.invites];
      await expect(job.handle(ctx({ mailboxId: 'mbx_x' }))).resolves.toBeUndefined();
      const seen: unknown[] = [];
      const unregister = registerCalendarJob(CALENDAR_JOBS.invites, {
        handle: ({ job: claimed }) => {
          seen.push(claimed.payload);
          return Promise.resolve();
        },
      });
      cleanups.push(unregister);
      await job.handle(ctx({ mailboxId: 'mbx_y' }));
      expect(seen).toEqual([{ mailboxId: 'mbx_y' }]);
      unregister();
      await job.handle(ctx({ mailboxId: 'mbx_z' }));
      expect(seen).toHaveLength(1);
    });

    it('recreates lost calendar jobs from the scheduler, keyed per mailbox or organization', async () => {
      const mailboxId = await harness.addMailbox('gmail', { address: 'cal@example.test' });
      const organizationId = harness.identity.organizationId;
      const runAt = new Date(Date.now() + 60_000);
      cleanups.push(
        registerCalendarJob(CALENDAR_JOBS.sync, {
          handle: () => Promise.resolve(),
          orphaned: () =>
            Promise.resolve([{ key: { field: 'mailboxId', value: mailboxId }, organizationId }]),
        }),
        registerCalendarJob(CALENDAR_JOBS.reminders, {
          handle: () => Promise.resolve(),
          orphaned: () =>
            Promise.resolve([
              { key: { field: 'organizationId', value: organizationId }, organizationId, runAt },
            ]),
        }),
      );
      await harness.sync.jobs[SCHEDULER_JOB]!.handle(ctx({}));
      expect(await queued(CALENDAR_JOBS.sync, 'mailboxId', mailboxId)).toHaveLength(1);
      expect(await queued(CALENDAR_JOBS.reminders, 'organizationId', organizationId)).toHaveLength(
        1,
      );
      // Once per key: a second run keeps one job.
      await harness.sync.jobs[SCHEDULER_JOB]!.handle(ctx({}));
      expect(await queued(CALENDAR_JOBS.sync, 'mailboxId', mailboxId)).toHaveLength(1);
    });

    it('cancels queued calendar jobs of a removed mailbox', async () => {
      const mailboxId = await harness.addMailbox('gmail', { address: 'gone@example.test' });
      const organizationId = harness.identity.organizationId;
      await handle.db.transaction(async (tx) => {
        for (const kind of [CALENDAR_JOBS.sync, CALENDAR_JOBS.writeback, CALENDAR_JOBS.invites]) {
          await ensureKeyedJobTx(
            tx,
            kind,
            { field: 'mailboxId', value: mailboxId },
            organizationId,
          );
        }
        await ensureKeyedJobTx(
          tx,
          CALENDAR_JOBS.reminders,
          { field: 'organizationId', value: organizationId },
          organizationId,
        );
      });
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: 'cmd_01h00000000000000000000rm1',
          type: 'mail.mailbox.remove',
          payload: { mailboxId },
        },
      });
      expect(response.json()).toMatchObject({ status: 'applied' });
      for (const kind of [CALENDAR_JOBS.sync, CALENDAR_JOBS.writeback, CALENDAR_JOBS.invites]) {
        expect(await queued(kind, 'mailboxId', mailboxId), kind).toHaveLength(0);
      }
      // Organization-wide work stays.
      expect(await queued(CALENDAR_JOBS.reminders, 'organizationId', organizationId)).toHaveLength(
        1,
      );
    });
  });
}
