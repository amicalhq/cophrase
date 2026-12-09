// SPDX-License-Identifier: AGPL-3.0-only

// Event change → provider latency during a mail backfill (acceptance 9): a Gmail mailbox with
// calendar on backfills 2,500 messages through the real job runner (mail sync, calendar sync
// and write-back sharing its slots and the database; Gmail's per-minute quota pacing off, so the
// backfill runs at its token bucket's rate throughout), while non-meeting event changes (no
// attendees) are made one every half second. Each is timed from the command to the Google
// Calendar fake holding it; the p95 must stay within the write-back due delay + 5 s. Both fakes
// answer each request after 150–400 ms, like Google from a laptop. Times are wall-clock: the
// outbox and the job queue read the database clock, so a fake clock cannot drive them.
import { newId, type Id } from '@cophrase/ids';
import { GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { messages } from '@cophrase/mail/schema';
import { calendarJobDefinitions } from '@cophrase/mail';
import { createJobRunner, type JobRunner } from '@cophrase/server';
import type { DatabaseHandle } from '@cophrase/db';
import { count, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DUE_MS } from '../src/writeback/outbox.ts';
import { events } from '../src/schema.ts';
import {
  DRIVERS,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';
import { apply, C } from './writeback-helpers.ts';

const TOTAL_MESSAGES = 2500;
const CHANGES = 20;
const SPACING_MS = 500;
/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const P95_TARGET_MS = DUE_MS + 5000 * TIMING_SCALE;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const providerDelay = () => sleep(150 + Math.random() * 250);

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`not reached within ${timeoutMs} ms`);
    await sleep(20);
  }
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar write-back latency (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mail: GmailFake;
    let runner: JobRunner | undefined;
    let mailbox: MailboxFixture;

    beforeEach(async () => {
      handle = await createCalendarDatabase(driver);
      mail = new GmailFake({ accessToken: null });
      h = await createHarness(handle, {
        realClock: true,
        mailSync: {
          // No per-minute quota pacing: the backfill runs at its token bucket's full rate, with
          // body prefetch writes, for the whole measurement (the harder case for write-back).
          gmailQuota: false,
          adapters: {
            fetch: async (input, init) => {
              await providerDelay();
              return mail.fetch(input, init);
            },
            gmail: {
              sleep: async (ms) => {
                await sleep(Math.min(ms, 200));
              },
            },
          },
        },
      });
      // Calendar calls (reads and writes) take as long as mail's.
      h.hooks.around = async (_method, _args, call) => {
        await providerDelay();
        return call();
      };
    });
    afterEach(async () => {
      await runner?.stop();
      runner = undefined;
      await h.close();
      await handle.close();
    });

    it(`gets a non-meeting change to the provider within the due delay + 5 s p95 during a mail backfill`, async () => {
      // The calendar first, synced before the backfill starts.
      const primary = h.google.address;
      const providerIds = Array.from({ length: CHANGES }, (_, i) =>
        h.google.addEvent(primary, {
          summary: `Focus ${i}`,
          start: { dateTime: new Date(Date.now() + (i + 1) * 3_600_000).toISOString() },
          end: { dateTime: new Date(Date.now() + (i + 1.5) * 3_600_000).toISOString() },
        }),
      );
      for (let index = 0; index < TOTAL_MESSAGES; index += 1) {
        mail.loadMessage(
          {
            from: { name: 'Sender', email: `s${index % 50}@example.test` },
            to: [{ email: h.google.address }],
            subject: `Message ${index}`,
            date: new Date(Date.now() - index * 3_600_000),
            text: `Message ${index} `.repeat(400),
          },
          { labelIds: index % 2 === 0 ? ['INBOX', 'UNREAD'] : ['UNREAD'] },
        );
      }
      mail.finishLoad();
      mailbox = await h.addMailbox('gmail');
      await h.syncUntilIdle(mailbox);
      const rows = await handle.db
        .select({ id: events.id, providerEventId: events.providerEventId })
        .from(events)
        .where(eq(events.mailboxId, mailbox.id));
      const eventIds = providerIds.map(
        (providerId) => rows.find((row) => row.providerEventId === providerId)!.id,
      );
      expect(eventIds).toHaveLength(CHANGES);

      runner = createJobRunner({
        db: handle.db,
        jobs: { ...h.sync.jobs, ...calendarJobDefinitions() },
      });
      await runner.start();
      const stored = async () => {
        const [row] = await handle.db
          .select({ n: count() })
          .from(messages)
          .where(eq(messages.mailboxId, mailbox.id));
        return row?.n ?? 0;
      };
      // The backfill is under way.
      await until(async () => (await stored()) >= 100, 60_000);

      const storedAtStart = await stored();
      const samples: Promise<number>[] = [];
      for (let i = 0; i < CHANGES; i += 1) {
        const eventId: Id<'cev'> = eventIds[i]!;
        const providerId = providerIds[i]!;
        const summary = `Deep work ${i} ${newId('cmd').slice(-6)}`;
        const started = Date.now();
        await apply(h, C.updateEvent, { eventId, scope: 'all', patch: { summary } });
        samples.push(
          until(() => h.google.event(primary, providerId)?.summary === summary, 60_000).then(
            () => Date.now() - started,
          ),
        );
        await sleep(SPACING_MS);
      }
      const latencies = await Promise.all(samples);
      const backfilled = await stored();
      console.info(
        `${driver.name}: ${CHANGES} changes during a backfill (${storedAtStart} → ${backfilled} of ` +
          `${TOTAL_MESSAGES} messages stored meanwhile): p95 ${p95(latencies)} ms, ` +
          `max ${Math.max(...latencies)} ms, target ${P95_TARGET_MS} ms`,
      );
      // The backfill stored messages throughout and was still going when the last change landed.
      expect(backfilled).toBeGreaterThan(storedAtStart);
      expect(backfilled).toBeLessThan(TOTAL_MESSAGES);
      expect(p95(latencies)).toBeLessThanOrEqual(P95_TARGET_MS);
    }, 180_000);
  });
}
