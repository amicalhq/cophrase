// SPDX-License-Identifier: AGPL-3.0-only

// Adaptive pacing against an account that throttles below the documented limit, the way a live
// Gmail first sync refused writes: the fake's strict quota allows 16% of the documented 15,000
// units per user per minute (40 units/s over a moving 60 s window, so once spent, units come
// free only as old requests leave the window), 429s bursts over 60% of 250 units/s within any
// second, and refuses a request while 6 others are in flight (Gmail's concurrent-request limit;
// HTTP batch parts count one by one). Sync must slow itself (AIMD), hold back when a write is
// throttled, narrow its parallel reads, and recover once the throttling stops, while every
// archive, star and read lands at the provider within 10 s p95 and the backfill completes.
// The server outside the app (`deployment: 'remote'`): file-backed PGlite behind the lane
// scheduler, or Postgres.
//
// Real scale (quota, budget, 150–400 ms per request inside the fake, holding its concurrency
// slot): at this limit the latency-bound reads exceed it, as on the throttling account. 1,500
// messages keep the backfill near three minutes; the writes span its first two.
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { createDatabase, runMigrations, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { RequestGate } from '@cophrase/mail-providers/gmail';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner, moduleMigrations, type JobRunner } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mailModule } from '../src/module.ts';
import { mailboxes, messages } from '../src/schema.ts';
import { DEFAULT_BUCKETS } from '../src/sync/adapters.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { liveMessages, syncHarness, type SyncHarness } from './sync-helpers.ts';

const TOTAL = 1500;
const P95_TARGET_MS = 10_000;
const CONCURRENT_REQUESTS = 6;
const WRITES = 21;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<number> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`not reached within ${timeoutMs} ms`);
    await sleep(20);
  }
  return Date.now() - started;
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

for (const driver of DRIVERS) {
  // About three minutes per driver: only with PERF=1 (run at the phase gate).
  describe.runIf(driver.enabled && process.env.PERF === '1')(
    `adaptive sync pacing (${driver.name})`,
    () => {
      let handle: DatabaseHandle;
      let fake: GmailFake;
      let gate: RequestGate;
      let harness: SyncHarness;
      let runner: JobRunner;
      let dataDir: string | null = null;

      beforeEach(async () => {
        if (driver.name === 'pglite') {
          dataDir = await mkdtemp(join(tmpdir(), 'cophrase-pacing-'));
          handle = await createDatabase({ dataDir });
          await runMigrations(handle.db, moduleMigrations([mailModule]));
        } else {
          handle = await createMailDatabase(driver);
        }
        // 16% of the documented per-minute limit, over a moving minute; bursts over 60% of
        // 250 units/s within a second 429 too; at most 6 requests in flight.
        fake = new GmailFake({
          quota: { unitsPerSecond: 40, windowMs: 60_000, burstUnitsPerSecond: 150 },
          concurrentRequests: CONCURRENT_REQUESTS,
          latency: () => 150 + Math.random() * 250,
        });
        const fetch: typeof globalThis.fetch = (input, init) => fake.fetch(input, init);
        const gmail = DEFAULT_BUCKETS.gmail;
        // The default gate, watched by the test (one mailbox).
        gate = new RequestGate();
        harness = await syncHarness(handle, {
          adapters: {
            fetch,
            gmail: {
              gate,
              sleep: async (ms) => {
                await sleep(Math.min(ms, 500));
              },
            },
          },
          buckets: { gmail },
        });
      });
      afterEach(async () => {
        await runner?.stop();
        await harness.close();
        await handle.close();
        if (dataDir) await rm(dataDir, { recursive: true, force: true });
      });

      it('slows sync under throttling, lands every write within 10 s p95, completes and recovers', async () => {
        for (let index = 0; index < TOTAL; index += 1) {
          fake.loadMessage(
            {
              from: { name: 'Sender', email: `s${index % 50}@example.test` },
              to: [{ email: 'user@cophrase.test' }],
              subject: `Message ${index}`,
              date: new Date(Date.now() - index * 2.5 * 3_600_000),
              text: `Body ${index} `.repeat(200),
            },
            { labelIds: index % 2 === 0 ? ['INBOX', 'UNREAD'] : ['UNREAD'] },
          );
        }
        fake.finishLoad();
        const mailboxId: Id<'mbx'> = await harness.addMailbox('gmail');
        harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
        const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
        await handle.db
          .update(mailboxes)
          .set({ capabilities: { ...row!.capabilities, write: true } })
          .where(eq(mailboxes.id, mailboxId));
        const bucket = harness.sync.engine.bucket(row!);
        const cap = bucket.refillPerSecond * bucket.backgroundShare;
        runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs });
        await runner.start();

        const targets: { threadId: Id<'thr'>; providerMessageId: string }[] = [];
        await until(async () => {
          const rows = await handle.db
            .select({ threadId: messages.threadId, providerMessageId: messages.providerMessageId })
            .from(messages)
            .where(eq(messages.mailboxId, mailboxId))
            .limit(WRITES + 10);
          targets.splice(0, targets.length, ...(rows as typeof targets));
          return rows.length >= WRITES;
        }, 60_000);

        let lowest = bucket.syncRate;
        let lowestReadLimit = gate.readLimit;
        /** Seen the sync lane held beyond the 1 s pause both lanes take after a throttled write. */
        let sawHold = false;
        const watch = () => {
          lowest = Math.min(lowest, bucket.syncRate);
          lowestReadLimit = Math.min(lowestReadLimit, gate.readLimit);
          if (bucket.pausedUntil('background') > Date.now() + 2000) sawHold = true;
        };
        const samples: { kind: string; ms: number }[] = [];
        const kinds = ['archive', 'star', 'read'] as const;
        for (let index = 0; index < WRITES; index += 1) {
          // One write is refused for its rate for certain (the quota may not refuse one by
          // itself): sync must be held for it.
          if (index === 4) {
            fake.injectFault({
              status: 429,
              match: (request) => !request.batched && request.path.endsWith('/modify'),
            });
          }
          const target = targets[index]!;
          const kind = kinds[index % 3]!;
          const message = () => fake.getMessage(target.providerMessageId)!;
          const [type, payload, applied] =
            kind === 'archive'
              ? ([
                  MAIL_COMMANDS.archive,
                  { threadIds: [target.threadId], archived: true },
                  () => !message().labelIds.includes('INBOX'),
                ] as const)
              : kind === 'star'
                ? ([
                    MAIL_COMMANDS.setStarred,
                    { threadIds: [target.threadId], starred: true },
                    () => message().labelIds.includes('STARRED'),
                  ] as const)
                : ([
                    MAIL_COMMANDS.setRead,
                    { threadIds: [target.threadId], read: true },
                    () => !message().labelIds.includes('UNREAD'),
                  ] as const);
          const started = Date.now();
          const response = await harness.app.inject({
            method: 'POST',
            url: '/v1/commands',
            payload: { id: newId('cmd'), type, payload },
          });
          expect(response.json()).toMatchObject({ status: 'applied' });
          await until(() => {
            watch();
            return applied();
          }, 150_000);
          samples.push({ kind, ms: Date.now() - started });
          await sleep(1000);
        }
        const backfilling = (await liveMessages(handle, mailboxId)).length < TOTAL;
        const throttledDuringWrites = {
          all: fake.throttled,
          concurrent: fake.throttledConcurrent,
        };
        const backfillMs = await until(async () => {
          watch();
          return (await liveMessages(handle, mailboxId)).length === TOTAL;
        }, 420_000);
        const throttledDuring = fake.throttled;
        const concurrentDuring = fake.throttledConcurrent;
        const afterBackfill = bucket.syncRate;
        // Once throttling stops (body prefetch done, then idle polling), the rate grows back:
        // under the last episode's ceiling at once, past it by a quarter per 30 s. Within two
        // minutes it has at least doubled (or reached the cap).
        const target = Math.min(cap * 0.99, Math.max(afterBackfill, lowest) * 2);
        const recoveredMs = await until(() => bucket.syncRate >= target, 120_000);
        const summary = {
          recoveredMs,
          driver: driver.name,
          p95: p95(samples.map((s) => s.ms)),
          max: Math.max(...samples.map((s) => s.ms)),
          samples: samples.map((s) => `${s.kind}:${s.ms}`).join(' '),
          measuredWhileBackfilling: backfilling,
          backfillMsAfterWrites: backfillMs,
          throttledDuringWrites,
          throttled: throttledDuring,
          throttledConcurrent: concurrentDuring,
          syncRate: { cap, lowest, afterBackfill, recovered: bucket.syncRate },
          gate: { refusals: gate.refusals, lowestReadLimit, maxReads: gate.maxReads },
          syncHolds: bucket.holds,
          sawHold,
        };
        console.log('adaptive pacing', JSON.stringify(summary));
        // Vitest hides a passing test's output: PACING_REPORT=<file> keeps the numbers.
        if (process.env.PACING_REPORT) {
          await appendFile(process.env.PACING_REPORT, `${JSON.stringify(summary)}\n`);
        }
        expect(backfilling).toBe(true);
        // The account did throttle, and sync backed off below its cap because of it.
        expect(throttledDuring).toBeGreaterThan(0);
        expect(concurrentDuring).toBeGreaterThan(0);
        // Every write landed (each was awaited above) and they were all measured.
        expect(samples).toHaveLength(WRITES);
        expect(lowest).toBeLessThan(cap * 0.5);
        // The gate saw Gmail's concurrency refusals and narrowed the reads in flight.
        expect(gate.refusals).toBeGreaterThan(0);
        expect(lowestReadLimit).toBeLessThan(gate.maxReads);
        // A rate-throttled write held sync (the background lane paused beyond the 1 s pause).
        expect(bucket.holds).toBeGreaterThan(0);
        expect(sawHold).toBe(true);
        expect(summary.p95).toBeLessThanOrEqual(P95_TARGET_MS);
      }, 900_000);
    },
  );
}
