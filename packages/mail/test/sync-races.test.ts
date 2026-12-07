// SPDX-License-Identifier: AGPL-3.0-only

// Regression tests for races and failure handling in the sync engine: a resync or removal while
// a run is in flight, one body the provider cannot serve, a lost lease, an extreme Retry-After,
// and the scheduler's self-healing.
import { jobs, type DatabaseHandle, type Job } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner, type JobContext } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodePathSegment } from '../src/module.ts';
import { mailboxes, messageBodies } from '../src/schema.ts';
import { MAX_RETRY_AFTER_MS } from '../src/sync/adapters.ts';
import { SCHEDULER_JOB, SYNC_JOB } from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase, syncStateOf } from './helpers.ts';
import { liveMessages, mailboxRow, recent, syncHarness, type SyncHarness } from './sync-helpers.ts';

function input(n: number, date: Date) {
  return {
    from: { name: 'Alice', email: 'alice@example.test' },
    to: [{ email: 'user@cophrase.test' }],
    subject: `Message ${n}`,
    date,
    text: `Plain body ${n}`,
  };
}

type Hook = { match: (path: string) => boolean; run: () => Promise<void> | void };

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`sync engine races and failures (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;
    let hook: Hook | null = null;

    /** Runs `run` once, just before the first provider request whose path matches. */
    const before = (match: (path: string) => boolean, run: Hook['run']) => {
      hook = { match, run };
    };

    const command = (type: string) =>
      harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload: { mailboxId } },
      });

    const progress = async () =>
      (await syncStateOf(handle.db, mailboxId))?.backfillState as {
        phase: string;
        generation?: number;
        bodySkips?: Record<string, string>;
      };

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const path = url.pathname.replace(/^.*\/users\/me\//, '');
        const current = hook;
        if (current && current.match(path)) {
          hook = null;
          await current.run();
        }
        return fake.fetch(input, init);
      };
      harness = await syncHarness(handle, {
        adapters: { fetch, gmail: { sleep: () => Promise.resolve() } },
      });
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
      for (let i = 0; i < 3; i += 1) fake.insertMessage(input(i, recent(i)));
      await harness.runUntilIdle(mailboxId);
    });
    afterEach(async () => {
      hook = null;
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    it('a resync during a run is not undone by the run writing its cursor back', async () => {
      fake.insertMessage(input(10, new Date()));
      before(
        (path) => path === 'history',
        async () => {
          expect((await command('mail.mailbox.resync')).json()).toMatchObject({
            status: 'applied',
          });
        },
      );
      const result = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
      // The superseded run stops writing and asks for an immediate successor.
      expect(result.delayMs).toBe(0);
      expect(await progress()).toMatchObject({ phase: 'init', generation: 1 });
      expect((await syncStateOf(handle.db, mailboxId))?.cursor).toBeNull();

      const profiles = fake.requests.filter((request) => request.path === 'profile').length;
      await harness.runUntilIdle(mailboxId);
      // The successor started over: a fresh cursor, then the full listing.
      expect(fake.requests.filter((request) => request.path === 'profile').length).toBe(
        profiles + 1,
      );
      expect(await progress()).toMatchObject({ phase: 'incremental', generation: 1 });
      expect(await liveMessages(handle, mailboxId)).toHaveLength(4);
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
    });

    it('a removal during a run is never overwritten by the run', async () => {
      before(
        (path) => path === 'history',
        async () => {
          expect((await command('mail.mailbox.remove')).json()).toMatchObject({
            status: 'applied',
          });
        },
      );
      const result = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
      expect(result.delayMs).toBeNull();
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('removing');

      const runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs });
      await runner.drain();
      expect(await mailboxRow(handle, mailboxId)).toBeUndefined();
      const left = await handle.db.select().from(jobs).where(eq(jobs.kind, SYNC_JOB));
      expect(left.filter((job) => job.status === 'queued')).toHaveLength(0);
    });

    it('skips a body the provider keeps failing on without failing the mailbox', async () => {
      const bad = fake.insertMessage(input(20, new Date()));
      const rawOf = (id: string) =>
        fake.requests.filter(
          (request) => request.path === `messages/${id}` && request.query.get('format') === 'raw',
        ).length;
      fake.injectFault({
        status: 500,
        times: 1000,
        match: (request) =>
          request.path === `messages/${bad}` && request.query.get('format') === 'raw',
      });
      await harness.runUntilIdle(mailboxId);
      const state = await syncStateOf(handle.db, mailboxId);
      expect(state).toMatchObject({ errorCode: null, failureCount: 0 });
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
      expect(Object.keys((await progress()).bodySkips ?? {})).toEqual([bad]);
      expect(await handle.db.select().from(messageBodies)).toHaveLength(3);

      // The skip is remembered: later runs do not ask again until it expires.
      const asked = rawOf(bad);
      fake.insertMessage(input(21, new Date()));
      await harness.runUntilIdle(mailboxId);
      expect(rawOf(bad)).toBe(asked);
      expect(await handle.db.select().from(messageBodies)).toHaveLength(4);
    });

    it('stops calling the provider and writing once the run loses its lease', async () => {
      await handle.db.execute(`delete from mail.message_bodies`);
      const lease = new AbortController();
      fake.insertMessage(input(30, new Date()));
      before(
        (path) => path === 'history',
        () => lease.abort(new Error('lease lost')),
      );
      const cursor = (await syncStateOf(handle.db, mailboxId))?.cursor;
      await expect(
        harness.sync.engine.syncMailbox(handle.db, mailboxId, { signal: lease.signal }),
      ).rejects.toThrow('lease lost');
      expect((await syncStateOf(handle.db, mailboxId))?.cursor).toBe(cursor);
      expect(await liveMessages(handle, mailboxId)).toHaveLength(3);
      expect(await handle.db.select().from(messageBodies)).toHaveLength(0);
    });

    it('caps a provider Retry-After', async () => {
      fake.injectFault({ status: 429, times: 20, retryAfterSeconds: 86_400, match: 'history' });
      const result = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
      expect(result.delayMs).toBeGreaterThan(0);
      expect(result.delayMs).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS);
      expect((await syncStateOf(handle.db, mailboxId))?.failureCount).toBe(0);
    });

    it('a credential failure replaced by a re-link does not stop the mailbox', async () => {
      await handle.db
        .update(mailboxes)
        .set({ credentialRef: 'sec_new' })
        .where(eq(mailboxes.id, mailboxId));
      // The failed credential was the old one, and the re-link landed after it was recorded.
      harness.credentials.current.set(mailboxId, {
        kind: 'oauth',
        accessToken: 'rejected-token',
        expiresAt: null,
        generation: 'sec_old',
      });
      await harness.sync.engine.dropAdapter(mailboxId);
      const result = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
      expect((await mailboxRow(handle, mailboxId))?.status).not.toBe('reconnect_required');
      expect((await syncStateOf(handle.db, mailboxId))?.errorCode).toBeNull();
      // Its successor runs soon, not at the next scheduler pass.
      expect(result.delayMs).toBeGreaterThan(0);
      expect(result.delayMs).toBeLessThanOrEqual(5000);
    });

    it('the scheduler only recreates jobs that are missing', async () => {
      const handler = harness.sync.jobs[SCHEDULER_JOB]!;
      const context = { db: handle.db, job: {} as Job } as JobContext;
      const syncJobs = async () =>
        (await handle.db.select().from(jobs).where(eq(jobs.kind, SYNC_JOB))).filter(
          (job) => job.status === 'queued',
        );
      expect(await syncJobs()).toHaveLength(1);
      await handler.handle(context);
      expect(await syncJobs()).toHaveLength(1);
      await handle.db.delete(jobs).where(eq(jobs.kind, SYNC_JOB));
      await handler.handle(context);
      expect(await syncJobs()).toHaveLength(1);
    });
  });
}

describe('blob URL path segments', () => {
  it('encodes characters a strict URL check refuses', () => {
    expect(encodePathSegment("logo(1)'s*!~@x")).toBe('logo%281%29%27s%2A%21%7E%40x');
    expect(decodeURIComponent(encodePathSegment("a(b)'c"))).toBe("a(b)'c");
  });
});
