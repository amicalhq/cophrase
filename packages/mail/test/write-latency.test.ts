// SPDX-License-Identifier: AGPL-3.0-only

// Keypress → provider latency during a backfill, on a server outside the app (an in-memory
// PGlite behind the lane scheduler, or Postgres): the Gmail fake answers each request after
// 150–400 ms and enforces a per-user quota, a ~3k-message mailbox backfills (bodies for the
// recent month included), and archive, star and read commands are timed from the request to
// the fake holding the change. The quota and the mailbox budget are scaled 10x (their ratios
// are the defaults') so the backfill takes seconds; provider latency is not scaled.
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { createDatabase, runMigrations, writeBatch, type DatabaseHandle } from '@cophrase/db';
import { moduleMigrations } from '@cophrase/server';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mailModule } from '../src/module.ts';
import { newId, type Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner, type JobRunner } from '@cophrase/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mailboxes, messages, syncStates } from '../src/schema.ts';
import { DEFAULT_BUCKETS } from '../src/sync/adapters.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { syncHarness, type SyncHarness } from './sync-helpers.ts';

const SCALE = 1;
const TOTAL = 3000;
/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
/** Server-side target: keypress to provider-applied, p95. */
const P95_TARGET_MS = 5000 * TIMING_SCALE;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<number> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`not reached within ${timeoutMs} ms`);
    await sleep(20);
  }
  return Date.now() - started;
}

const WORDS = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike'.split(
  ' ',
);

/** Varied words, so full-text vectors are realistic in size. */
function body(seed: number, length: number): string {
  let out = '';
  let n = seed + 1;
  while (out.length < length) {
    n = (n * 1103515245 + 12345) % 2147483648;
    out += `${WORDS[n % WORDS.length]}${n % 997} ${n % 7 === 0 ? '. ' : ''}`;
  }
  return out;
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

for (const driver of DRIVERS) {
  // About two minutes of real waiting by design: the full gate runs it, `pnpm test:quick` does not.
  describe.runIf(driver.enabled && process.env.TEST_QUICK !== '1')(
    `keypress latency during a backfill (${driver.name})`,
    () => {
      let handle: DatabaseHandle;
      let fake: GmailFake;
      let harness: SyncHarness;
      let runner: JobRunner;
      let dataDir: string | null = null;

      beforeEach(async () => {
        if (driver.name === 'pglite') {
          // Outside the app: PGlite in a data directory (file-backed, like DATA_DIR), lanes in
          // front.
          dataDir = await mkdtemp(join(tmpdir(), 'cophrase-latency-'));
          handle = await createDatabase({ dataDir });
          await runMigrations(handle.db, moduleMigrations([mailModule]));
        } else {
          handle = await createMailDatabase(driver);
        }
        fake = new GmailFake({ quota: { unitsPerSecond: 250 * SCALE } });
        // Every request (a batch counts once) takes 150–400 ms, like Gmail from a laptop.
        const fetch: typeof globalThis.fetch = async (input, init) => {
          await sleep(150 + Math.random() * 250);
          return fake.fetch(input, init);
        };
        const gmail = DEFAULT_BUCKETS.gmail;
        harness = await syncHarness(handle, {
          adapters: {
            fetch,
            gmail: {
              sleep: async (ms) => {
                await sleep(Math.min(ms, 200));
              },
            },
          },
          buckets: {
            gmail: {
              capacity: gmail.capacity * SCALE,
              refillPerSecond: gmail.refillPerSecond * SCALE,
              backgroundShare: gmail.backgroundShare!,
            },
          },
        });
      });
      afterEach(async () => {
        await runner?.stop();
        await harness.close();
        if (handle.runtime) console.log('lanes', JSON.stringify(handle.runtime.scheduler.stats()));
        await handle.close();
        if (dataDir) await rm(dataDir, { recursive: true, force: true });
      });

      const cases = [
        { name: 'during a backfill', contention: false },
        // On a big, disk-backed database sync's transactions take far longer than here; this
        // stands in for them: background transactions holding the connection 500 ms each.
        ...(driver.name === 'pglite'
          ? [{ name: 'behind slow sync transactions', contention: true }]
          : []),
      ];
      it.each(cases)(
        `archive, star and read reach the provider within ${P95_TARGET_MS} ms p95 $name`,
        async ({ contention }) => {
          for (let index = 0; index < TOTAL; index += 1) {
            fake.loadMessage(
              {
                from: { name: 'Sender', email: `s${index % 50}@example.test` },
                to: [{ email: 'user@cophrase.test' }],
                subject: `Message ${index}`,
                date: new Date(Date.now() - index * 2.5 * 3_600_000),
                // Newsletter-sized bodies (about 20 KB of text, 40 KB of HTML): body prefetch is the
                // sync's heaviest write (full-text vectors).
                text: body(index, 20_000),
                html: `<div>${body(index, 20_000)
                  .split('. ')
                  .map((line) => `<p style="margin:0 0 8px">${line}.</p>`)
                  .join('')}</div>`,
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
          runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs });
          await runner.start();

          // First paint: the newest Inbox threads to act on.
          const targets: { threadId: Id<'thr'>; providerMessageId: string }[] = [];
          await until(async () => {
            const rows = await handle.db
              .select({
                threadId: messages.threadId,
                providerMessageId: messages.providerMessageId,
              })
              .from(messages)
              .where(eq(messages.mailboxId, mailboxId))
              .limit(40);
            targets.splice(0, targets.length, ...(rows as typeof targets));
            return rows.length >= 30;
          }, 60_000);

          let loading = contention;
          const load = (async () => {
            while (loading) {
              await writeBatch(handle.db, (tx) => tx.execute(sql`select pg_sleep(0.5)`), {
                label: 'test.slow-sync',
              });
            }
          })();
          const samples: { kind: string; ms: number }[] = [];
          const kinds = ['archive', 'star', 'read'] as const;
          for (let index = 0; index < 15; index += 1) {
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
            await until(applied, 60_000);
            samples.push({ kind, ms: Date.now() - started });
            await sleep(300);
          }
          loading = false;
          await load;
          // Still backfilling while measured (otherwise the test proves nothing).
          const [state] = await handle.db
            .select({ status: syncStates.status })
            .from(syncStates)
            .where(
              and(eq(syncStates.mailboxId, mailboxId), inArray(syncStates.status, ['backfilling'])),
            );
          const summary = {
            driver: driver.name,
            contention,
            p95: p95(samples.map((s) => s.ms)),
            max: Math.max(...samples.map((s) => s.ms)),
            samples: samples.map((s) => `${s.kind}:${s.ms}`).join(' '),
            stillBackfilling: state !== undefined,
          };
          console.log('keypress latency', JSON.stringify(summary));
          // Commands and write-back ran in the interactive lane, ahead of sync's transactions.
          if (handle.runtime) {
            expect(handle.runtime.scheduler.stats().interactive.operations).toBeGreaterThan(0);
          }
          expect(state).toBeDefined();
          expect(summary.p95).toBeLessThanOrEqual(P95_TARGET_MS);
        },
        180_000,
      );
    },
  );
}
