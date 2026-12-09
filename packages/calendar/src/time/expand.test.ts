// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  DEADLINE_MS,
  expandSeries,
  type ExpandWindow,
  type Occurrence,
  type SeriesInput,
} from './expand.ts';
import { RFC5545_EXAMPLES } from './fixtures/rfc5545.ts';
import { formatLocal, parseDate, parseLocal } from './local.ts';
import { forAll } from './prng.test-helper.ts';
import { referenceExpand } from './reference.test-helper.ts';
import { instantToZoned, resolveZoned, zonedToInstant } from './zoned.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const NY = 'America/New_York';

function timed(zone: string, start: string, minutes: number, recurrence: string[]): SeriesInput {
  const s = zonedToInstant(parseLocal(start), zone);
  return {
    start: { instant: s.toISOString(), timeZone: zone },
    end: { instant: new Date(s.getTime() + minutes * 60_000).toISOString(), timeZone: zone },
    recurrence,
  };
}

function windowIn(zone: string, from: string, to: string): ExpandWindow {
  return {
    from: zonedToInstant(parseDate(from), zone),
    to: zonedToInstant(parseDate(to), zone),
  };
}

function walls(occurrences: readonly Occurrence[], zone: string): string[] {
  return occurrences.map((o) =>
    o.kind === 'timed' ? formatLocal(instantToZoned(o.start, zone)).slice(0, 16) : o.start,
  );
}

function ok(result: ReturnType<typeof expandSeries>): readonly Occurrence[] {
  if (!result.ok) throw new Error(`Expected an expansion, got ${result.reason}`);
  return result.occurrences;
}

describe('RFC 5545 examples (America/New_York)', () => {
  it.each(RFC5545_EXAMPLES.map((e) => [e.name, e] as const))('%s', (_name, example) => {
    const series = timed(NY, example.dtstart, 60, [...example.lines]);
    const got = walls(ok(expandSeries(series, windowIn(NY, ...example.window))), NY);
    if (example.expected) expect(got).toEqual(example.expected);
    if (example.total !== undefined) expect(got).toHaveLength(example.total);
    if (example.first) expect(got.slice(0, example.first.length)).toEqual(example.first);
    if (example.last) expect(got.at(-1)).toBe(example.last);
  });

  it('keeps 09:00 across the 1997 fall-back (instants move by an hour)', () => {
    const series = timed(NY, '1997-10-24T09:00', 60, ['RRULE:FREQ=DAILY;COUNT=4']);
    const got = ok(expandSeries(series, windowIn(NY, '1997-10-01', '1997-11-01')));
    expect(got.map((o) => (o.kind === 'timed' ? o.start.toISOString() : ''))).toEqual([
      '1997-10-24T13:00:00.000Z',
      '1997-10-25T13:00:00.000Z',
      '1997-10-26T14:00:00.000Z',
      '1997-10-27T14:00:00.000Z',
    ]);
  });
});

describe('DST corpora', () => {
  it('New York: a daily 02:30 meeting happens at 03:30 on the spring-forward day', () => {
    const series = timed(NY, '2025-03-07T02:30', 30, ['RRULE:FREQ=DAILY;COUNT=4']);
    const got = ok(expandSeries(series, windowIn(NY, '2025-03-01', '2025-04-01')));
    expect(walls(got, NY)).toEqual([
      '2025-03-07T02:30',
      '2025-03-08T02:30',
      '2025-03-09T03:30',
      '2025-03-10T02:30',
    ]);
    // Durations stay exact: 30 minutes even on the transition day.
    expect(got.map((o) => (o.kind === 'timed' ? o.end.getTime() - o.start.getTime() : 0))).toEqual([
      1_800_000, 1_800_000, 1_800_000, 1_800_000,
    ]);
  });

  it('New York: a daily 01:30 meeting takes the first 01:30 on the fall-back day', () => {
    const series = timed(NY, '2025-11-01T01:30', 30, ['RRULE:FREQ=DAILY;COUNT=3']);
    const got = ok(expandSeries(series, windowIn(NY, '2025-10-01', '2025-12-01')));
    expect(got.map((o) => (o.kind === 'timed' ? o.start.toISOString() : ''))).toEqual([
      '2025-11-01T05:30:00.000Z',
      '2025-11-02T05:30:00.000Z',
      '2025-11-03T06:30:00.000Z',
    ]);
  });

  it('London: a weekly 09:00 stays at 09:00 through both changes', () => {
    const zone = 'Europe/London';
    const series = timed(zone, '2025-03-24T09:00', 60, ['RRULE:FREQ=WEEKLY;BYDAY=MO']);
    const got = ok(expandSeries(series, windowIn(zone, '2025-03-20', '2025-11-05')));
    expect(walls(got, zone).every((w) => w.endsWith('T09:00'))).toBe(true);
    const keys = got.map((o) => o.key);
    expect(keys[0]).toBe('2025-03-24T09:00:00.000Z');
    expect(keys[1]).toBe('2025-03-31T08:00:00.000Z');
    expect(keys.at(-1)).toBe('2025-11-03T09:00:00.000Z');
  });

  it('Lord Howe: 02:15 falls in the 30-minute gap and moves to 02:45', () => {
    const zone = 'Australia/Lord_Howe';
    const series = timed(zone, '2025-10-04T02:15', 15, ['RRULE:FREQ=DAILY;COUNT=3']);
    const got = ok(expandSeries(series, windowIn(zone, '2025-10-01', '2025-10-10')));
    expect(walls(got, zone)).toEqual(['2025-10-04T02:15', '2025-10-05T02:45', '2025-10-06T02:15']);
  });

  it('Lord Howe: 01:45 on the fall-back day is the first (+11) reading', () => {
    const zone = 'Australia/Lord_Howe';
    const series = timed(zone, '2025-04-05T01:45', 15, ['RRULE:FREQ=DAILY;COUNT=2']);
    const got = ok(expandSeries(series, windowIn(zone, '2025-04-01', '2025-04-10')));
    expect(got[1]?.kind === 'timed' && got[1].start.toISOString()).toBe('2025-04-05T14:45:00.000Z');
  });

  it('Kolkata: half-hour offset, no DST', () => {
    const zone = 'Asia/Kolkata';
    const series = timed(zone, '2025-03-08T09:00', 60, ['RRULE:FREQ=WEEKLY;COUNT=3']);
    const got = ok(expandSeries(series, windowIn(zone, '2025-03-01', '2025-04-01')));
    expect(got.map((o) => (o.kind === 'timed' ? o.start.toISOString() : ''))).toEqual([
      '2025-03-08T03:30:00.000Z',
      '2025-03-15T03:30:00.000Z',
      '2025-03-22T03:30:00.000Z',
    ]);
  });

  it('Apia 2011: the skipped day folds into the next one (one occurrence, never two)', () => {
    const zone = 'Pacific/Apia';
    const series = timed(zone, '2011-12-28T12:00', 60, ['RRULE:FREQ=DAILY;COUNT=5']);
    const got = ok(expandSeries(series, windowIn(zone, '2011-12-25', '2012-01-05')));
    expect(got.map((o) => (o.kind === 'timed' ? o.start.toISOString() : ''))).toEqual([
      '2011-12-28T22:00:00.000Z',
      '2011-12-29T22:00:00.000Z',
      '2011-12-30T22:00:00.000Z',
      '2011-12-31T22:00:00.000Z',
    ]);
    expect(walls(got, zone)).toEqual([
      '2011-12-28T12:00',
      '2011-12-29T12:00',
      '2011-12-31T12:00',
      '2012-01-01T12:00',
    ]);
  });

  it('Apia 2011: a weekly Friday 10:00 meeting lands on Saturday 10:00 the week Friday vanished', () => {
    const zone = 'Pacific/Apia';
    const series = timed(zone, '2011-12-23T10:00', 60, ['RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=3']);
    const got = ok(expandSeries(series, windowIn(zone, '2011-12-20', '2012-01-10')));
    expect(walls(got, zone)).toEqual(['2011-12-23T10:00', '2011-12-31T10:00', '2012-01-06T10:00']);
  });
});

describe('COUNT and UNTIL in zone', () => {
  it('compares a UTC UNTIL with wall-clock starts in the event zone (Kolkata)', () => {
    const zone = 'Asia/Kolkata';
    const at = (until: string) =>
      walls(
        ok(
          expandSeries(
            timed(zone, '2025-01-01T09:00', 30, [`RRULE:FREQ=DAILY;UNTIL=${until}`]),
            windowIn(zone, '2024-12-01', '2025-02-01'),
          ),
        ),
        zone,
      ).at(-1);
    expect(at('20250105T033000Z')).toBe('2025-01-05T09:00');
    expect(at('20250105T032959Z')).toBe('2025-01-04T09:00');
  });

  it('reads a date-only UNTIL on a timed series as the whole local day', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-01T21:00', 30, ['RRULE:FREQ=DAILY;UNTIL=20250103']),
        windowIn(NY, '2024-12-01', '2025-02-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-01T21:00', '2025-01-02T21:00', '2025-01-03T21:00']);
  });

  it('counts DTSTART toward COUNT even when it does not match the rule', () => {
    // 2025-01-01 is a Wednesday; the rule picks Mondays.
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-01T09:00', 30, ['RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3']),
        windowIn(NY, '2024-12-01', '2025-03-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-01T09:00', '2025-01-06T09:00', '2025-01-13T09:00']);
  });

  it('counts excluded occurrences toward COUNT', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-01T09:00', 30, [
          'RRULE:FREQ=DAILY;COUNT=3',
          'EXDATE;TZID=America/New_York:20250102T090000',
        ]),
        windowIn(NY, '2024-12-01', '2025-03-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-01T09:00', '2025-01-03T09:00']);
  });

  it('applies COUNT across a window that starts after the series', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-01T09:00', 30, ['RRULE:FREQ=DAILY;COUNT=40']),
        windowIn(NY, '2025-02-05', '2025-03-01'),
      ),
    );
    expect(walls(got, NY)).toEqual([
      '2025-02-05T09:00',
      '2025-02-06T09:00',
      '2025-02-07T09:00',
      '2025-02-08T09:00',
      '2025-02-09T09:00',
    ]);
  });
});

describe('UNTIL edge cases', () => {
  it('compares a UTC UNTIL in the second pass of a fall-back hour by instant', () => {
    // Daily at 01:45 New York; UNTIL 06:30Z reads 01:30 EST (the second pass). The Nov 2
    // occurrence is the first-pass 01:45 EDT (05:45Z), before UNTIL, so it is included although
    // its wall-clock time is later than UNTIL's.
    const got = ok(
      expandSeries(
        timed(NY, '2025-11-01T01:45', 5, ['RRULE:FREQ=DAILY;UNTIL=20251102T063000Z']),
        windowIn(NY, '2025-10-30', '2025-11-05'),
      ),
    );
    expect(got.map((o) => o.key)).toEqual(['2025-11-01T05:45:00.000Z', '2025-11-02T05:45:00.000Z']);
  });

  it('reads a UTC date-time UNTIL on an all-day series in the viewer’s zone', () => {
    // A client at UTC+10 ends the series on Jan 5 local: midnight there is 14:00Z on Jan 4.
    const allDay: SeriesInput = {
      start: { date: '2025-01-01' },
      end: { date: '2025-01-02' },
      recurrence: ['RRULE:FREQ=DAILY;UNTIL=20250104T140000Z'],
    };
    const window = { from: new Date('2024-12-25T00:00:00Z'), to: new Date('2025-01-20T00:00:00Z') };
    const inSydney = ok(expandSeries(allDay, { ...window, allDayZone: 'Australia/Sydney' }));
    expect(inSydney.map((o) => o.key).at(-1)).toBe('2025-01-05');
    const inUtc = ok(expandSeries(allDay, { ...window, allDayZone: 'UTC' }));
    expect(inUtc.map((o) => o.key).at(-1)).toBe('2025-01-04');
  });
});

describe('EXDATE and RDATE forms', () => {
  it('resolves Windows TZIDs on EXDATE through the CLDR table', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-06T09:00', 30, [
          'RRULE:FREQ=DAILY;COUNT=3',
          'EXDATE;TZID=Eastern Standard Time:20250107T090000',
        ]),
        windowIn(NY, '2025-01-01', '2025-02-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-06T09:00', '2025-01-08T09:00']);
  });

  it('matches UTC, TZID and other-zone EXDATEs by instant', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-06T09:00', 30, [
          'RRULE:FREQ=DAILY;COUNT=5',
          'EXDATE:20250107T140000Z',
          'EXDATE;TZID=Europe/London:20250108T140000',
          'EXDATE;TZID=America/New_York:20250109T090000',
        ]),
        windowIn(NY, '2025-01-01', '2025-02-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-06T09:00', '2025-01-10T09:00']);
  });

  it('removes a whole local day for a date-only EXDATE on a timed series', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-06T09:00', 30, [
          'RRULE:FREQ=DAILY;COUNT=3',
          'EXDATE;VALUE=DATE:20250107',
        ]),
        windowIn(NY, '2025-01-01', '2025-02-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-06T09:00', '2025-01-08T09:00']);
  });

  it('gives a period RDATE its own duration', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-06T09:00', 30, [
          'RRULE:FREQ=DAILY;COUNT=1',
          'RDATE;VALUE=PERIOD:20250110T150000Z/PT2H',
        ]),
        windowIn(NY, '2025-01-01', '2025-02-01'),
      ),
    );
    expect(got.map((o) => (o.kind === 'timed' ? o.end.getTime() - o.start.getTime() : 0))).toEqual([
      1_800_000, 7_200_000,
    ]);
  });

  it('supports EXRULE', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-06T09:00', 30, [
          'RRULE:FREQ=DAILY;COUNT=7',
          'EXRULE:FREQ=WEEKLY;BYDAY=SA,SU',
        ]),
        windowIn(NY, '2025-01-01', '2025-02-01'),
      ),
    );
    expect(got).toHaveLength(5);
  });

  it('treats a series without RRULE as DTSTART plus its RDATEs', () => {
    const got = ok(
      expandSeries(
        timed(NY, '2025-01-06T09:00', 30, ['RDATE;TZID=America/New_York:20250108T100000']),
        windowIn(NY, '2025-01-01', '2025-02-01'),
      ),
    );
    expect(walls(got, NY)).toEqual(['2025-01-06T09:00', '2025-01-08T10:00']);
  });
});

describe('all-day series', () => {
  const allDay = (start: string, end: string, recurrence: string[]): SeriesInput => ({
    start: { date: start },
    end: { date: end },
    recurrence,
  });

  it('expands as dates, never shifted by a zone', () => {
    const got = ok(
      expandSeries(allDay('2025-03-08', '2025-03-09', ['RRULE:FREQ=DAILY;COUNT=3']), {
        from: new Date('2025-03-01T00:00:00Z'),
        to: new Date('2025-04-01T00:00:00Z'),
      }),
    );
    expect(got).toEqual([
      { kind: 'date', key: '2025-03-08', start: '2025-03-08', end: '2025-03-09' },
      { kind: 'date', key: '2025-03-09', start: '2025-03-09', end: '2025-03-10' },
      { kind: 'date', key: '2025-03-10', start: '2025-03-10', end: '2025-03-11' },
    ]);
  });

  it('keeps multi-day spans and yearly birthdays on Feb 29 only in leap years', () => {
    const got = ok(
      expandSeries(allDay('2024-02-29', '2024-03-01', ['RRULE:FREQ=YEARLY']), {
        from: new Date('2024-01-01T00:00:00Z'),
        to: new Date('2029-01-01T00:00:00Z'),
      }),
    );
    expect(got.map((o) => o.start)).toEqual(['2024-02-29', '2028-02-29']);
    const span = ok(
      expandSeries(allDay('2025-01-06', '2025-01-08', ['RRULE:FREQ=WEEKLY;COUNT=2']), {
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-02-01T00:00:00Z'),
      }),
    );
    expect(span.map((o) => [o.start, o.end])).toEqual([
      ['2025-01-06', '2025-01-08'],
      ['2025-01-13', '2025-01-15'],
    ]);
  });

  it('reads UNTIL by its date and applies date EXDATEs', () => {
    const got = ok(
      expandSeries(
        allDay('2025-01-01', '2025-01-02', [
          'RRULE:FREQ=DAILY;UNTIL=20250105T000000Z',
          'EXDATE;VALUE=DATE:20250103',
        ]),
        { from: new Date('2025-01-01T00:00:00Z'), to: new Date('2025-02-01T00:00:00Z') },
      ),
    );
    expect(got.map((o) => o.start)).toEqual([
      '2025-01-01',
      '2025-01-02',
      '2025-01-04',
      '2025-01-05',
    ]);
  });

  it('places dates in allDayZone for the overlap test, or in any zone without one', () => {
    const series = allDay('2025-01-01', '2025-01-02', ['RRULE:FREQ=DAILY;COUNT=5']);
    // 2025-01-03T00:00Z to 2025-01-04T00:00Z.
    const window = { from: new Date('2025-01-03T00:00:00Z'), to: new Date('2025-01-04T00:00:00Z') };
    expect(ok(expandSeries(series, window)).map((o) => o.start)).toEqual([
      '2025-01-02',
      '2025-01-03',
      '2025-01-04',
    ]);
    expect(ok(expandSeries(series, { ...window, allDayZone: 'UTC' })).map((o) => o.start)).toEqual([
      '2025-01-03',
    ]);
    expect(
      ok(expandSeries(series, { ...window, allDayZone: 'Asia/Kolkata' })).map((o) => o.start),
    ).toEqual(['2025-01-03', '2025-01-04']);
  });

  it('keeps all-day dates through Apia’s skipped day (dates, not instants)', () => {
    const got = ok(
      expandSeries(allDay('2011-12-28', '2011-12-29', ['RRULE:FREQ=DAILY;COUNT=5']), {
        from: new Date('2011-12-20T00:00:00Z'),
        to: new Date('2012-01-10T00:00:00Z'),
      }),
    );
    expect(got.map((o) => o.start)).toEqual([
      '2011-12-28',
      '2011-12-29',
      '2011-12-30',
      '2011-12-31',
      '2012-01-01',
    ]);
  });
});

describe('failures and caps', () => {
  it('reports an unreadable rule with the first instance', () => {
    const series = timed(NY, '2025-01-01T09:00', 30, ['RRULE:FREQ=FORTNIGHTLY']);
    const result = expandSeries(series, windowIn(NY, '2025-01-01', '2025-02-01'));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBe('invalid_recurrence');
    expect(!result.ok && result.first.key).toBe('2025-01-01T14:00:00.000Z');
    const bad = expandSeries(
      timed(NY, '2025-01-01T09:00', 30, ['RRULE:FREQ=DAILY;BYDAY=XX']),
      windowIn(NY, '2025-01-01', '2025-02-01'),
    );
    expect(!bad.ok && bad.reason).toBe('invalid_recurrence');
    const junk = expandSeries(
      timed(NY, '2025-01-01T09:00', 30, ['DESCRIPTION:hello']),
      windowIn(NY, '2025-01-01', '2025-02-01'),
    );
    expect(!junk.ok && junk.reason).toBe('invalid_recurrence');
  });

  it('refuses timed series without a known zone', () => {
    const series: SeriesInput = {
      start: { instant: '2025-01-01T14:00:00Z', timeZone: null },
      end: { instant: '2025-01-01T15:00:00Z', timeZone: null },
      recurrence: ['RRULE:FREQ=DAILY'],
    };
    const result = expandSeries(series, windowIn(NY, '2025-01-01', '2025-02-01'));
    expect(!result.ok && result.reason).toBe('no_time_zone');
    const unknown = expandSeries(
      { ...series, start: { instant: '2025-01-01T14:00:00Z', timeZone: 'Eastern Standard Time' } },
      windowIn(NY, '2025-01-01', '2025-02-01'),
    );
    expect(!unknown.ok && unknown.reason).toBe('no_time_zone');
  });

  it('refuses mixed all-day and timed start and end', () => {
    const result = expandSeries(
      { start: { date: '2025-01-01' }, end: { instant: '2025-01-02T00:00:00Z' }, recurrence: [] },
      windowIn(NY, '2025-01-01', '2025-02-01'),
    );
    expect(!result.ok && result.reason).toBe('start_end_mismatch');
  });

  it('stops at the iteration cap when a rule cannot reach the window', () => {
    // COUNT counts from DTSTART, so these cannot fast-forward: ~219,000 hours and ~118,000 days.
    // The cap must decide, not the wall-clock deadline (a slow machine reaches that first).
    const deadlineMs = DEADLINE_MS * TIMING_SCALE;
    const hourly = expandSeries(
      timed(NY, '2000-01-01T09:00', 1, ['RRULE:FREQ=HOURLY;COUNT=10000000']),
      windowIn(NY, '2025-01-01', '2025-01-08'),
      { deadlineMs },
    );
    expect(!hourly.ok && hourly.reason).toBe('iteration_cap');
    expect(!hourly.ok && hourly.cacheable).toBe(true);
    expect(!hourly.ok && hourly.first.key).toBe('2000-01-01T14:00:00.000Z');
    const old = expandSeries(
      timed(NY, '1700-01-01T09:00', 30, [
        'RRULE:FREQ=DAILY;BYMONTH=1,2,3,4,5,6,7,8,9,10,11,12;COUNT=10000000',
      ]),
      windowIn(NY, '2025-01-01', '2025-01-08'),
      { deadlineMs },
    );
    expect(!old.ok && old.reason).toBe('iteration_cap');
    const tight = expandSeries(
      timed(NY, '2025-01-01T09:00', 30, ['RRULE:FREQ=DAILY']),
      windowIn(NY, '2025-03-01', '2025-03-08'),
      { maxIterations: 10 },
    );
    expect(!tight.ok && tight.reason).toBe('iteration_cap');
  });

  it('fast-forwards old open-ended series by whole periods, matching the reference', () => {
    const cases: [string, string][] = [
      ['FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR', '1970-01-05T09:00'],
      ['FREQ=DAILY;BYMONTH=2', '1900-02-01T09:00'],
      ['FREQ=HOURLY', '2020-01-01T00:30'],
      ['FREQ=MONTHLY;BYDAY=2TU', '1950-01-10T09:00'],
      ['FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=-1', '1960-01-31T09:00'],
      ['FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '1900-11-22T09:00'],
      ['FREQ=YEARLY;INTERVAL=4;BYMONTH=7;BYMONTHDAY=4', '1904-07-04T09:00'],
      ['FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,SA;WKST=SU', '1955-03-01T09:00'],
    ];
    const window = { from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') };
    for (const [rule, start] of cases) {
      const wall = parseLocal(start);
      const result = expandSeries(
        {
          start: { instant: zonedToInstant(wall, 'UTC'), timeZone: 'UTC' },
          end: {
            instant: new Date(zonedToInstant(wall, 'UTC').getTime() + 60_000),
            timeZone: 'UTC',
          },
          recurrence: [`RRULE:${rule}`],
        },
        window,
        // A small budget proves iteration starts near the window, not at DTSTART.
        { maxIterations: 20_000 },
      );
      if (!result.ok) throw new Error(`${rule}: ${result.reason}`);
      const reference = referenceExpand(rule, wall, window.from.getTime(), window.to.getTime()).map(
        (naive) => new Date(naive).toISOString(),
      );
      expect([rule, result.occurrences.map((o) => o.key)]).toEqual([rule, reference]);
    }
  });

  it('flags a deadline failure as not cacheable', () => {
    const result = expandSeries(
      timed(NY, '1700-01-01T09:00', 30, ['RRULE:FREQ=DAILY;BYMONTH=6;COUNT=10000000']),
      windowIn(NY, '2025-01-01', '2025-01-08'),
      { deadlineMs: 0, maxIterations: Number.MAX_SAFE_INTEGER },
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && [result.reason, result.cacheable]).toEqual(['iteration_cap', false]);
  });

  it('fast-forwards plain daily and weekly rules instead of iterating from DTSTART', () => {
    const daily = ok(
      expandSeries(
        timed(NY, '1700-01-01T09:00', 30, ['RRULE:FREQ=DAILY;INTERVAL=3']),
        windowIn(NY, '2025-01-01', '2025-01-08'),
        { maxIterations: 50 },
      ),
    );
    // 1700-01-01 + 3k days; the window holds 2 or 3 of them, all at 09:00.
    expect(daily.length).toBeGreaterThanOrEqual(2);
    expect(walls(daily, NY).every((w) => w.endsWith('T09:00'))).toBe(true);
    const weekly = ok(
      expandSeries(
        timed(NY, '1900-01-01T09:00', 30, ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH;WKST=SU']),
        windowIn(NY, '2025-01-01', '2025-02-01'),
        { maxIterations: 50 },
      ),
    );
    expect(weekly.length).toBeGreaterThan(0);
  });
});

const ZONES = [
  'America/New_York',
  'Europe/London',
  'Australia/Lord_Howe',
  'Asia/Kolkata',
  'Pacific/Apia',
];
const RULES = [
  'RRULE:FREQ=DAILY',
  'RRULE:FREQ=DAILY;INTERVAL=2',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
  'RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,SA;WKST=SU',
  'RRULE:FREQ=MONTHLY;BYDAY=2TU',
  'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
];

describe('expansion properties', () => {
  it('every occurrence keeps DTSTART’s wall-clock time, or the gap-shifted one', () => {
    forAll(0x5eed10, 150, (r) => {
      const zone = r.pick(ZONES);
      const rule = r.pick(RULES);
      const startDay = `20${r.int(10, 30)}-0${r.int(1, 9)}-${String(r.int(1, 28)).padStart(2, '0')}`;
      const time = `${String(r.int(0, 23)).padStart(2, '0')}:${r.pick(['00', '15', '30', '45'])}`;
      const series = timed(zone, `${startDay}T${time}`, 45, [rule]);
      const first = series.start as { instant: string };
      const from = new Date(new Date(first.instant).getTime() + r.int(0, 2000) * 86_400_000);
      const window = { from, to: new Date(from.getTime() + 120 * 86_400_000) };
      for (const o of ok(expandSeries(series, window))) {
        if (o.kind !== 'timed') throw new Error('Expected timed');
        const wall = formatLocal(instantToZoned(o.start, zone)).slice(11, 16);
        if (wall !== time) {
          // Only a gap moves it; then the stated wall-clock time on that date is a gap time.
          const day = formatLocal(instantToZoned(o.start, zone)).slice(0, 10);
          const intended = resolveZoned(parseLocal(`${day}T${time}`), zone);
          const previousDay = resolveZoned(
            parseLocal(
              `${formatLocal(instantToZoned(o.start.getTime() - 86_400_000, zone)).slice(0, 10)}T${time}`,
            ),
            zone,
          );
          expect([intended.status, previousDay.status]).toContain('gap');
        }
        expect(o.end.getTime() - o.start.getTime()).toBe(45 * 60_000);
      }
    });
  });

  it('a window’s expansion equals the matching slice of a larger window’s expansion', () => {
    forAll(0x5eed11, 120, (r) => {
      const zone = r.pick(ZONES);
      const rule = r.pick(RULES);
      const year = 2000 + r.int(0, 20);
      const hour = String(r.int(6, 20)).padStart(2, '0');
      const series = timed(zone, `${year}-0${r.int(1, 9)}-1${r.int(0, 9)}T${hour}:00`, 60, [rule]);
      const anchor = new Date((series.start as { instant: string }).instant).getTime();
      const from = new Date(anchor + r.int(30, 3000) * 86_400_000);
      const small = { from, to: new Date(from.getTime() + r.int(1, 60) * 86_400_000) };
      const big = { from: new Date(from.getTime() - r.int(1, 400) * 86_400_000), to: small.to };
      const a = ok(expandSeries(series, small)).map((o) => o.key);
      const b = ok(expandSeries(series, big))
        .filter((o) => o.kind === 'timed' && o.end > small.from && o.start < small.to)
        .map((o) => o.key);
      expect(a).toEqual(b);
    });
  });
});
