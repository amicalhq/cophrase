// SPDX-License-Identifier: AGPL-3.0-only

import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import { expandSeries, type SeriesInput } from './expand.ts';
import {
  IterationCapError,
  scanRule,
  simulateGuardFailureForTests,
  withStepGuard,
  wrapStepMethods,
} from './guard.ts';
import { rruleToGraph } from './graph.ts';
import { formatLocal, fromNaiveMs, parseLocal, toNaiveMs } from './local.ts';
import { forAll } from './prng.test-helper.ts';
import { referenceExpand } from './reference.test-helper.ts';
import { zonedToInstant } from './zoned.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;

const WINDOW = { from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') };

function series(
  rule: string,
  start = '2025-01-01T14:00:00Z',
  zone = 'America/New_York',
): SeriesInput {
  return {
    start: { instant: start, timeZone: zone },
    end: { instant: new Date(new Date(start).getTime() + 3600_000).toISOString(), timeZone: zone },
    recurrence: [`RRULE:${rule}`],
  };
}

function keys(rule: string, start?: string): string[] | string {
  const result = expandSeries(series(rule, start), WINDOW);
  return result.ok ? result.occurrences.map((o) => o.key.slice(0, 10)) : result.reason;
}

function timed<T>(fn: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = fn();
  return { value, ms: performance.now() - started };
}

describe('step guard (backstop for ical.js inner loops)', () => {
  it('stops a raw ical.js iterator that would loop forever, by budget', () => {
    // Every 7 days from a Wednesday, filtered to Mondays: ical.js's next() never returns.
    const recur = ICAL.Recur.fromString('FREQ=DAILY;INTERVAL=7;BYDAY=MO');
    const start = ICAL.Time.fromData({ year: 2025, month: 1, day: 1, hour: 9 });
    const { ms } = timed(() =>
      expect(() =>
        withStepGuard({ remaining: 50_000 }, 10_000, () => {
          const iterator = recur.iterator(start);
          iterator.next(); // DTSTART
          return iterator.next();
        }),
      ).toThrow(IterationCapError),
    );
    expect(ms).toBeLessThan(2000 * TIMING_SCALE);
  });

  it('stops it by deadline when the budget is huge', () => {
    const recur = ICAL.Recur.fromString('FREQ=DAILY;INTERVAL=14;BYDAY=TU,TH');
    const start = ICAL.Time.fromData({ year: 2025, month: 1, day: 1, hour: 9 });
    const { ms } = timed(() =>
      expect(() =>
        withStepGuard({ remaining: Number.MAX_SAFE_INTEGER }, 30, () => {
          const iterator = recur.iterator(start);
          iterator.next(); // DTSTART
          return iterator.next();
        }),
      ).toThrow(IterationCapError),
    );
    expect(ms).toBeLessThan(1000 * TIMING_SCALE);
  });

  it('leaves ical.js untouched outside a guarded call', () => {
    const recur = ICAL.Recur.fromString('FREQ=DAILY;COUNT=3');
    const it = recur.iterator(ICAL.Time.fromData({ year: 2025, month: 1, day: 1 }));
    const read = () => it.next()?.toString() ?? null;
    expect([read(), read(), read(), read()]).toEqual([
      '2025-01-01',
      '2025-01-02',
      '2025-01-03',
      null,
    ]);
  });
});

describe('patching the iterator', () => {
  it('wraps nothing when any step method is missing', () => {
    const original = () => 'original';
    const proto: Record<string, unknown> = {
      check_contracting_rules: original,
      increment_year: original,
      // increment_month missing
      increment_monthday: original,
      expand_year_days: original,
      next_month: original,
      next_week: original,
      next_year: original,
    };
    expect(wrapStepMethods(proto)).toEqual(['increment_month']);
    expect(Object.values(proto).every((fn) => fn === original)).toBe(true);
  });

  it('refuses expansion (unsupported_rule) instead of crashing when the guard is unavailable', () => {
    const restore = simulateGuardFailureForTests();
    try {
      expect(keys('FREQ=DAILY')).toBe('unsupported_rule');
    } finally {
      restore();
    }
    expect(Array.isArray(keys('FREQ=DAILY'))).toBe(true);
  });
});

describe('review regressions', () => {
  it('refuses misaligned intervals quickly instead of hanging', () => {
    for (const rule of [
      'FREQ=DAILY;INTERVAL=7;BYDAY=MO',
      'FREQ=DAILY;INTERVAL=14;BYDAY=TU,TH',
      'FREQ=DAILY;INTERVAL=14;BYDAY=TU,TH;COUNT=5',
      'FREQ=YEARLY;INTERVAL=2;BYMONTH=2;BYMONTHDAY=29',
      'FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29',
      'FREQ=HOURLY;INTERVAL=2;BYHOUR=10',
      'FREQ=MONTHLY;INTERVAL=5;BYMONTH=1,2,4',
    ]) {
      const { value, ms } = timed(() => keys(rule));
      expect([rule, value, ms < 200 * TIMING_SCALE]).toEqual([rule, 'unsupported_rule', true]);
    }
  });

  it('never lets an ical.js error escape (Same occurrence found twice)', () => {
    expect(() => keys('FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29')).not.toThrow();
  });

  it('routes rules ical.js expands wrongly to unsupported_rule', () => {
    for (const rule of [
      'FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1',
      'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO',
      'FREQ=YEARLY;BYDAY=20MO',
      'FREQ=YEARLY;BYWEEKNO=53;BYMONTH=6',
      'FREQ=YEARLY;BYMONTHDAY=13',
      'FREQ=YEARLY;BYYEARDAY=100',
      'FREQ=DAILY;BYMONTHDAY=-1',
      'FREQ=WEEKLY;BYDAY=MO,TU;BYSETPOS=1',
      'FREQ=YEARLY;BYMONTH=3,6;BYDAY=MO;BYSETPOS=1',
      'FREQ=MONTHLY;BYDAY=1TH;BYHOUR=9,10',
      'FREQ=MINUTELY',
    ]) {
      expect([rule, keys(rule)]).toEqual([rule, 'unsupported_rule']);
    }
  });

  it('expands the common calendar shapes', () => {
    for (const rule of [
      'FREQ=DAILY',
      'FREQ=DAILY;INTERVAL=3',
      'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR',
      'FREQ=WEEKLY;BYDAY=MO,WE,FR',
      'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU',
      'FREQ=MONTHLY;BYMONTHDAY=15',
      'FREQ=MONTHLY;BYMONTHDAY=-1',
      'FREQ=MONTHLY;INTERVAL=3;BYDAY=2TU',
      'FREQ=MONTHLY;BYDAY=-1FR',
      'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
      'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13',
      'FREQ=YEARLY',
      'FREQ=YEARLY;BYMONTH=11;BYDAY=4TH',
      'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1',
      'FREQ=HOURLY;INTERVAL=6',
    ]) {
      expect([rule, Array.isArray(keys(rule))]).toEqual([rule, true]);
    }
  });
});

describe('rules ical.js loops on or misreads', () => {
  it('generates only DTSTART for unsatisfiable rules', () => {
    for (const rule of [
      'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31',
      'FREQ=DAILY;BYMONTH=4;BYMONTHDAY=31;BYDAY=MO',
      'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30',
      'FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30',
    ]) {
      const { value, ms } = timed(() => keys(rule));
      expect([rule, value, ms < 200 * TIMING_SCALE]).toEqual([rule, ['2025-01-01'], true]);
    }
  });

  it('skips invalid month days instead of rolling them into the next month', () => {
    // From Jan 31: BYMONTH=4 implies day 31, which April never has.
    expect(keys('FREQ=YEARLY;BYMONTH=4', '2025-01-31T14:00:00Z')).toEqual(['2025-01-31']);
    expect(keys('FREQ=YEARLY;BYMONTH=2,3', '2025-01-30T14:00:00Z')).toEqual([
      '2025-01-30',
      '2025-03-30',
    ]);
    expect(keys('FREQ=MONTHLY;COUNT=4', '2025-01-31T14:00:00Z')).toEqual([
      '2025-01-31',
      '2025-03-31',
      '2025-05-31',
      '2025-07-31',
    ]);
  });

  it('charges ical.js inner steps to the budget (a sparse rule from long ago hits the cap)', () => {
    const result = expandSeries(
      // COUNT blocks fast-forward, so ical.js steps day by day from 1600.
      series('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO;COUNT=100000', '1600-01-01T14:00:00Z'),
      WINDOW,
    );
    expect(!result.ok && result.reason).toBe('iteration_cap');
  });

  it('honours a tight deadline', () => {
    const result = expandSeries(
      series('FREQ=DAILY;BYMONTH=6;COUNT=10000000', '1700-01-01T14:00:00Z'),
      WINDOW,
      { deadlineMs: 0, maxIterations: Number.MAX_SAFE_INTEGER },
    );
    expect(!result.ok && [result.reason, result.cacheable]).toEqual(['iteration_cap', false]);
  });

  it('refuses rule shapes RFC 5545 forbids', () => {
    for (const rule of [
      'FREQ=DAILY;BYDAY=1MO',
      'FREQ=WEEKLY;BYDAY=2TU',
      'FREQ=DAILY;BYWEEKNO=1',
      'FREQ=MONTHLY;BYMONTHDAY=32',
      'FREQ=YEARLY;BYMONTH=13',
      'FREQ=DAILY;INTERVAL=100000',
      'FREQ=DAILY;BYHOUR=24',
    ]) {
      expect([rule, keys(rule)]).toEqual([rule, 'invalid_recurrence']);
    }
    expect(
      rruleToGraph('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31', {
        allDay: false,
        startDate: '2025-02-01',
        startSecondOfDay: 0,
        timeZone: 'UTC',
      }),
    ).toEqual({ ok: false, reason: 'unsupported_combination' });
  });
});

describe('scanRule', () => {
  const scan = (rule: string) => scanRule(ICAL.Recur.fromString(rule));

  it('reports satisfiability and whether every year and month has a match', () => {
    expect(scan('FREQ=DAILY')).toEqual({ satisfiable: true, everyYear: true, everyMonth: true });
    expect(scan('FREQ=MONTHLY;BYMONTHDAY=31')).toEqual({
      satisfiable: true,
      everyYear: true,
      everyMonth: false,
    });
    expect(scan('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29').everyYear).toBe(false);
    expect(scan('FREQ=MONTHLY;BYDAY=-1FR').everyMonth).toBe(true);
    expect(scan('FREQ=YEARLY;BYDAY=53MO').satisfiable).toBe(true);
    expect(scan('FREQ=YEARLY;BYMONTH=2;BYDAY=5MO').satisfiable).toBe(true);
    expect(scan('FREQ=YEARLY;BYMONTH=2;BYDAY=6MO').satisfiable).toBe(false);
  });
});

const FREQS = ['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];
const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const ZONES = ['UTC', 'America/New_York', 'Australia/Lord_Howe', 'Pacific/Apia'];

describe('fuzz against the reference expander', () => {
  it('every rule expandSeries accepts matches a brute-force RFC 5545 expansion, quickly', () => {
    let accepted = 0;
    forAll(0x5eed50, 1500, (r) => {
      const freq = r.pick(FREQS);
      const parts = [`FREQ=${freq}`];
      if (r.bool()) parts.push(`INTERVAL=${r.pick([1, 2, 3, 4, 5, 6, 7, 12, 14])}`);
      if (r.next() < 0.4) parts.push(`BYMONTH=${r.subset([1, 2, 3, 4, 6, 9, 11, 12]).join(',')}`);
      if (r.next() < 0.4) {
        parts.push(`BYMONTHDAY=${r.subset([1, 13, 28, 29, 30, 31, -1, -3]).join(',')}`);
      }
      if (r.next() < 0.5) {
        const monthlyOrYearly = freq === 'MONTHLY' || freq === 'YEARLY';
        const ordinal = monthlyOrYearly && r.bool() ? r.pick(['1', '2', '-1', '5', '20']) : '';
        parts.push(
          `BYDAY=${r
            .subset(DAYS)
            .map((d) => ordinal + d)
            .join(',')}`,
        );
      }
      if (r.next() < 0.2) parts.push(`BYHOUR=${r.subset([0, 9, 10, 17, 23]).join(',')}`);
      if (r.next() < 0.15) parts.push(`BYSETPOS=${r.pick([1, 2, -1, 3])}`);
      if (r.next() < 0.1) parts.push(`BYWEEKNO=${r.pick([1, 20, 53, -1])}`);
      if (r.next() < 0.2) parts.push(`WKST=${r.pick(DAYS)}`);
      if (r.next() < 0.3) parts.push(`COUNT=${r.int(1, 30)}`);
      const rule = parts.join(';');
      const zone = r.pick(ZONES);
      const hour = String(r.pick([0, 2, 9, 23])).padStart(2, '0');
      const wall = parseLocal(
        `${r.int(2010, 2025)}-${String(r.int(1, 12)).padStart(2, '0')}-${String(r.int(1, 28)).padStart(2, '0')}T${hour}:30`,
      );
      const start = zonedToInstant(wall, zone);
      const { value: got, ms } = timed(() =>
        expandSeries(
          {
            start: { instant: start, timeZone: zone },
            end: { instant: new Date(start.getTime() + 60_000), timeZone: zone },
            recurrence: [`RRULE:${rule}`],
          },
          { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') },
        ),
      );
      expect([rule, ms < 400 * TIMING_SCALE]).toEqual([rule, true]);
      if (!got.ok) return;
      accepted += 1;
      // Compare starts strictly inside the window, away from its edges.
      const lo = Date.parse('2026-01-03T00:00:00Z');
      const hi = Date.parse('2026-12-29T00:00:00Z');
      const actual = got.occurrences
        .map((o) => (o.kind === 'timed' ? o.start.getTime() : 0))
        .filter((t) => t >= lo && t < hi);
      const reference = [
        ...new Set(
          referenceExpand(rule, wall, lo - 3 * 86_400_000, hi + 3 * 86_400_000).map((naive) =>
            zonedToInstant(fromNaiveMs(naive), zone).getTime(),
          ),
        ),
      ]
        .filter((t) => t >= lo && t < hi)
        .sort((a, b) => a - b);
      expect([rule, zone, formatLocal(wall), actual]).toEqual([
        rule,
        zone,
        formatLocal(wall),
        reference,
      ]);
    });
    // The whitelist must still cover a good share of random rules.
    expect(accepted).toBeGreaterThan(200);
  });

  it('agrees with the reference on DTSTART-only and COUNT edge cases', () => {
    const wall = parseLocal('2025-01-01T09:00');
    const naive = referenceExpand(
      'FREQ=WEEKLY;BYDAY=MO;COUNT=3',
      wall,
      toNaiveMs(wall),
      toNaiveMs(wall) + 40 * 86_400_000,
    );
    expect(naive.map((n) => formatLocal(fromNaiveMs(n)).slice(0, 10))).toEqual([
      '2025-01-01',
      '2025-01-06',
      '2025-01-13',
    ]);
  });
});
