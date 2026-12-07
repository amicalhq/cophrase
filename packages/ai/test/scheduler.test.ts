// SPDX-License-Identifier: AGPL-3.0-only

// Scheduled automations: next slots from croner in the schedule's zone across DST gaps and
// overlaps (New York, London, Lord Howe), the minimum spacing for cron schedules and the
// per-user limit, and on PGlite and Postgres a daily brief at its local time across DST, the
// missed-run policy (the desktop app: one catch-up run after a long closure, `skip` runs nothing) and
// the "since last run" window (24 h first, then from the previous run's start, 7 days at most).
import { AI_LIMITS, type Schedule } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { presetPayload } from '../src/automations/index.ts';
import {
  decideSlot,
  MISSED_RUN_GRACE_MS,
  nextSlot,
  runScheduler,
  scheduleProblem,
} from '../src/scheduler/index.ts';
import { aiBriefs } from '../src/schema.ts';
import { createAiDatabase, DRIVERS, rows, type Harness } from './helpers.ts';
import { addMailbox, seed } from './labeling-helpers.ts';
import {
  createAutomation,
  hostOf,
  pipelineHarness,
  resetPipeline,
  ruleRow,
  runsOf,
} from './pipeline-helpers.ts';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const daily = (at: string, timeZone: Schedule['timeZone'] = 'system'): Schedule => ({
  pattern: { kind: 'daily', at, days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
  timeZone,
  missedRun: 'run_once',
});
const cron = (expression: string, timeZone: Schedule['timeZone'] = 'UTC'): Schedule => ({
  pattern: { kind: 'cron', expression },
  timeZone,
  missedRun: 'run_once',
});

/** Local wall time `YYYY-MM-DD HH:MM` of an instant in a zone. */
function local(at: Date, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

// DST corpus (2025, the dates of the calendar's time tests). A local time inside a gap runs at
// the first valid time after it; a repeated local time runs once, at its first occurrence.
const CORPUS: [zone: string, at: string, after: string, expected: string[]][] = [
  // New York: spring forward Mar 9 (02:00 → 03:00), fall back Nov 2 (02:00 → 01:00).
  [
    'America/New_York',
    '02:30',
    '2025-03-08T12:00:00Z',
    ['2025-03-09T07:00:00.000Z', '2025-03-10T06:30:00.000Z'],
  ],
  [
    'America/New_York',
    '01:30',
    '2025-11-01T12:00:00Z',
    ['2025-11-02T05:30:00.000Z', '2025-11-03T06:30:00.000Z'],
  ],
  [
    'America/New_York',
    '08:00',
    '2025-03-08T00:00:00Z',
    ['2025-03-08T13:00:00.000Z', '2025-03-09T12:00:00.000Z'],
  ],
  // London: spring forward Mar 30 (01:00 → 02:00), fall back Oct 26 (02:00 → 01:00).
  [
    'Europe/London',
    '01:30',
    '2025-03-29T12:00:00Z',
    ['2025-03-30T01:00:00.000Z', '2025-03-31T00:30:00.000Z'],
  ],
  [
    'Europe/London',
    '01:30',
    '2025-10-25T12:00:00Z',
    ['2025-10-26T00:30:00.000Z', '2025-10-27T01:30:00.000Z'],
  ],
  // Lord Howe: a 30-minute shift. Ends Apr 6 (02:00 → 01:30), starts Oct 5 (02:00 → 02:30).
  [
    'Australia/Lord_Howe',
    '02:15',
    '2025-10-04T00:00:00Z',
    ['2025-10-04T15:30:00.000Z', '2025-10-05T15:15:00.000Z'],
  ],
  [
    'Australia/Lord_Howe',
    '01:45',
    '2025-04-05T00:00:00Z',
    ['2025-04-05T14:45:00.000Z', '2025-04-06T15:15:00.000Z'],
  ],
  [
    'Australia/Lord_Howe',
    '08:00',
    '2025-10-03T00:00:00Z',
    ['2025-10-03T21:30:00.000Z', '2025-10-04T21:00:00.000Z'],
  ],
];

describe('schedule slots', () => {
  it.each(CORPUS)('%s at %s after %s', (zone, at, after, expected) => {
    const schedule = daily(at, zone);
    const first = nextSlot(schedule, zone, new Date(after))!;
    const second = nextSlot(schedule, zone, first)!;
    expect([first.toISOString(), second.toISOString()]).toEqual(expected);
  });

  it('resolves `system` to the user zone and anchors intervals on the previous slot', () => {
    const schedule = daily('08:00');
    expect(nextSlot(schedule, 'Europe/London', new Date('2025-07-01T00:00:00Z'))).toEqual(
      new Date('2025-07-01T07:00:00Z'),
    );
    const interval: Schedule = {
      pattern: { kind: 'interval', everyMinutes: 30 },
      timeZone: 'UTC',
      missedRun: 'run_once',
    };
    const previous = new Date('2025-07-01T10:00:00Z');
    expect(nextSlot(interval, 'UTC', new Date('2025-07-01T11:10:00Z'), previous)).toEqual(
      new Date('2025-07-01T11:30:00Z'),
    );
  });

  it('runs a slot on time, runs a missed one once with run_once and skips it with skip', () => {
    const schedule = daily('08:00', 'UTC');
    const slot = new Date('2025-07-01T08:00:00Z');
    const onTime = decideSlot(schedule, 'UTC', slot, new Date(slot.getTime() + MINUTE));
    expect(onTime).toEqual({ run: true, missed: false, next: new Date('2025-07-02T08:00:00Z') });
    const late = new Date(slot.getTime() + 3 * DAY + 2 * HOUR);
    expect(decideSlot(schedule, 'UTC', slot, late)).toEqual({
      run: true,
      missed: true,
      next: new Date('2025-07-05T08:00:00Z'),
    });
    expect(decideSlot({ ...schedule, missedRun: 'skip' }, 'UTC', slot, late)).toEqual({
      run: false,
      missed: true,
      next: new Date('2025-07-05T08:00:00Z'),
    });
    // Past the grace period counts as missed even before the next slot.
    const graceLate = new Date(slot.getTime() + MISSED_RUN_GRACE_MS + MINUTE);
    expect(decideSlot({ ...schedule, missedRun: 'skip' }, 'UTC', slot, graceLate).run).toBe(false);
  });
});

describe('schedule spacing', () => {
  const now = new Date('2026-11-05T12:00:00Z');
  const problem = (schedule: Schedule, at = now, zone = 'UTC') =>
    scheduleProblem(schedule, { zone, now: at });

  it('refuses cron schedules that run more often than the interval minimum', () => {
    expect(AI_LIMITS.scheduleMinMinutes).toBe(15);
    expect(problem(cron('* * * * *'))).toBe('too_frequent');
    expect(problem(cron('*/5 * * * *'))).toBe('too_frequent');
    expect(problem(cron('*/14 * * * *'))).toBe('too_frequent');
    // Every minute, but only on the first of the month: still too frequent.
    expect(problem(cron('* * 1 * *'))).toBe('too_frequent');
    // Two runs a minute apart once an hour.
    expect(problem(cron('0,1 * * * *'))).toBe('too_frequent');
    expect(problem(cron('59,0 9,10 * * *'))).toBe('too_frequent');
  });

  it('refuses a schedule whose runs come together at a DST change within 13 months', () => {
    // 01:55 and 03:05 are 70 minutes apart, but on the spring-forward day (2027-03-14) they are
    // 10 minutes apart; the change is four months after `now`.
    expect(problem(cron('5,55 1,3 * * *', 'America/New_York'))).toBe('too_frequent');
    expect(problem(cron('5,55 1,3 * * *', 'UTC'))).toBeNull();
    // Lord Howe skips 02:00–02:30 (Oct 2027): 01:55 and 02:35 are 40 minutes apart on other
    // days and 10 minutes apart that day.
    expect(problem(cron('35,55 1,2 * * *', 'Australia/Lord_Howe'))).toBe('too_frequent');
    expect(problem(cron('55 1,2 * * *', 'Australia/Lord_Howe'))).toBeNull();
    expect(problem(cron('0 9 * * *', 'America/New_York'))).toBeNull();
  });

  it('accepts schedules at least 15 minutes apart', () => {
    expect(problem(cron('0 8 * * 1-5'))).toBeNull();
    expect(problem(cron('*/15 * * * *'))).toBeNull();
    expect(problem(cron('0,30 9-17 * * 1-5', 'Europe/London'))).toBeNull();
    expect(problem(daily('08:00'))).toBeNull();
  });

  it('does not refuse daily schedules on DST days in the schedule zone', () => {
    // Evaluated from the morning of each DST change, in the zone (system → the user's zone).
    const cases: [string, string, string][] = [
      ['America/New_York', '02:30', '2026-03-08T05:00:00Z'],
      ['America/New_York', '01:30', '2026-11-01T04:00:00Z'],
      ['Europe/London', '01:30', '2026-03-29T00:00:00Z'],
      ['Europe/London', '01:30', '2026-10-25T00:00:00Z'],
      ['Australia/Lord_Howe', '02:15', '2026-10-03T14:00:00Z'],
      ['Australia/Lord_Howe', '01:45', '2026-04-04T13:00:00Z'],
    ];
    for (const [zone, at, from] of cases) {
      expect(problem(daily(at), new Date(from), zone)).toBeNull();
      expect(problem(daily(at, zone), new Date(from))).toBeNull();
      const [hours, minutes] = at.split(':').map(Number);
      expect(problem(cron(`${minutes} ${hours} * * *`, zone), new Date(from))).toBeNull();
    }
    // Two daily times 30 minutes apart around Lord Howe's 30-minute shift stay accepted.
    expect(
      problem(cron('0,30 1 * * *', 'Australia/Lord_Howe'), new Date('2026-04-04T13:00:00Z')),
    ).toBeNull();
  });

  it('refuses a bad zone or expression', () => {
    expect(problem(daily('08:00', 'Mars/Olympus_Mons'))).toBe('unknown_time_zone');
    expect(problem(cron('61 * * * *'))).toBe('invalid_cron');
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`scheduler (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    const scheduler = () =>
      runScheduler(h.ai.deps, { organizationId: h.identity.organizationId, host: hostOf(h) });
    const briefs = () =>
      handle.db
        .select()
        .from(aiBriefs)
        .where(eq(aiBriefs.organizationId, h.identity.organizationId))
        .orderBy(aiBriefs.periodEnd);
    const briefNotices = async () =>
      rows<{ data: { kind: string } }>(
        await handle.db.execute(
          sql`select data from public.notifications where data ->> 'kind' = 'ai_brief'`,
        ),
      ).length;
    const createBrief = (schedule?: Partial<Schedule>) => {
      const payload = presetPayload('daily_brief');
      const trigger = payload.trigger as { kind: 'schedule'; schedule: Schedule };
      return createAutomation(h, {
        ...payload,
        trigger: { kind: 'schedule', schedule: { ...trigger.schedule, ...schedule } },
      });
    };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      ({ h } = await pipelineHarness(handle));
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      await h.setTimeZone(null);
      h.fake.reset();
      h.fake.on({ tier: 'standard' }).always({ text: 'Brief.' });
      h.clock.now = Date.parse('2026-11-05T12:00:00Z');
    });

    it('refuses too-frequent cron schedules and accepts weekday mornings', async () => {
      const refused = await h.command('ai.automation.create', {
        id: newId('rul'),
        name: 'Every minute',
        trigger: { kind: 'schedule', schedule: cron('* * * * *') },
        steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'briefs' }],
      });
      expect(refused).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request', details: { problem: 'too_frequent' } },
      });
      await createAutomation(h, {
        name: 'Weekdays',
        trigger: { kind: 'schedule', schedule: cron('0 8 * * 1-5', 'America/New_York') },
        steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'briefs' }],
      });
      // A daily schedule created on a DST day in its zone.
      h.clock.now = Date.parse('2026-03-08T05:00:00Z');
      await h.setTimeZone('America/New_York');
      const dst = await createBrief({
        pattern: { kind: 'daily', at: '02:30', days: ['sun', 'mon'] },
      });
      expect((await ruleRow(h, dst)).nextRunAt).toEqual(new Date('2026-03-08T07:00:00Z'));
    });

    it('refuses a 21st scheduled automation per user', async () => {
      const limit = AI_LIMITS.scheduledAutomationsPerUser;
      expect(limit).toBe(20);
      for (let i = 0; i < limit; i += 1) {
        await createAutomation(h, {
          name: `Brief ${i}`,
          enabled: i % 2 === 0,
          trigger: { kind: 'schedule', schedule: daily('08:00') },
          steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'briefs' }],
        });
      }
      const extra = {
        name: 'One more',
        trigger: { kind: 'schedule', schedule: daily('09:00') },
        steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'briefs' }],
      };
      expect(await h.command('ai.automation.create', { id: newId('rul'), ...extra })).toMatchObject(
        {
          status: 'rejected',
          error: { code: 'conflict', details: { code: 'scheduled_automation_limit' } },
        },
      );
      // Mail automations are not limited by it, but cannot become the 21st scheduled one.
      const mail = await createAutomation(h, {
        name: 'Archive',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'archive' }],
      });
      expect(
        await h.command('ai.automation.update', { id: mail, trigger: extra.trigger }),
      ).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'scheduled_automation_limit' } },
      });
    });

    for (const [zone, change] of [
      ['America/New_York', '2026-03-08'],
      ['Europe/London', '2026-03-29'],
      ['Australia/Lord_Howe', '2026-10-04'],
    ] as const) {
      it(`runs a daily brief at 08:00 local across DST (${zone})`, async () => {
        await h.setTimeZone(zone);
        h.clock.now = Date.parse(`${change}T00:00:00Z`) - 2 * DAY;
        const rule = await createBrief();
        const slots: Date[] = [];
        for (let day = 0; day < 4; day += 1) {
          const slot = (await ruleRow(h, rule)).nextRunAt!;
          h.clock.now = slot.getTime() + MINUTE;
          const result = await scheduler();
          expect(result.ran).toMatchObject([{ ruleId: rule, slot, outcome: { status: 'done' } }]);
          slots.push(slot);
        }
        expect(slots.map((slot) => local(slot, zone).slice(11))).toEqual(Array(4).fill('08:00'));
        const days = slots.map((slot) => local(slot, zone).slice(0, 10));
        expect(new Set(days).size).toBe(4);
        // The UTC gap between two runs changed once: the DST shift.
        const gaps = slots.slice(1).map((slot, i) => slot.getTime() - slots[i]!.getTime());
        expect(gaps.filter((gap) => gap !== DAY)).toHaveLength(1);
        expect(await briefs()).toHaveLength(4);
        expect(await briefNotices()).toBe(4);
        expect((await runsOf(h, rule)).every((run) => run.state === 'succeeded')).toBe(true);
      });
    }

    it('covers mail since the last succeeded run: 24 h first, then from that run, at most 7 days', async () => {
      await h.setTimeZone('UTC');
      const mailbox = await addMailbox(handle, h.identity);
      await seed(handle, mailbox, h.clock.now - HOUR);
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief();
      h.clock.now = Date.parse('2026-11-05T08:01:00Z');
      await scheduler();
      const first = (await ruleRow(h, rule)).lastSucceededRunStartedAt!;
      expect(first).toEqual(new Date(h.clock.now));
      h.clock.now = Date.parse('2026-11-06T08:01:00Z');
      await scheduler();
      const [one, two] = await briefs();
      expect(one!.periodStart).toEqual(new Date(first.getTime() - DAY));
      expect(two!.periodStart).toEqual(first);
      expect(two!.periodEnd).toEqual(new Date(h.clock.now));
      // A last run more than 7 days back: the window is 7 days.
      await handle.db.execute(
        sql`update ai.rules set last_succeeded_run_started_at = ${new Date(h.clock.now - 10 * DAY).toISOString()}::timestamptz where id = ${rule}`,
      );
      h.clock.now = Date.parse('2026-11-07T08:01:00Z');
      await scheduler();
      const third = (await briefs()).at(-1)!;
      expect(third.periodStart).toEqual(new Date(h.clock.now - 7 * DAY));
    });

    it('runs a missed slot once after a long closure, then at the next future slot (the desktop app)', async () => {
      await h.setTimeZone('Europe/London');
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief();
      expect((await ruleRow(h, rule)).nextRunAt).toEqual(new Date('2026-11-05T08:00:00Z'));
      // The app was closed for three days and a bit; it starts at 10:00 on the 8th.
      h.clock.now = Date.parse('2026-11-08T10:00:00Z');
      const result = await scheduler();
      expect(result.ran).toHaveLength(1);
      expect(result.skipped).toHaveLength(0);
      expect((await ruleRow(h, rule)).nextRunAt).toEqual(new Date('2026-11-09T08:00:00Z'));
      expect(result.nextAt).toEqual(new Date('2026-11-09T08:00:00Z'));
      // Started again a moment later: nothing more runs.
      h.clock.now += MINUTE;
      expect((await scheduler()).ran).toHaveLength(0);
      expect(await briefs()).toHaveLength(1);
      expect(await briefNotices()).toBe(1);
      expect(await runsOf(h, rule)).toHaveLength(2);
    });

    it('skips missed slots with the skip policy and still runs on-time ones', async () => {
      await h.setTimeZone('UTC');
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief({ missedRun: 'skip' });
      h.clock.now = Date.parse('2026-11-07T09:30:00Z');
      const late = await scheduler();
      expect(late.ran).toHaveLength(0);
      expect(late.skipped).toEqual([{ ruleId: rule, slot: new Date('2026-11-05T08:00:00Z') }]);
      expect((await ruleRow(h, rule)).nextRunAt).toEqual(new Date('2026-11-08T08:00:00Z'));
      expect(await briefs()).toHaveLength(0);
      expect(await runsOf(h, rule)).toHaveLength(0);
      // On time (within the grace period): it runs.
      h.clock.now = Date.parse('2026-11-08T08:02:00Z');
      expect((await scheduler()).ran).toHaveLength(1);
      expect(await briefs()).toHaveLength(1);
    });

    it('honours a slot deferred by a pause after resume, even with the skip policy', async () => {
      await h.setTimeZone('UTC');
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief({ missedRun: 'skip' });
      await handle.db
        .execute(sql`insert into ai.ai_state (organization_id, user_id, paused_reason, paused_until, paused_since)
        values (${h.identity.organizationId}, ${h.identity.userId}, 'daily_ceiling', ${new Date(Date.parse('2026-11-05T09:00:00Z')).toISOString()}::timestamptz, now())`);
      h.clock.now = Date.parse('2026-11-05T08:01:00Z');
      const paused = await scheduler();
      expect(paused.deferred).toEqual([rule]);
      expect((await ruleRow(h, rule)).nextRunAt).toEqual(new Date('2026-11-05T08:00:00Z'));
      expect(h.fake.callsOf()).toHaveLength(0);
      // The slot's run waits open, not as a failure.
      expect((await runsOf(h, rule)).map((run) => [run.state, run.errorCode])).toEqual([
        ['running', null],
      ]);
      // Resumed two days later: the deferred slot still runs once, then the next future slot.
      h.clock.now = Date.parse('2026-11-07T10:00:00Z');
      expect(await h.command('ai.state.resume', {})).toMatchObject({ status: 'applied' });
      const resumed = await scheduler();
      expect(resumed.ran).toMatchObject([{ ruleId: rule, slot: new Date('2026-11-05T08:00:00Z') }]);
      expect(resumed.skipped).toHaveLength(0);
      expect((await ruleRow(h, rule)).nextRunAt).toEqual(new Date('2026-11-08T08:00:00Z'));
      expect(await briefs()).toHaveLength(1);
      expect((await runsOf(h, rule)).every((run) => run.state === 'succeeded')).toBe(true);
      await handle.db.execute(sql`delete from ai.ai_state`);
    });

    it('stores no brief when its automation is deleted while the brief is written', async () => {
      await h.setTimeZone('UTC');
      h.fake.reset();
      // The delete lands while the brief's model call is in flight (not after a fixed sleep,
      // which under load can fire before the skill run opens or after the brief is stored).
      let callStarted!: () => void;
      const inFlight = new Promise<void>((resolve) => (callStarted = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      h.fake
        .on({ tier: 'standard' })
        .always({ text: 'Brief.', onStart: callStarted, until: released });
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief();
      h.clock.now = Date.parse('2026-11-05T08:01:00Z');
      const running = scheduler();
      await inFlight;
      expect(await h.command('ai.automation.delete', { id: rule })).toMatchObject({
        status: 'applied',
      });
      release();
      const result = await running;
      expect(result.ran).toMatchObject([{ ruleId: rule, outcome: { status: 'inactive' } }]);
      expect(await briefs()).toHaveLength(0);
      expect(await briefNotices()).toBe(0);
      const states = rows<{ state: string; error_code: string | null }>(
        await handle.db.execute(sql`select state, error_code from ai.ai_runs order by started_at`),
      );
      expect(states.map((r) => [r.state, r.error_code])).toEqual([
        ['cancelled', 'automation_deleted'],
        ['cancelled', 'automation_deleted'],
      ]);
    });

    it('races brief storage against deleting its automation without deadlock or orphans', async () => {
      await h.setTimeZone('UTC');
      for (let i = 0; i < 6; i += 1) {
        await handle.db.execute(sql`delete from ai.ai_runs`);
        await handle.db.execute(sql`delete from ai.ai_briefs`);
        h.fake.reset();
        h.fake.on({ tier: 'standard' }).always({ text: 'Brief.', delayMs: i });
        h.clock.now = Date.parse('2026-11-05T07:00:00Z');
        const rule = await createBrief();
        h.clock.now = Date.parse('2026-11-05T08:01:00Z');
        const [result, deleted] = await Promise.all([
          scheduler(),
          new Promise((resolve) => setTimeout(resolve, i * 2)).then(() =>
            h.command('ai.automation.delete', { id: rule }),
          ),
        ]);
        expect(deleted).toMatchObject({ status: 'applied' });
        expect(result.ran.map((r) => r.outcome.status)).toEqual([
          expect.stringMatching(/^(done|inactive)$/),
        ]);
        // Either the brief was stored first (its run succeeded) or nothing was, and no run is
        // left open.
        const runRows = rows<{ state: string; error_code: string | null; initiator: string }>(
          await handle.db.execute(sql`select state, error_code, initiator from ai.ai_runs`),
        );
        const runStates = runRows.map((r) => r.state);
        expect(runRows.filter((r) => r.state === 'running' || r.state === 'failed')).toEqual([]);
        const stored = await briefs();
        expect(stored.length).toBe(
          runStates.length > 0 && runStates.every((s) => s === 'succeeded') ? 1 : 0,
        );
        expect(await briefNotices()).toBe(stored.length);
        await handle.db.execute(sql`delete from public.notifications`);
      }
    });

    it('delivers a brief as one plain-text notification when asked to', async () => {
      await h.setTimeZone('UTC');
      h.fake.reset();
      h.fake.on({ tier: 'standard' }).always({ text: '**Two** invoices <b>due</b> today.' });
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createAutomation(h, {
        name: 'Brief as a notice',
        trigger: { kind: 'schedule', schedule: daily('08:00') },
        steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'notification' }],
        mode: 'auto',
      });
      h.clock.now = Date.parse('2026-11-05T08:01:00Z');
      expect((await scheduler()).ran).toHaveLength(1);
      const notices = rows<{ data: Record<string, unknown> }>(
        await handle.db.execute(sql`select data from public.notifications`),
      ).map((row) => row.data);
      expect(notices).toEqual([
        {
          kind: 'ai_notify',
          ruleId: rule,
          mailboxId: null,
          threadId: null,
          text: '**Two** invoices due today.',
        },
      ]);
      expect(await briefs()).toHaveLength(0);
      // Drafts cannot be delivered as a notification, nor other skills to Briefs.
      for (const step of [
        { kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'notification' },
        { kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'briefs' },
        { kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'thread' },
      ]) {
        expect(
          await h.command('ai.automation.create', {
            id: newId('rul'),
            name: 'Bad delivery',
            trigger: { kind: 'mail.received' },
            steps: [step],
          }),
        ).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
      }
    });

    it('records "since last run" when a crash came between success and recording it', async () => {
      await h.setTimeZone('UTC');
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief();
      h.clock.now = Date.parse('2026-11-05T08:01:00Z');
      await scheduler();
      const started = (await ruleRow(h, rule)).lastSucceededRunStartedAt!;
      // As if the process died before recording it and before the slot moved on.
      await handle.db.execute(
        sql`update ai.rules set last_succeeded_run_started_at = null, next_run_at = '2026-11-05T08:00:00Z' where id = ${rule}`,
      );
      await scheduler();
      expect((await ruleRow(h, rule)).lastSucceededRunStartedAt).toEqual(started);
      expect(await briefs()).toHaveLength(1);
    });

    it('runs the scheduled automation once when two schedulers race', async () => {
      await h.setTimeZone('UTC');
      h.clock.now = Date.parse('2026-11-05T07:00:00Z');
      const rule = await createBrief();
      h.clock.now = Date.parse('2026-11-05T08:01:00Z');
      const [a, b] = await Promise.all([scheduler(), scheduler()]);
      expect(a.ran.length + b.ran.length).toBeGreaterThanOrEqual(1);
      expect(await briefs()).toHaveLength(1);
      expect(await briefNotices()).toBe(1);
      expect(await runsOf(h, rule)).toHaveLength(2);
      expect((await ruleRow(h, rule)).nextRunAt).toEqual(new Date('2026-11-06T08:00:00Z'));
    });
  });
}
