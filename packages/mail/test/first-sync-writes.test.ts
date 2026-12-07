// SPDX-License-Identifier: AGPL-3.0-only

// Writes during a first sync on an account whose per-user per-minute query cost quota
// (`totalQueryCostPerMinutePerUser`) is far below Gmail's documented 15,000 units, the way a live
// first sync went: the backfill spent the minute's budget, then writes were refused
// (`403 rateLimitExceeded`, no Retry-After) until old requests left the window, landing
// 12.4–13.4 s after the keypress.
//
// The fake's strict quota: 1,800 units over a moving 60 s window (30 units/s; the live account's
// effective quota by our estimate), 403 `PERMISSION_DENIED` with an `ErrorInfo` naming the limit,
// units by Gmail's cost table (messages.get 5, list 5, history 2, labels 1, modify 5, batch parts
// one by one); at most 6 requests in flight; 150–400 ms per request.
//
// The user acts in bursts of five (two stars, three archives, as live) as soon as mail shows,
// then every 25 s. Every write must land within 10 s p95 while the backfill keeps going. Server
// mode: file-backed PGlite behind the lane scheduler, or Postgres. Only with PERF=1 (a few
// minutes per driver).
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

const TOTAL = 1000;
const P95_TARGET_MS = 10_000;
const QUOTA_PER_MINUTE = 1800;
const BURSTS = 6;
const BURST_EVERY_MS = 25_000;
const BURST: readonly ('star' | 'archive')[] = ['star', 'archive', 'star', 'archive', 'archive'];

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
  describe.runIf(driver.enabled && process.env.PERF === '1')(
    `writes during a first sync under a per-minute quota (${driver.name})`,
    () => {
      let handle: DatabaseHandle;
      let fake: GmailFake;
      let gate: RequestGate;
      let harness: SyncHarness;
      let runner: JobRunner;
      let dataDir: string | null = null;

      beforeEach(async () => {
        if (driver.name === 'pglite') {
          dataDir = await mkdtemp(join(tmpdir(), 'cophrase-firstsync-'));
          handle = await createDatabase({ dataDir });
          await runMigrations(handle.db, moduleMigrations([mailModule]));
        } else {
          handle = await createMailDatabase(driver);
        }
        fake = new GmailFake({
          quota: {
            unitsPerSecond: QUOTA_PER_MINUTE / 60,
            windowMs: 60_000,
            status: 403,
            limitName: 'totalQueryCostPerMinutePerUser',
          },
          concurrentRequests: 6,
          latency: () => 150 + Math.random() * 250,
        });
        const fetch: typeof globalThis.fetch = (input, init) => fake.fetch(input, init);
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
          buckets: { gmail: DEFAULT_BUCKETS.gmail },
        });
      });
      afterEach(async () => {
        await runner?.stop();
        await harness.close();
        await handle.close();
        if (dataDir) await rm(dataDir, { recursive: true, force: true });
      });

      it('lands writes within 10 s p95 while the backfill goes on', async () => {
        for (let index = 0; index < TOTAL; index += 1) {
          fake.loadMessage(
            {
              from: { name: 'Sender', email: `s${index % 50}@example.test` },
              to: [{ email: 'user@cophrase.test' }],
              subject: `Message ${index}`,
              date: new Date(Date.now() - index * 2.5 * 3_600_000),
              text: `Body ${index} `.repeat(200),
            },
            { labelIds: ['INBOX', 'UNREAD'] },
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
        // The engine's quota window, when it has one (the per-minute estimate it learned).
        const window = () =>
          (
            harness.sync.engine as unknown as {
              existingQuota?: (id: Id<'mbx'>) => { perMinute: number } | undefined;
            }
          ).existingQuota?.(mailboxId);
        runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs });
        const startedAt = Date.now();
        await runner.start();

        const used = new Set<string>();
        const targets = async (count: number) => {
          let picked: { threadId: Id<'thr'>; providerMessageId: string }[] = [];
          await until(async () => {
            const rows = await handle.db
              .select({
                threadId: messages.threadId,
                providerMessageId: messages.providerMessageId,
              })
              .from(messages)
              .where(eq(messages.mailboxId, mailboxId))
              .limit(BURSTS * BURST.length + 50);
            picked = rows
              .filter(
                (r): r is (typeof picked)[number] =>
                  r.threadId !== null && !used.has(r.providerMessageId),
              )
              .slice(0, count);
            return picked.length >= count;
          }, 120_000);
          for (const target of picked) used.add(target.providerMessageId);
          return picked;
        };

        const samples: { burst: number; kind: string; ms: number }[] = [];
        const burstsAt: number[] = [];
        const throttledAtBurst: number[] = [];
        const syncedAtBurst: number[] = [];
        for (let burst = 0; burst < BURSTS; burst += 1) {
          const picked = await targets(BURST.length);
          if (burst > 0) await sleep(BURST_EVERY_MS);
          burstsAt.push(Date.now() - startedAt);
          throttledAtBurst.push(fake.throttled);
          syncedAtBurst.push((await liveMessages(handle, mailboxId)).length);
          await Promise.all(
            BURST.map(async (kind, index) => {
              // Keystrokes a few hundred ms apart, as a user triages.
              await sleep(index * 300);
              const target = picked[index]!;
              const message = () => fake.getMessage(target.providerMessageId)!;
              const [type, payload, applied] =
                kind === 'archive'
                  ? ([
                      MAIL_COMMANDS.archive,
                      { threadIds: [target.threadId], archived: true },
                      () => !message().labelIds.includes('INBOX'),
                    ] as const)
                  : ([
                      MAIL_COMMANDS.setStarred,
                      { threadIds: [target.threadId], starred: true },
                      () => message().labelIds.includes('STARRED'),
                    ] as const);
              const started = Date.now();
              const response = await harness.app.inject({
                method: 'POST',
                url: '/v1/commands',
                payload: { id: newId('cmd'), type, payload },
              });
              expect(response.json()).toMatchObject({ status: 'applied' });
              await until(applied, 150_000);
              samples.push({ burst, kind, ms: Date.now() - started });
            }),
          );
        }
        const syncedAfterWrites = (await liveMessages(handle, mailboxId)).length;
        // The backfill keeps going after the writes (not stalled; it stores a page at a time).
        await sleep(45_000);
        const syncedLater = (await liveMessages(handle, mailboxId)).length;
        const summary = {
          driver: driver.name,
          p95: p95(samples.map((s) => s.ms)),
          max: Math.max(...samples.map((s) => s.ms)),
          samples: samples.map((s) => `${s.burst}:${s.kind}:${s.ms}`).join(' '),
          burstsAt,
          throttledAtBurst,
          throttled: fake.throttled,
          syncedAtBurst,
          synced: { afterWrites: syncedAfterWrites, fortyFiveSecondsLater: syncedLater, of: TOTAL },
          syncRate: bucket.syncRate,
          syncHolds: bucket.holds,
          quotaEstimate: window()?.perMinute ?? null,
          elapsedMs: Date.now() - startedAt,
        };
        console.log('first-sync writes', JSON.stringify(summary));
        // Vitest hides a passing test's output: PACING_REPORT=<file> keeps the numbers.
        if (process.env.PACING_REPORT) {
          await appendFile(process.env.PACING_REPORT, `${JSON.stringify(summary)}\n`);
        }
        expect(samples).toHaveLength(BURSTS * BURST.length);
        expect(syncedAfterWrites).toBeLessThan(TOTAL);
        expect(syncedAfterWrites).toBeGreaterThan(syncedAtBurst[0]!);
        expect(syncedLater).toBeGreaterThan(syncedAfterWrites);
        expect(summary.p95).toBeLessThanOrEqual(P95_TARGET_MS);
      }, 900_000);
    },
  );
}
