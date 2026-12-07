// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { expandSeries, originalStartKey, type EventTimeLike, type SeriesInput } from './expand.ts';
import { overlayExceptions } from './overlay.ts';
import { forAll } from './prng.test-helper.ts';
import { splitSeries, type SplitInput } from './split.ts';
import { fromNaiveMs } from './local.ts';
import { naiveInZone, zonedToInstant } from './zoned.ts';

const NY = 'America/New_York';
const at = (iso: string): EventTimeLike => ({ instant: iso, timeZone: NY });

// Daily 09:00–09:30 New York from Mon 2025-03-03 (14:00Z), across the Mar 9 DST change.
const BASE = {
  start: at('2025-03-03T14:00:00Z'),
  end: at('2025-03-03T14:30:00Z'),
};

function split<T = string>(
  input: Partial<SplitInput<T>> & Pick<SplitInput<T>, 'recurrence' | 'splitAt'>,
) {
  return splitSeries<T>({ ...BASE, exceptions: [], cancelled: [], ...input });
}

function expectSplit<T>(result: ReturnType<typeof splitSeries<T>>) {
  if (result.kind !== 'split') throw new Error(`Expected a split, got ${JSON.stringify(result)}`);
  return result;
}

describe('splitSeries: review regressions', () => {
  const keysOf = (rec: SeriesInput) => {
    const e = expandSeries(rec, {
      from: new Date('2026-01-01T00:00:00Z'),
      to: new Date('2027-01-01T00:00:00Z'),
    });
    if (!e.ok) throw new Error(e.reason);
    return e.occurrences.map((o) => o.key);
  };

  it('moves BYDAY with the edit: Monday series continued on Tuesdays', () => {
    // Weekly Monday 09:00 from 2026-01-05; "this and following" from Mon Feb 2 moved to Tue
    // Feb 3 10:00.
    const result = expectSplit(
      splitSeries({
        start: at('2026-01-05T14:00:00Z'),
        end: at('2026-01-05T15:00:00Z'),
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10'],
        splitAt: at('2026-02-02T14:00:00Z'),
        newStart: at('2026-02-03T15:00:00Z'),
        exceptions: [{ originalStart: at('2026-02-16T14:00:00Z'), value: 'x' }],
        cancelled: [at('2026-02-23T14:00:00Z')],
      }),
    );
    expect(result.newRecurrence).toEqual([
      'RRULE:FREQ=WEEKLY;BYDAY=TU;WKST=TU;COUNT=6',
      'EXDATE;TZID=America/New_York:20260224T100000',
    ]);
    const occurrences = keysOf({
      start: result.newSeriesStart,
      end: at('2026-02-03T16:00:00Z'),
      recurrence: [...result.newRecurrence],
    });
    // Tuesdays, Feb 24 cancelled, across the DST change (10:00 EST then EDT).
    expect(occurrences).toEqual([
      '2026-02-03T15:00:00.000Z',
      '2026-02-10T15:00:00.000Z',
      '2026-02-17T15:00:00.000Z',
      '2026-03-03T15:00:00.000Z',
      '2026-03-10T14:00:00.000Z',
    ]);
    // The carried exception and the EXDATE land on real occurrences of the new series.
    expect(occurrences).toContain(originalStartKey(result.carried[0]!.originalStart));
    expect(result.cancelledOnNewSeries).toEqual([
      { instant: new Date('2026-02-24T15:00:00.000Z'), timeZone: NY },
    ]);
  });

  it('keeps biweekly weeks when the days move (WKST moves too)', () => {
    const result = expectSplit(
      splitSeries({
        start: at('2026-01-03T14:00:00Z'),
        end: at('2026-01-03T15:00:00Z'),
        recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU;WKST=MO'],
        splitAt: at('2026-01-17T14:00:00Z'),
        newStart: at('2026-01-18T14:00:00Z'),
        exceptions: [],
        cancelled: [],
      }),
    );
    expect(result.newRecurrence).toEqual(['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=TU']);
    expect(
      keysOf({
        start: result.newSeriesStart,
        end: at('2026-01-18T15:00:00Z'),
        recurrence: [...result.newRecurrence],
      }).slice(0, 4),
    ).toEqual([
      '2026-01-18T14:00:00.000Z',
      '2026-01-19T14:00:00.000Z',
      '2026-02-01T14:00:00.000Z',
      '2026-02-02T14:00:00.000Z',
    ]);
  });

  it('moves BYMONTHDAY with the edit when it stays inside 1–28', () => {
    const result = expectSplit(
      split({
        recurrence: ['RRULE:FREQ=MONTHLY;BYMONTHDAY=3'],
        splitAt: at('2025-04-03T13:00:00Z'),
        newStart: at('2025-04-05T13:00:00Z'),
      }),
    );
    expect(result.newRecurrence).toEqual(['RRULE:FREQ=MONTHLY;BYMONTHDAY=5']);
  });

  it('asks for the edited rule when the day parts cannot follow the move', () => {
    for (const rule of [
      'RRULE:FREQ=MONTHLY;BYDAY=1MO',
      'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
      'RRULE:FREQ=MONTHLY;BYMONTHDAY=27',
    ]) {
      const start = at('2025-03-03T14:00:00Z');
      const expanded = expandSeries(
        { start, end: at('2025-03-03T15:00:00Z'), recurrence: [rule] },
        { from: new Date('2025-04-01T00:00:00Z'), to: new Date('2025-06-01T00:00:00Z') },
      );
      if (!expanded.ok) throw new Error(expanded.reason);
      const second = expanded.occurrences[1];
      if (second?.kind !== 'timed') throw new Error('expected a timed occurrence');
      const result = splitSeries({
        start,
        end: at('2025-03-03T15:00:00Z'),
        recurrence: [rule],
        splitAt: { instant: second.start, timeZone: NY },
        newStart: { instant: new Date(second.start.getTime() + 2 * 86_400_000), timeZone: NY },
        exceptions: [],
        cancelled: [],
      });
      expect([rule, result]).toEqual([rule, { kind: 'error', reason: 'rule_needs_rewrite' }]);
    }
  });

  it('asks for the edited rule when a DTSTART-derived month day leaves 1–28', () => {
    // Monthly from Jan 31 (skips short months); split Mar 31 moved to Mar 30.
    expect(
      splitSeries({
        start: at('2025-01-31T14:00:00Z'),
        end: at('2025-01-31T15:00:00Z'),
        recurrence: ['RRULE:FREQ=MONTHLY'],
        splitAt: at('2025-03-31T13:00:00Z'),
        newStart: at('2025-03-30T13:00:00Z'),
        exceptions: [],
        cancelled: [],
      }),
    ).toEqual({ kind: 'error', reason: 'rule_needs_rewrite' });
    // Yearly from Feb 29 2024; split Feb 29 2028 moved to Feb 28.
    expect(
      splitSeries({
        start: { date: '2024-02-29' },
        end: { date: '2024-03-01' },
        recurrence: ['RRULE:FREQ=YEARLY'],
        splitAt: { date: '2028-02-29' },
        newStart: { date: '2028-02-28' },
        exceptions: [],
        cancelled: [],
      }),
    ).toEqual({ kind: 'error', reason: 'rule_needs_rewrite' });
  });

  it('lets a DTSTART-derived month day inside 1–28 move with the new DTSTART', () => {
    const result = expectSplit(
      splitSeries({
        start: at('2025-01-15T14:00:00Z'),
        end: at('2025-01-15T15:00:00Z'),
        recurrence: ['RRULE:FREQ=MONTHLY'],
        splitAt: at('2025-03-15T13:00:00Z'),
        newStart: at('2025-03-16T13:00:00Z'),
        exceptions: [],
        cancelled: [],
      }),
    );
    expect(result.newRecurrence).toEqual(['RRULE:FREQ=MONTHLY']);
    expect(result.newSeriesStart).toEqual(at('2025-03-16T13:00:00Z'));
  });

  it('re-anchors the new series on the next rule occurrence after an RDATE split', () => {
    // Weekly Monday from 2026-01-05 plus an RDATE on Wed Jan 7; split at the RDATE.
    const result = expectSplit(
      splitSeries({
        start: at('2026-01-05T14:00:00Z'),
        end: at('2026-01-05T15:00:00Z'),
        recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4', 'RDATE;TZID=America/New_York:20260107T090000'],
        splitAt: at('2026-01-07T14:00:00Z'),
        exceptions: [],
        cancelled: [],
      }),
    );
    expect(result.newSeriesStart).toEqual({
      instant: new Date('2026-01-12T14:00:00.000Z'),
      timeZone: NY,
    });
    expect(result.newRecurrence).toEqual([
      'RRULE:FREQ=WEEKLY;COUNT=3',
      'RDATE;TZID=America/New_York:20260107T090000',
    ]);
    expect(
      keysOf({
        start: result.newSeriesStart,
        end: at('2026-01-12T15:00:00Z'),
        recurrence: [...result.newRecurrence],
      }),
    ).toEqual([
      '2026-01-07T14:00:00.000Z',
      '2026-01-12T14:00:00.000Z',
      '2026-01-19T14:00:00.000Z',
      '2026-01-26T14:00:00.000Z',
    ]);
  });

  it('remaps a cancelled occurrence inside a DST gap from its wall-clock time', () => {
    // Daily 02:30 New York; Mar 9 2025's 02:30 does not exist and is stored as 03:30 EDT
    // (07:30Z). Moving the series an hour later puts that occurrence at 03:30 wall time.
    const result = expectSplit(
      splitSeries({
        start: at('2025-03-03T07:30:00Z'),
        end: at('2025-03-03T08:00:00Z'),
        recurrence: ['RRULE:FREQ=DAILY;COUNT=20'],
        splitAt: at('2025-03-05T07:30:00Z'),
        newStart: at('2025-03-05T08:30:00Z'),
        exceptions: [],
        cancelled: [at('2025-03-09T07:30:00Z')],
      }),
    );
    expect(result.newRecurrence).toContain('EXDATE;TZID=America/New_York:20250309T033000');
  });

  it('returns an error instead of throwing when ical.js fails or a rule is unsupported', () => {
    expect(
      splitSeries({
        start: at('2025-01-01T14:00:00Z'),
        end: at('2025-01-01T15:00:00Z'),
        recurrence: ['RRULE:FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29'],
        splitAt: at('2025-01-01T14:00:00Z'),
        exceptions: [],
        cancelled: [],
      }),
    ).toEqual({ kind: 'error', reason: 'unsupported_rule' });
  });
});

describe('splitSeries', () => {
  it('truncates the old series with UNTIL one second before the split and reduces COUNT', () => {
    const result = expectSplit(
      split({ recurrence: ['RRULE:FREQ=DAILY;COUNT=10'], splitAt: at('2025-03-10T13:00:00Z') }),
    );
    expect(result.truncatedRecurrence).toEqual(['RRULE:FREQ=DAILY;UNTIL=20250310T125959Z']);
    // Mar 3–9 is 7 occurrences, 3 remain.
    expect(result.newRecurrence).toEqual(['RRULE:FREQ=DAILY;COUNT=3']);
    expect(result.lastDateBeforeSplit).toBe('2025-03-09');
  });

  it('keeps an open-ended rule open and moves UNTIL with the edit', () => {
    expect(
      expectSplit(split({ recurrence: ['RRULE:FREQ=DAILY'], splitAt: at('2025-03-05T14:00:00Z') }))
        .newRecurrence,
    ).toEqual(['RRULE:FREQ=DAILY']);
    // UNTIL is the last occurrence (Mar 20 09:00 EDT = 13:00Z); the new series moves to 10:00,
    // so UNTIL moves an hour too and the last occurrence survives.
    const moved = expectSplit(
      split({
        recurrence: ['RRULE:FREQ=DAILY;UNTIL=20250320T130000Z'],
        splitAt: at('2025-03-05T14:00:00Z'),
        newStart: at('2025-03-05T15:00:00Z'),
      }),
    );
    expect(moved.newRecurrence).toEqual(['RRULE:FREQ=DAILY;UNTIL=20250320T140000Z']);
  });

  it('carries post-split exceptions to the new series, shifted with the edit', () => {
    const result = expectSplit(
      split({
        recurrence: ['RRULE:FREQ=DAILY;COUNT=20'],
        splitAt: at('2025-03-05T14:00:00Z'),
        newStart: at('2025-03-05T15:00:00Z'),
        exceptions: [
          { originalStart: at('2025-03-04T14:00:00Z'), value: 'before' },
          { originalStart: at('2025-03-07T14:00:00Z'), value: 'after' },
          // After the DST change: 09:00 EDT is 13:00Z; moved an hour it is 10:00 EDT (14:00Z).
          { originalStart: at('2025-03-12T13:00:00Z'), value: 'after-dst' },
        ],
      }),
    );
    expect(result.carried).toEqual([
      {
        originalStart: { instant: new Date('2025-03-07T15:00:00Z'), timeZone: NY },
        value: 'after',
      },
      {
        originalStart: { instant: new Date('2025-03-12T14:00:00Z'), timeZone: NY },
        value: 'after-dst',
      },
    ]);
    expect(result.droppedKeys).toEqual(['2025-03-07T14:00:00.000Z', '2025-03-12T13:00:00.000Z']);
  });

  it('leaves original starts untouched when the edit keeps the time', () => {
    const original = at('2025-03-07T14:00:00Z');
    const result = expectSplit(
      split({
        recurrence: ['RRULE:FREQ=DAILY'],
        splitAt: at('2025-03-05T14:00:00Z'),
        exceptions: [{ originalStart: original, value: 'x' }],
        cancelled: [at('2025-03-08T14:00:00Z')],
      }),
    );
    expect(result.carried[0]?.originalStart).toBe(original);
    expect(result.cancelledOnNewSeries).toEqual([at('2025-03-08T14:00:00Z')]);
  });

  it('turns post-split cancellations and EXDATEs into the new series’ EXDATEs', () => {
    const result = expectSplit(
      split({
        recurrence: [
          'RRULE:FREQ=DAILY;COUNT=20',
          'EXDATE;TZID=America/New_York:20250304T090000,20250311T090000',
        ],
        splitAt: at('2025-03-06T14:00:00Z'),
        cancelled: [at('2025-03-05T14:00:00Z'), at('2025-03-13T13:00:00Z')],
      }),
    );
    expect(result.truncatedRecurrence).toEqual([
      'RRULE:FREQ=DAILY;UNTIL=20250306T135959Z',
      'EXDATE;TZID=America/New_York:20250304T090000',
    ]);
    expect(result.newRecurrence).toEqual([
      'RRULE:FREQ=DAILY;COUNT=17',
      'EXDATE;TZID=America/New_York:20250311T090000,20250313T090000',
    ]);
    expect(result.cancelledOnNewSeries).toEqual([at('2025-03-13T13:00:00Z')]);
  });

  it('splits RDATEs between the two series', () => {
    const result = expectSplit(
      split({
        recurrence: [
          'RRULE:FREQ=WEEKLY;COUNT=4',
          'RDATE;TZID=America/New_York:20250305T120000,20250320T120000',
        ],
        splitAt: at('2025-03-10T13:00:00Z'),
      }),
    );
    expect(result.truncatedRecurrence).toEqual([
      'RRULE:FREQ=WEEKLY;UNTIL=20250310T125959Z',
      'RDATE;TZID=America/New_York:20250305T120000',
    ]);
    expect(result.newRecurrence).toEqual([
      'RRULE:FREQ=WEEKLY;COUNT=3',
      'RDATE;TZID=America/New_York:20250320T120000',
    ]);
  });

  it('uses the edited rule for the new series when given', () => {
    const result = expectSplit(
      split({
        recurrence: ['RRULE:FREQ=DAILY'],
        splitAt: at('2025-03-05T14:00:00Z'),
        newRules: ['RRULE:FREQ=WEEKLY;BYDAY=WE'],
        cancelled: [at('2025-03-12T13:00:00Z')],
      }),
    );
    expect(result.newRecurrence).toEqual([
      'RRULE:FREQ=WEEKLY;BYDAY=WE',
      'EXDATE;TZID=America/New_York:20250312T090000',
    ]);
  });

  it('answers "all" when nothing remains before the split', () => {
    expect(
      split({ recurrence: ['RRULE:FREQ=DAILY'], splitAt: at('2025-03-03T14:00:00Z') }),
    ).toEqual({
      kind: 'all',
    });
    expect(
      split({
        recurrence: ['RRULE:FREQ=DAILY'],
        splitAt: at('2025-03-04T14:00:00Z'),
        cancelled: [at('2025-03-03T14:00:00Z')],
      }),
    ).toEqual({ kind: 'all' });
  });

  it('refuses a split point that is not an occurrence, and bad series', () => {
    expect(
      split({ recurrence: ['RRULE:FREQ=DAILY'], splitAt: at('2025-03-05T15:00:00Z') }),
    ).toEqual({
      kind: 'error',
      reason: 'not_an_occurrence',
    });
    expect(split({ recurrence: ['RRULE:FREQ=DAILY'], splitAt: { date: '2025-03-05' } })).toEqual({
      kind: 'error',
      reason: 'not_an_occurrence',
    });
    expect(
      split({ recurrence: ['RRULE:FREQ=NEVER'], splitAt: at('2025-03-05T14:00:00Z') }),
    ).toEqual({
      kind: 'error',
      reason: 'invalid_recurrence',
    });
    expect(
      splitSeries({
        start: { instant: '2025-03-03T14:00:00Z', timeZone: null },
        end: { instant: '2025-03-03T14:30:00Z', timeZone: null },
        recurrence: ['RRULE:FREQ=DAILY'],
        splitAt: at('2025-03-05T14:00:00Z'),
        exceptions: [],
        cancelled: [],
      }),
    ).toEqual({ kind: 'error', reason: 'no_time_zone' });
  });

  it('splits all-day series by date', () => {
    const result = expectSplit(
      splitSeries({
        start: { date: '2025-03-03' },
        end: { date: '2025-03-04' },
        recurrence: ['RRULE:FREQ=DAILY;COUNT=10', 'EXDATE;VALUE=DATE:20250304,20250308'],
        splitAt: { date: '2025-03-06' },
        newStart: { date: '2025-03-07' },
        exceptions: [{ originalStart: { date: '2025-03-09' }, value: 'x' }],
        cancelled: [{ date: '2025-03-10' }],
      }),
    );
    expect(result.truncatedRecurrence).toEqual([
      'RRULE:FREQ=DAILY;UNTIL=20250305',
      'EXDATE;VALUE=DATE:20250304',
    ]);
    expect(result.newRecurrence).toEqual([
      'RRULE:FREQ=DAILY;COUNT=7',
      'EXDATE;VALUE=DATE:20250309,20250311',
    ]);
    expect(result.carried).toEqual([{ originalStart: { date: '2025-03-10' }, value: 'x' }]);
    expect(result.lastDateBeforeSplit).toBe('2025-03-05');
  });

  it('maps a timed series to an all-day one by the wall-clock shift', () => {
    const result = expectSplit(
      split({
        recurrence: ['RRULE:FREQ=DAILY;UNTIL=20250320T130000Z'],
        splitAt: at('2025-03-05T14:00:00Z'),
        newStart: { date: '2025-03-05' },
        exceptions: [{ originalStart: at('2025-03-07T14:00:00Z'), value: 'x' }],
      }),
    );
    expect(result.newRecurrence).toEqual(['RRULE:FREQ=DAILY;UNTIL=20250320']);
    expect(result.carried).toEqual([{ originalStart: { date: '2025-03-07' }, value: 'x' }]);
  });
});

describe('split property: no occurrence or exception is lost', () => {
  const ZONES = [
    'America/New_York',
    'Europe/London',
    'Australia/Lord_Howe',
    'Asia/Kolkata',
    'Pacific/Apia',
  ];
  const RULES = [
    'RRULE:FREQ=DAILY;COUNT=40',
    'RRULE:FREQ=DAILY',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=25',
    'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,FR',
    'RRULE:FREQ=MONTHLY;BYDAY=1MO,3WE;COUNT=12',
  ];

  it('old series before the split plus new series from it equals the original (with overlays)', () => {
    forAll(0x5eed30, 300, (r) => {
      // The edit moves the occurrence by whole days and/or an hour of wall-clock time. Mapping
      // shifted occurrences back by wall time only holds where neither date has a DST gap, so
      // shifted cases use zones without DST (the unit tests cover moves across DST).
      const shift = r.pick([0, 0, 1, -1, 2, 3]) * 86_400_000 + r.pick([0, 0, 3_600_000]);
      const zone = shift === 0 ? r.pick(ZONES) : r.pick(['Asia/Kolkata', 'UTC', 'Asia/Tokyo']);
      const startMs = Date.UTC(2024, r.int(0, 11), r.int(1, 28), r.int(0, 23), r.pick([0, 30]));
      const series: SeriesInput = {
        start: { instant: new Date(startMs).toISOString(), timeZone: zone },
        end: { instant: new Date(startMs + 3600_000).toISOString(), timeZone: zone },
        recurrence: [r.pick(RULES)],
      };
      const window = {
        from: new Date(startMs - 86_400_000),
        to: new Date(startMs + 500 * 86_400_000),
      };
      const all = expandSeries(series, window);
      if (!all.ok) throw new Error(all.reason);
      const occurrences = all.occurrences;
      if (occurrences.length < 3) return;
      const pick = () =>
        occurrences[r.int(1, occurrences.length - 1)] as (typeof occurrences)[number];
      const toTime = (o: (typeof occurrences)[number]): EventTimeLike =>
        o.kind === 'timed' ? { instant: o.start, timeZone: zone } : { date: o.start };
      const splitAt = toTime(pick());
      // An occurrence is either cancelled or an exception, never both (providers store one row).
      const cancelledOcc = [pick(), pick()];
      const cancelled = cancelledOcc.map(toTime);
      const exceptions = [pick(), pick()]
        .filter((o) => !cancelledOcc.includes(o))
        .map((o) => ({ originalStart: toTime(o), value: o.key }));
      const moveWall = (instant: Date, by: number) =>
        zonedToInstant(fromNaiveMs(naiveInZone(instant, zone) + by), zone);
      const splitInstant = new Date(originalStartKey(splitAt));
      const newStart = { instant: moveWall(splitInstant, shift), timeZone: zone };
      const result = splitSeries({ ...series, splitAt, newStart, cancelled, exceptions });
      if (result.kind === 'error' && result.reason === 'rule_needs_rewrite') return;
      if (result.kind !== 'split') throw new Error(JSON.stringify(result));

      const visible = (
        rec: SeriesInput,
        exc: typeof exceptions,
        canc: EventTimeLike[],
        back = (key: string) => key,
        by = 0,
      ) => {
        const moved = {
          from: new Date(window.from.getTime() + by),
          to: new Date(window.to.getTime() + by),
        };
        const expanded = expandSeries(rec, moved);
        if (!expanded.ok) throw new Error(expanded.reason);
        return overlayExceptions(
          expanded.occurrences,
          exc.map((e) => ({ ...e, start: e.originalStart, end: e.originalStart })),
          canc,
          moved,
        ).instances.map((i) =>
          i.kind === 'occurrence' ? `o ${back(i.occurrence.key)}` : `e ${back(i.key)} ${i.value}`,
        );
      };
      const splitKey = originalStartKey(splitAt);
      const before = visible(
        { ...series, recurrence: [...result.truncatedRecurrence] },
        exceptions.filter((e) => originalStartKey(e.originalStart) < splitKey),
        cancelled.filter((c) => originalStartKey(c) < splitKey),
      );
      const after = visible(
        {
          start: result.newSeriesStart,
          end: {
            instant: new Date(
              new Date(originalStartKey(result.newSeriesStart)).getTime() + 3600_000,
            ),
            timeZone: zone,
          },
          recurrence: [...result.newRecurrence],
        },
        [...result.carried],
        [],
        // Map the new series back by the edit's shift to compare with the original.
        (key) => moveWall(new Date(key), -shift).toISOString(),
        shift,
      );
      const expected = visible(series, exceptions, cancelled).filter(
        (label) => label.split(' ')[1] !== undefined,
      );
      expect([shift, [...before, ...after]]).toEqual([shift, expected]);
    });
  });
});
