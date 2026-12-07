// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { expandSeries } from './expand.ts';
import {
  GRAPH_DAYS,
  graphToRrule,
  matchesGraphPattern,
  rruleToGraph,
  truncateGraphRecurrence,
  type GraphDayOfWeek,
  type GraphPatternedRecurrence,
  type GraphRecurrencePattern,
  type GraphRecurrenceRange,
  type GraphWeekIndex,
  type SeriesAnchor,
} from './graph.ts';
import { addDays, daysInMonth, parseDate } from './local.ts';
import { forAll, type Random } from './prng.test-helper.ts';

const NY_9AM: SeriesAnchor = {
  allDay: false,
  startDate: '2025-01-06',
  startSecondOfDay: 9 * 3600,
  timeZone: 'America/New_York',
};
const range = (
  startDate: string,
  extra: Partial<GraphRecurrenceRange> = {},
): GraphRecurrenceRange => ({
  type: 'noEnd',
  startDate,
  recurrenceTimeZone: 'America/New_York',
  ...extra,
});

function toRrule(pattern: GraphRecurrencePattern, r: GraphRecurrenceRange, anchor = NY_9AM) {
  const result = graphToRrule({ pattern, range: r }, { ...anchor, startDate: r.startDate });
  if (!result.ok) throw new Error(result.reason);
  return result;
}

describe('graphToRrule', () => {
  it('converts every pattern type', () => {
    const cases: [GraphRecurrencePattern, string, string][] = [
      [{ type: 'daily', interval: 1 }, '2025-01-06', 'RRULE:FREQ=DAILY'],
      [{ type: 'daily', interval: 3 }, '2025-01-06', 'RRULE:FREQ=DAILY;INTERVAL=3'],
      [
        { type: 'weekly', interval: 2, daysOfWeek: ['friday', 'monday'], firstDayOfWeek: 'sunday' },
        '2025-01-06',
        'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;WKST=SU',
      ],
      [
        { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        '2025-01-06',
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
      ],
      [
        { type: 'absoluteMonthly', interval: 1, dayOfMonth: 15 },
        '2025-01-15',
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=15',
      ],
      [
        { type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 },
        '2025-01-31',
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1',
      ],
      [
        { type: 'relativeMonthly', interval: 1, daysOfWeek: ['tuesday'], index: 'second' },
        '2025-01-14',
        'RRULE:FREQ=MONTHLY;BYDAY=2TU',
      ],
      [
        { type: 'relativeMonthly', interval: 1, daysOfWeek: ['friday', 'monday'], index: 'last' },
        '2025-01-31',
        'RRULE:FREQ=MONTHLY;BYDAY=MO,FR;BYSETPOS=-1',
      ],
      [
        { type: 'absoluteYearly', interval: 1, month: 7, dayOfMonth: 4 },
        '2025-07-04',
        'RRULE:FREQ=YEARLY;BYMONTH=7;BYMONTHDAY=4',
      ],
      [
        { type: 'absoluteYearly', interval: 1, month: 2, dayOfMonth: 29 },
        '2024-02-29',
        'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1',
      ],
      [
        {
          type: 'relativeYearly',
          interval: 1,
          month: 11,
          daysOfWeek: ['thursday'],
          index: 'fourth',
        },
        '2025-11-27',
        'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH',
      ],
    ];
    for (const [pattern, startDate, rrule] of cases) {
      expect(toRrule(pattern, range(startDate)).rrule).toBe(rrule);
    }
  });

  it('ignores the zero values Graph sends for fields a pattern does not use', () => {
    const pattern = {
      type: 'daily',
      interval: 1,
      month: 0,
      dayOfMonth: 0,
      firstDayOfWeek: 'sunday',
      index: 'first',
    } as const;
    const r = range('2025-01-06', { endDate: '0001-01-01', numberOfOccurrences: 0 });
    expect(toRrule(pattern, r).rrule).toBe('RRULE:FREQ=DAILY');
  });

  it('flags monthly day 29 and 30 as inexact (Outlook places them on shorter months’ last day)', () => {
    const result = toRrule(
      { type: 'absoluteMonthly', interval: 1, dayOfMonth: 30 },
      range('2025-01-30'),
    );
    expect(result).toEqual({ ok: true, rrule: 'RRULE:FREQ=MONTHLY;BYMONTHDAY=30', exact: false });
    expect(toRrule({ type: 'daily', interval: 1 }, range('2025-01-06')).exact).toBe(true);
  });

  it('converts ranges: COUNT, UNTIL at the end date’s last second in zone, all-day UNTIL dates', () => {
    const daily = { type: 'daily', interval: 1 } as const;
    expect(
      toRrule(daily, range('2025-01-06', { type: 'numbered', numberOfOccurrences: 5 })).rrule,
    ).toBe('RRULE:FREQ=DAILY;COUNT=5');
    expect(
      toRrule(daily, range('2025-01-06', { type: 'endDate', endDate: '2025-01-31' })).rrule,
    ).toBe('RRULE:FREQ=DAILY;UNTIL=20250201T045959Z');
    const allDay = { ...NY_9AM, allDay: true, startSecondOfDay: 0 };
    expect(
      toRrule(daily, range('2025-01-06', { type: 'endDate', endDate: '2025-01-31' }), allDay).rrule,
    ).toBe('RRULE:FREQ=DAILY;UNTIL=20250131');
    const floating = { ...NY_9AM, timeZone: null };
    const noZone = { type: 'endDate', startDate: '2025-01-06', endDate: '2025-01-31' } as const;
    expect(toRrule(daily, noZone, floating).rrule).toBe('RRULE:FREQ=DAILY;UNTIL=20250131T235959');
  });

  it('places UNTIL in range.recurrenceTimeZone (IANA or Windows) when it resolves', () => {
    const daily = { type: 'daily', interval: 1 } as const;
    const end = { type: 'endDate', startDate: '2025-01-06', endDate: '2025-01-31' } as const;
    // The series zone says New York; the range says Kolkata (a Windows name): Kolkata wins.
    expect(toRrule(daily, { ...end, recurrenceTimeZone: 'India Standard Time' }).rrule).toBe(
      'RRULE:FREQ=DAILY;UNTIL=20250131T182959Z',
    );
    expect(toRrule(daily, { ...end, recurrenceTimeZone: 'Asia/Kolkata' }).rrule).toBe(
      'RRULE:FREQ=DAILY;UNTIL=20250131T182959Z',
    );
    // Unresolvable: the series zone.
    expect(toRrule(daily, { ...end, recurrenceTimeZone: 'tzone://Microsoft/Custom' }).rrule).toBe(
      'RRULE:FREQ=DAILY;UNTIL=20250201T045959Z',
    );
  });

  it('reads a weekly pattern without firstDayOfWeek as Graph’s default, Sunday', () => {
    expect(
      toRrule({ type: 'weekly', interval: 2, daysOfWeek: ['monday'] }, range('2025-01-06')).rrule,
    ).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;WKST=SU');
  });

  it('refuses malformed patterns and ranges', () => {
    const bad: GraphPatternedRecurrence[] = [
      { pattern: { type: 'weekly', interval: 1, daysOfWeek: [] }, range: range('2025-01-06') },
      { pattern: { type: 'daily', interval: 0 }, range: range('2025-01-06') },
      {
        pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 32 },
        range: range('2025-01-06'),
      },
      {
        pattern: { type: 'absoluteYearly', interval: 1, month: 2, dayOfMonth: 30 },
        range: range('2025-01-06'),
      },
      {
        pattern: { type: 'daily', interval: 1 },
        range: range('2025-01-06', { type: 'numbered', numberOfOccurrences: 0 }),
      },
      {
        pattern: { type: 'daily', interval: 1 },
        range: range('2025-01-06', { type: 'endDate', endDate: 'soon' }),
      },
    ];
    for (const rec of bad) expect(graphToRrule(rec, NY_9AM).ok).toBe(false);
  });
});

describe('rruleToGraph', () => {
  const graph = (rule: string, anchor: Partial<SeriesAnchor> = {}) =>
    rruleToGraph(rule, { ...NY_9AM, ...anchor });

  it('fills days from DTSTART when the rule leaves them out', () => {
    expect(graph('RRULE:FREQ=WEEKLY')).toMatchObject({
      ok: true,
      recurrence: { pattern: { type: 'weekly', daysOfWeek: ['monday'], firstDayOfWeek: 'monday' } },
    });
    expect(graph('FREQ=MONTHLY', { startDate: '2025-01-15' })).toMatchObject({
      ok: true,
      recurrence: { pattern: { type: 'absoluteMonthly', dayOfMonth: 15 } },
    });
    expect(graph('FREQ=YEARLY', { startDate: '2025-07-04' })).toMatchObject({
      ok: true,
      recurrence: { pattern: { type: 'absoluteYearly', month: 7, dayOfMonth: 4 } },
    });
  });

  it('accepts DAILY;BYDAY at interval 1 as a weekly pattern and BYDAY with BYSETPOS', () => {
    expect(graph('FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR')).toMatchObject({
      ok: true,
      recurrence: {
        pattern: {
          type: 'weekly',
          daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        },
      },
    });
    expect(graph('FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2', { startDate: '2025-01-14' })).toMatchObject({
      ok: true,
      recurrence: {
        pattern: { type: 'relativeMonthly', daysOfWeek: ['tuesday'], index: 'second' },
      },
    });
  });

  it('converts UNTIL to an inclusive end date in the series zone', () => {
    // 09:00 NY = 14:00Z. UNTIL at 14:00Z on Jan 31 includes Jan 31; one second earlier does not.
    expect(graph('FREQ=DAILY;UNTIL=20250131T140000Z')).toMatchObject({
      ok: true,
      recurrence: { range: { type: 'endDate', startDate: '2025-01-06', endDate: '2025-01-31' } },
    });
    expect(graph('FREQ=DAILY;UNTIL=20250131T135959Z')).toMatchObject({
      ok: true,
      recurrence: { range: { type: 'endDate', endDate: '2025-01-30' } },
    });
    // Google's UNTIL at 23:59:59 local, written in UTC (next day 04:59:59Z).
    expect(graph('FREQ=DAILY;UNTIL=20250201T045959Z')).toMatchObject({
      ok: true,
      recurrence: { range: { type: 'endDate', endDate: '2025-01-31' } },
    });
    expect(graph('FREQ=DAILY;UNTIL=20250131', { allDay: true, startSecondOfDay: 0 })).toMatchObject(
      {
        ok: true,
        recurrence: { range: { type: 'endDate', endDate: '2025-01-31' } },
      },
    );
    expect(graph('FREQ=DAILY;UNTIL=20250101T000000Z')).toMatchObject({
      ok: true,
      recurrence: { range: { type: 'numbered', numberOfOccurrences: 1 } },
    });
  });

  it('refuses rules outside the Graph subset, with a reason', () => {
    const cases: [string, Partial<SeriesAnchor>, string][] = [
      ['FREQ=HOURLY', {}, 'unsupported_frequency'],
      ['FREQ=DAILY;BYHOUR=9,17', {}, 'unsupported_part'],
      ['FREQ=YEARLY;BYWEEKNO=20', {}, 'unsupported_part'],
      ['FREQ=DAILY;INTERVAL=2;BYDAY=MO', {}, 'unsupported_combination'],
      // BYDAY ordinals are only valid in MONTHLY and YEARLY rules (RFC 5545 3.3.10).
      ['FREQ=WEEKLY;BYDAY=1MO', {}, 'invalid_rule'],
      ['FREQ=MONTHLY;BYMONTHDAY=1,15', { startDate: '2025-01-01' }, 'unsupported_combination'],
      ['FREQ=MONTHLY;BYDAY=1SU,-1SU', { startDate: '2025-01-05' }, 'unsupported_combination'],
      ['FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1,2', {}, 'unsupported_combination'],
      ['FREQ=MONTHLY;BYDAY=5MO', { startDate: '2025-03-31' }, 'unsupported_combination'],
      ['FREQ=MONTHLY;BYMONTHDAY=31', { startDate: '2025-01-31' }, 'month_day_clamp'],
      ['FREQ=MONTHLY;BYMONTHDAY=-3', { startDate: '2025-01-29' }, 'month_day_clamp'],
      ['FREQ=MONTHLY', { startDate: '2025-01-30' }, 'month_day_clamp'],
      ['FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29', { startDate: '2024-02-29' }, 'month_day_clamp'],
      ['FREQ=YEARLY;BYDAY=20MO', {}, 'unsupported_combination'],
      [
        'FREQ=YEARLY;BYMONTH=1,7;BYMONTHDAY=1',
        { startDate: '2025-01-01' },
        'unsupported_combination',
      ],
      [
        'FREQ=MONTHLY;BYMONTH=3;BYMONTHDAY=1',
        { startDate: '2025-03-01' },
        'unsupported_combination',
      ],
      ['FREQ=WEEKLY;BYDAY=TU', {}, 'start_not_in_pattern'],
      ['FREQ=FORTNIGHTLY', {}, 'invalid_rule'],
      ['FREQ=WEEKLY;BYDAY=XX', {}, 'invalid_rule'],
    ];
    for (const [rule, anchor, reason] of cases) {
      expect([rule, graph(rule, anchor)]).toEqual([rule, { ok: false, reason }]);
    }
  });

  it('accepts fixed days 29–31 of months that always have them', () => {
    expect(
      graph('FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=31', { startDate: '2025-12-31' }),
    ).toMatchObject({
      ok: true,
      recurrence: { pattern: { type: 'absoluteYearly', month: 12, dayOfMonth: 31 } },
    });
  });
});

describe('matchesGraphPattern and truncation', () => {
  it('places Outlook month-end days on the last day of shorter months', () => {
    const p: GraphRecurrencePattern = { type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 };
    expect(matchesGraphPattern('2025-02-28', p)).toBe(true);
    expect(matchesGraphPattern('2025-04-30', p)).toBe(true);
    expect(matchesGraphPattern('2025-03-30', p)).toBe(false);
  });

  it('truncates to an inclusive end date, keeping the start and zone', () => {
    const rec: GraphPatternedRecurrence = {
      pattern: { type: 'daily', interval: 1 },
      range: {
        type: 'numbered',
        startDate: '2025-01-06',
        numberOfOccurrences: 30,
        recurrenceTimeZone: 'UTC',
      },
    };
    expect(truncateGraphRecurrence(rec, '2025-01-19')).toEqual({
      pattern: rec.pattern,
      range: {
        type: 'endDate',
        startDate: '2025-01-06',
        endDate: '2025-01-19',
        recurrenceTimeZone: 'UTC',
      },
    });
  });
});

// Generators for the recurrence editor's output: Graph-subset patterns, starts on the pattern
// and ranges. Each canonical pattern converts to RRULE and back unchanged.
const INDEXES: GraphWeekIndex[] = ['first', 'second', 'third', 'fourth', 'last'];
const ZONES = [
  'America/New_York',
  'Europe/London',
  'Australia/Lord_Howe',
  'Asia/Kolkata',
  'Pacific/Apia',
];

function genPattern(r: Random, exactOnly: boolean): GraphRecurrencePattern {
  const interval = r.bool() ? 1 : r.int(2, 6);
  const days = (): GraphDayOfWeek[] => r.subset(GRAPH_DAYS);
  const monthDay = () => (exactOnly ? r.pick([r.int(1, 28), 31]) : r.int(1, 31));
  switch (r.int(0, 5)) {
    case 0:
      return { type: 'daily', interval };
    case 1:
      return { type: 'weekly', interval, daysOfWeek: days(), firstDayOfWeek: r.pick(GRAPH_DAYS) };
    case 2:
      return { type: 'absoluteMonthly', interval, dayOfMonth: monthDay() };
    case 3:
      return { type: 'relativeMonthly', interval, daysOfWeek: days(), index: r.pick(INDEXES) };
    case 4: {
      const month = r.int(1, 12);
      return {
        type: 'absoluteYearly',
        interval,
        month,
        dayOfMonth: r.int(1, daysInMonth(2000, month)),
      };
    }
    default:
      return {
        type: 'relativeYearly',
        interval,
        month: r.int(1, 12),
        daysOfWeek: days(),
        index: r.pick(INDEXES),
      };
  }
}

/** The first date on or after a random day that matches the pattern. */
function genStart(r: Random, pattern: GraphRecurrencePattern): string {
  let date = `${r.int(2000, 2035)}-${String(r.int(1, 12)).padStart(2, '0')}-${String(r.int(1, 28)).padStart(2, '0')}`;
  while (!matchesGraphPattern(date, pattern)) date = addDays(date, 1);
  return date;
}

function genRange(r: Random, startDate: string, zone: string): GraphRecurrenceRange {
  switch (r.int(0, 2)) {
    case 0:
      return { type: 'noEnd', startDate, recurrenceTimeZone: zone };
    case 1:
      return {
        type: 'numbered',
        startDate,
        numberOfOccurrences: r.int(1, 50),
        recurrenceTimeZone: zone,
      };
    default:
      return {
        type: 'endDate',
        startDate,
        endDate: addDays(startDate, r.int(0, 900)),
        recurrenceTimeZone: zone,
      };
  }
}

/** The fields Graph semantics depend on, with defaults filled in. */
function normalize(rec: GraphPatternedRecurrence): GraphPatternedRecurrence {
  const p = rec.pattern;
  const pattern: GraphRecurrencePattern = {
    type: p.type,
    interval: p.interval,
    ...(p.type.endsWith('Yearly') ? { month: p.month } : {}),
    ...(p.type.startsWith('absolute') ? { dayOfMonth: p.dayOfMonth } : {}),
    ...(p.type === 'weekly' || p.type.startsWith('relative')
      ? {
          daysOfWeek: [...(p.daysOfWeek ?? [])].sort(
            (a, b) => GRAPH_DAYS.indexOf(a) - GRAPH_DAYS.indexOf(b),
          ),
        }
      : {}),
    ...(p.type.startsWith('relative') ? { index: p.index ?? 'first' } : {}),
    ...(p.type === 'weekly' ? { firstDayOfWeek: p.firstDayOfWeek ?? 'sunday' } : {}),
  };
  return { pattern, range: rec.range };
}

describe('properties', () => {
  it('every rule the editor produces converts to Graph and back unchanged', () => {
    forAll(0x5eed20, 2000, (r) => {
      const pattern = genPattern(r, true);
      const zone = r.pick(ZONES);
      const allDay = r.bool();
      const startDate = genStart(r, pattern);
      const anchor: SeriesAnchor = {
        allDay,
        startDate,
        startSecondOfDay: allDay ? 0 : r.int(0, 86_399),
        timeZone: zone,
      };
      const rec = { pattern, range: genRange(r, startDate, zone) };
      const forward = graphToRrule(rec, anchor);
      expect(forward.ok && forward.exact).toBe(true);
      if (!forward.ok) return;
      const back = rruleToGraph(forward.rrule, anchor);
      expect(back).toEqual({ ok: true, recurrence: normalize(rec) });
      if (!back.ok) return;
      // And RRULE → Graph → RRULE is the identity on the editor's canonical RRULEs.
      expect(graphToRrule(back.recurrence, anchor)).toEqual(forward);
    });
  });

  it('interval-1 patterns expand (ical.js) to exactly the dates the pattern matches', () => {
    forAll(0x5eed21, 300, (r) => {
      const pattern = { ...genPattern(r, true), interval: 1 };
      const startDate = genStart(r, pattern);
      const anchor: SeriesAnchor = { allDay: true, startDate, startSecondOfDay: 0, timeZone: null };
      const rec = { pattern, range: { type: 'noEnd', startDate } as const };
      const converted = graphToRrule(rec, anchor);
      if (!converted.ok) throw new Error(converted.reason);
      const days = 800;
      const expanded = expandSeries(
        {
          start: { date: startDate },
          end: { date: addDays(startDate, 1) },
          recurrence: [converted.rrule],
        },
        {
          from: new Date(`${startDate}T00:00:00Z`),
          to: new Date(`${addDays(startDate, days)}T00:00:00Z`),
          allDayZone: 'UTC',
        },
      );
      if (!expanded.ok) throw new Error(expanded.reason);
      const expected: string[] = [];
      for (let i = 0; i < days; i += 1) {
        const date = addDays(startDate, i);
        if (matchesGraphPattern(date, pattern)) expected.push(date);
      }
      expect([converted.rrule, expanded.occurrences.map((o) => o.key)]).toEqual([
        converted.rrule,
        expected,
      ]);
    });
  });

  it('UNTIL in any zone round-trips to the same inclusive end date', () => {
    forAll(0x5eed22, 1000, (r) => {
      const zone = r.pick(ZONES);
      const startDate = `${r.int(2000, 2035)}-0${r.int(1, 9)}-1${r.int(0, 9)}`;
      parseDate(startDate);
      const anchor: SeriesAnchor = {
        allDay: false,
        startDate,
        startSecondOfDay: r.int(0, 86_399),
        timeZone: zone,
      };
      const endDate = addDays(startDate, r.int(0, 2000));
      const rec: GraphPatternedRecurrence = {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'endDate', startDate, endDate, recurrenceTimeZone: zone },
      };
      const forward = graphToRrule(rec, anchor);
      if (!forward.ok) throw new Error(forward.reason);
      expect(rruleToGraph(forward.rrule, anchor)).toEqual({ ok: true, recurrence: rec });
    });
  });
});
