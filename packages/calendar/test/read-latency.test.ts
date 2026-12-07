// SPDX-License-Identifier: AGPL-3.0-only

// Read latency of the instances endpoint at scale (acceptance 9): a week's instances over 10
// calendars and 5,000 recurring masters in < 50 ms p95, a month in < 100 ms, on PGlite. The
// masters are synced through the Google fake (local expansion, cached per master and revision),
// then each window is read repeatedly through the route the client uses. Opt-in like the other
// benchmarks: `PERF=1 pnpm --filter @cophrase/calendar exec vitest run test/read-latency.test.ts`.
import type { CalendarInstancesResponse } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { events } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CALENDARS = 10;
const MASTERS = 5_000;
const READS = 40;
const iso = (ms: number) => new Date(ms).toISOString();

// Default: a dense mix (a quarter of the series daily, ~12,500 instances a week). With
// `CALENDAR_PERF_MIX=sparse`, weekly and monthly series only, half of them already ended.
const SPARSE_RULES = [
  'RRULE:FREQ=WEEKLY',
  'RRULE:FREQ=WEEKLY;UNTIL=20260101T000000Z',
  'RRULE:FREQ=WEEKLY;INTERVAL=2',
  'RRULE:FREQ=MONTHLY;BYMONTHDAY=15;UNTIL=20260601T000000Z',
];
const DENSE_RULES = [
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
  'RRULE:FREQ=DAILY',
  'RRULE:FREQ=WEEKLY',
  'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH',
  'RRULE:FREQ=MONTHLY;BYMONTHDAY=15',
  'RRULE:FREQ=DAILY;COUNT=400',
  'RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T000000Z',
  'RRULE:FREQ=MONTHLY;BYDAY=1MO',
];
const RULES = process.env.CALENDAR_PERF_MIX === 'sparse' ? SPARSE_RULES : DENSE_RULES;
const ZONES = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Australia/Sydney'];

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

const pglite = DRIVERS.find((d) => d.name === 'pglite')!;

describe.skipIf(!process.env.PERF)(
  `instances read latency at ${MASTERS} masters over ${CALENDARS} calendars (PGlite)`,
  () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: MailboxFixture;

    beforeAll(async () => {
      handle = await createCalendarDatabase(pglite);
      h = await createHarness(handle);
      mailbox = await h.addMailbox('gmail');
      const calendarIds = [h.google.address];
      for (let c = 1; c < CALENDARS; c += 1) {
        calendarIds.push(h.google.addCalendar({ name: `Calendar ${c}`, accessRole: 'owner' }));
      }
      for (let i = 0; i < MASTERS; i += 1) {
        // Series that started within the last year, at varied hours and zones.
        const start = FIXED_NOW - (i % 365) * DAY + (i % 10) * HOUR;
        const zone = ZONES[i % ZONES.length]!;
        h.google.addEvent(calendarIds[i % CALENDARS]!, {
          summary: `Series ${i}`,
          start: { dateTime: iso(start), timeZone: zone },
          end: { dateTime: iso(start + HOUR / 2), timeZone: zone },
          recurrence: [RULES[i % RULES.length]!],
        });
      }
      const started = performance.now();
      for (let run = 0; run < 200; run += 1) {
        await h.runSync(mailbox);
        const [stored] = await handle.db
          .select({ n: count() })
          .from(events)
          .where(eq(events.mailboxId, mailbox.id));
        if ((stored?.n ?? 0) >= MASTERS) break;
      }
      console.info(`synced ${MASTERS} masters in ${(performance.now() - started).toFixed(0)} ms`);
    }, 600_000);

    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });

    async function measure(label: string, from: number, to: number): Promise<number> {
      const url = `/v1/calendar/instances?from=${iso(from)}&to=${iso(to)}`;
      const coldStart = performance.now();
      const first = await h.get<CalendarInstancesResponse>(url);
      const cold = performance.now() - coldStart;
      expect(first.status).toBe(200);
      expect(first.body.instances.length).toBeGreaterThan(0);
      const samples: number[] = [];
      for (let i = 0; i < READS; i += 1) {
        const t = performance.now();
        const response = await h.get<CalendarInstancesResponse>(url);
        samples.push(performance.now() - t);
        expect(response.body.instances.length).toBe(first.body.instances.length);
      }
      const result = p95(samples);
      console.info(
        `${label}: ${first.body.instances.length} instances, cold ${cold.toFixed(1)} ms, ` +
          `p95 ${result.toFixed(1)} ms, max ${Math.max(...samples).toFixed(1)} ms over ${READS} reads`,
      );
      return result;
    }

    it('has every master stored', async () => {
      const [stored] = await handle.db
        .select({ n: count() })
        .from(events)
        .where(eq(events.mailboxId, mailbox.id));
      expect(stored!.n).toBeGreaterThanOrEqual(MASTERS);
    });

    it('reads a week in < 50 ms p95', async () => {
      const from = FIXED_NOW + 2 * DAY;
      expect(await measure('week', from, from + 7 * DAY)).toBeLessThan(50);
    });

    it('reads a month in < 100 ms p95', async () => {
      const from = FIXED_NOW + 9 * DAY;
      expect(await measure('month', from, from + 31 * DAY)).toBeLessThan(100);
    });
  },
);
