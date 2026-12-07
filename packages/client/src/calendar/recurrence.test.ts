// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  describeRule,
  endBefore,
  recurrencePresets,
  ruleToRrule,
  rruleToRule,
  validateRule,
  type RecurrenceRule,
  type SeriesStart,
} from './recurrence.ts';
import { fromFloating, offsetAt, toFloating } from './zone.ts';

const tuesday: SeriesStart = { date: '2026-11-10', allDay: false, timeZone: 'America/New_York' };

describe('recurrence editor model', () => {
  it('offers presets that are valid for the start date and round-trip through RRULE', () => {
    for (const date of ['2026-11-10', '2026-11-30', '2026-01-31', '2028-02-29', '2026-03-28']) {
      const start: SeriesStart = { date, allDay: false, timeZone: 'Europe/London' };
      for (const preset of recurrencePresets(date)) {
        if (!preset.rule) continue;
        expect(validateRule(preset.rule, start), `${date} ${preset.id}`).toBeNull();
        const line = ruleToRrule(preset.rule, start);
        expect(rruleToRule([line], start), `${date} ${preset.id}`).toEqual(preset.rule);
        expect(ruleToRrule(rruleToRule([line], start)!, start)).toBe(line);
      }
    }
  });

  it('writes the canonical order the server uses', () => {
    const rule: RecurrenceRule = {
      freq: 'weekly',
      interval: 2,
      days: ['FR', 'MO', 'TU'],
      end: { kind: 'count', count: 10 },
    };
    expect(ruleToRrule(rule, tuesday)).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,FR;COUNT=10');
    expect(
      ruleToRrule(
        {
          freq: 'monthly',
          interval: 1,
          on: { kind: 'weekday', ordinal: -1, day: 'FR' },
          end: { kind: 'never' },
        },
        tuesday,
      ),
    ).toBe('RRULE:FREQ=MONTHLY;BYDAY=-1FR');
    expect(
      ruleToRrule(
        {
          freq: 'yearly',
          interval: 1,
          month: 11,
          on: { kind: 'day', day: 10 },
          end: { kind: 'never' },
        },
        tuesday,
      ),
    ).toBe('RRULE:FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=10');
  });

  it('writes UNTIL as the end date’s last second in the event’s zone, or a date for all-day', () => {
    const rule: RecurrenceRule = {
      freq: 'daily',
      interval: 1,
      end: { kind: 'until', date: '2026-11-20' },
    };
    // 23:59:59 in New York on Nov 20 (EST, UTC−5) is 04:59:59Z on Nov 21.
    expect(ruleToRrule(rule, tuesday)).toBe('RRULE:FREQ=DAILY;UNTIL=20261121T045959Z');
    expect(rruleToRule(['RRULE:FREQ=DAILY;UNTIL=20261121T045959Z'], tuesday)).toEqual(rule);
    const allDay = { ...tuesday, allDay: true, timeZone: null };
    expect(ruleToRrule(rule, allDay)).toBe('RRULE:FREQ=DAILY;UNTIL=20261120');
    expect(rruleToRule(['RRULE:FREQ=DAILY;UNTIL=20261120'], allDay)).toEqual(rule);
  });

  it('reads rules outside the editor’s subset as custom (null)', () => {
    for (const lines of [
      ['RRULE:FREQ=MONTHLY;BYMONTHDAY=30'],
      ['RRULE:FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1'],
      ['RRULE:FREQ=HOURLY'],
      ['RRULE:FREQ=WEEKLY;BYHOUR=9'],
      ['RRULE:FREQ=DAILY', 'EXDATE:20261112T090000Z'],
      ['RRULE:FREQ=DAILY;COUNT=2;UNTIL=20261201'],
      ['RRULE:FREQ=YEARLY;BYDAY=1MO'],
    ]) {
      expect(rruleToRule(lines, tuesday), lines.join(' ')).toBeNull();
    }
    expect(rruleToRule(null, tuesday)).toBeNull();
  });

  it('refuses a pattern the start date is not in, and empty or out-of-range values', () => {
    expect(
      validateRule({ freq: 'weekly', interval: 1, days: ['MO'], end: { kind: 'never' } }, tuesday),
    ).toMatch(/not in this pattern/);
    expect(
      validateRule({ freq: 'weekly', interval: 1, days: [], end: { kind: 'never' } }, tuesday),
    ).toMatch(/at least one day/);
    expect(validateRule({ freq: 'daily', interval: 0, end: { kind: 'never' } }, tuesday)).toMatch(
      /every 1 to 99/,
    );
    expect(
      validateRule(
        { freq: 'daily', interval: 1, end: { kind: 'until', date: '2026-11-01' } },
        tuesday,
      ),
    ).toMatch(/before the start/);
    expect(
      validateRule(
        { freq: 'monthly', interval: 1, on: { kind: 'day', day: 30 }, end: { kind: 'never' } },
        { ...tuesday, date: '2026-11-30' },
      ),
    ).toMatch(/1 to 28/);
  });

  it('describes rules for the inspector', () => {
    expect(
      describeRule({ freq: 'weekly', interval: 1, days: ['MO', 'WE'], end: { kind: 'never' } }),
    ).toBe('Weekly on Mon, Wed');
    expect(
      describeRule({
        freq: 'monthly',
        interval: 2,
        on: { kind: 'weekday', ordinal: 2, day: 'TU' },
        end: { kind: 'count', count: 5 },
      }),
    ).toBe('Every 2 months on the second Tuesday, 5 times');
    expect(
      describeRule({ freq: 'daily', interval: 1, end: { kind: 'until', date: '2026-12-01' } }),
    ).toBe('Daily, until Dec 1, 2026');
  });
});

describe('endBefore', () => {
  it('ends a series one second (or one day) before an occurrence, keeping other lines', () => {
    expect(
      endBefore(['RRULE:FREQ=DAILY;COUNT=30', 'EXDATE:20261105T090000Z'], {
        instant: '2026-11-07T09:00:00.000Z',
      }),
    ).toEqual(['RRULE:FREQ=DAILY;UNTIL=20261107T085959Z', 'EXDATE:20261105T090000Z']);
    expect(
      endBefore(['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231'], { date: '2026-11-09' }),
    ).toEqual(['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261108']);
    expect(
      endBefore(['RDATE:20261107T090000Z'], { instant: '2026-11-07T09:00:00.000Z' }),
    ).toBeNull();
  });
});

describe('display zone math', () => {
  const ny = 'America/New_York';

  it('converts instants to wall-clock time and back', () => {
    const instant = Date.parse('2026-07-01T16:30:00Z');
    expect(new Date(toFloating(instant, ny)).toISOString()).toBe('2026-07-01T12:30:00.000Z');
    expect(fromFloating(toFloating(instant, ny), ny)).toBe(instant);
    expect(offsetAt(instant, 'Asia/Kolkata')).toBe(5.5 * 3_600_000);
  });

  it('moves a nonexistent local time forward by the gap and takes the first of an ambiguous one', () => {
    // 2026-03-08 02:30 does not exist in New York; it becomes 03:30 EDT (07:30Z).
    expect(new Date(fromFloating(Date.parse('2026-03-08T02:30:00Z'), ny)).toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
    // 2026-11-01 01:30 happens twice; the first is EDT (05:30Z).
    expect(new Date(fromFloating(Date.parse('2026-11-01T01:30:00Z'), ny)).toISOString()).toBe(
      '2026-11-01T05:30:00.000Z',
    );
  });
});
