// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  DAY,
  indexByDay,
  isBar,
  packTimed,
  rowBars,
  segment,
  stepAnchor,
  viewRange,
  type LayoutEvent,
  type Segment,
} from './layout.ts';

const at = (iso: string) => Date.parse(`${iso}Z`);
const ev = (key: string, start: string, end: string, allDay = false): LayoutEvent => ({
  key,
  start: at(start),
  end: at(end),
  allDay,
});
const day = at('2026-11-04T00:00:00');

function packed(events: LayoutEvent[]) {
  const segs = events.flatMap((e) => segment(e, { start: day, end: day + DAY }));
  packTimed(segs);
  return Object.fromEntries(
    segs.map((s: Segment) => [s.event.key, [s.column, s.columnCount, s.columnSpan]]),
  );
}

describe('overlap layout', () => {
  it('gives events that do not overlap the full width', () => {
    expect(
      packed([
        ev('a', '2026-11-04T09:00:00', '2026-11-04T10:00:00'),
        ev('b', '2026-11-04T10:00:00', '2026-11-04T11:00:00'),
      ]),
    ).toEqual({ a: [0, 1, 1], b: [0, 1, 1] });
  });

  it('puts overlapping events side by side', () => {
    expect(
      packed([
        ev('a', '2026-11-04T09:00:00', '2026-11-04T11:00:00'),
        ev('b', '2026-11-04T09:30:00', '2026-11-04T10:30:00'),
        ev('c', '2026-11-04T10:00:00', '2026-11-04T12:00:00'),
      ]),
    ).toEqual({ a: [0, 3, 1], b: [1, 3, 1], c: [2, 3, 1] });
  });

  it('reuses a freed column and widens into free columns', () => {
    // c starts when b ends, so it reuses b's column.
    expect(
      packed([
        ev('a', '2026-11-04T09:00:00', '2026-11-04T12:00:00'),
        ev('b', '2026-11-04T09:00:00', '2026-11-04T10:00:00'),
        ev('c', '2026-11-04T10:00:00', '2026-11-04T11:00:00'),
      ]),
    ).toEqual({ a: [0, 2, 1], b: [1, 2, 1], c: [1, 2, 1] });
    // After 10:00 only a (column 0) is busy, so c widens across columns 1 and 2.
    expect(
      packed([
        ev('a', '2026-11-04T09:00:00', '2026-11-04T12:00:00'),
        ev('b', '2026-11-04T09:00:00', '2026-11-04T10:00:00'),
        ev('x', '2026-11-04T09:00:00', '2026-11-04T10:00:00'),
        ev('c', '2026-11-04T10:30:00', '2026-11-04T11:30:00'),
      ]),
    ).toEqual({ a: [0, 3, 1], b: [1, 3, 1], x: [2, 3, 1], c: [1, 3, 2] });
  });

  it('packs short events as if at least 30 minutes long, so they never stack invisibly', () => {
    expect(
      packed([
        ev('a', '2026-11-04T09:00:00', '2026-11-04T09:05:00'),
        ev('b', '2026-11-04T09:10:00', '2026-11-04T09:40:00'),
      ]),
    ).toEqual({ a: [0, 2, 1], b: [1, 2, 1] });
  });

  it('splits a timed event across midnight and keeps an event ending at midnight on one day', () => {
    const late = ev('late', '2026-11-04T22:00:00', '2026-11-05T02:00:00');
    const segs = segment(late, { start: day, end: day + 2 * DAY });
    expect(segs.map((s) => [s.day === day, s.startMin, s.endMin, s.isStart, s.isEnd])).toEqual([
      [true, 22 * 60, 24 * 60, true, false],
      [false, 0, 2 * 60, false, true],
    ]);
    expect(isBar(late)).toBe(false);
    const toMidnight = ev('m', '2026-11-04T20:00:00', '2026-11-05T00:00:00');
    expect(segment(toMidnight, { start: day, end: day + 2 * DAY })).toHaveLength(1);
    expect(isBar(ev('x', '2026-11-04T09:00:00', '2026-11-05T10:00:00'))).toBe(true);
  });

  it('lanes all-day bars in a week row and merges multi-day bars', () => {
    const days = Array.from({ length: 7 }, (_, i) => at('2026-11-01T00:00:00') + i * DAY);
    const bars = rowBars(
      [
        ev('trip', '2026-11-02T00:00:00', '2026-11-05T00:00:00', true),
        ev('holiday', '2026-11-03T00:00:00', '2026-11-04T00:00:00', true),
        ev('later', '2026-11-05T00:00:00', '2026-11-06T00:00:00', true),
        ev('timed', '2026-11-03T09:00:00', '2026-11-03T10:00:00'),
      ],
      days,
    );
    expect(bars.map((b) => [b.event.key, b.colStart, b.colSpan, b.lane])).toEqual([
      ['trip', 1, 3, 0],
      ['holiday', 2, 1, 1],
      ['later', 4, 1, 0],
    ]);
  });

  it('indexes timed events by day with packing applied', () => {
    const index = indexByDay(
      [
        ev('a', '2026-11-04T09:00:00', '2026-11-04T10:00:00'),
        ev('b', '2026-11-04T09:30:00', '2026-11-04T10:30:00'),
        ev('allday', '2026-11-04T00:00:00', '2026-11-05T00:00:00', true),
      ],
      { start: day, end: day + DAY },
    );
    const bucket = index.get(day)!;
    expect(bucket.bars.map((s) => s.event.key)).toEqual(['allday']);
    expect(bucket.timed.map((s) => s.columnCount)).toEqual([2, 2]);
  });
});

describe('view ranges', () => {
  it('lays out week, work week, month and agenda around an anchor', () => {
    const anchor = at('2026-11-04T15:00:00'); // a Wednesday
    const week = viewRange('week', anchor, { weekStartsOn: 1, agendaDays: 14 });
    expect(new Date(week.visible.start).toISOString().slice(0, 10)).toBe('2026-11-02');
    expect(week.days).toHaveLength(7);
    expect(viewRange('work_week', anchor, { weekStartsOn: 0, agendaDays: 14 }).days).toHaveLength(
      5,
    );
    const month = viewRange('month', anchor, { weekStartsOn: 0, agendaDays: 14 });
    expect(new Date(month.visible.start).toISOString().slice(0, 10)).toBe('2026-11-01');
    expect(new Date(month.visible.end).toISOString().slice(0, 10)).toBe('2026-12-06');
    expect(month.days).toHaveLength(35);
    expect(viewRange('agenda', anchor, { weekStartsOn: 0, agendaDays: 14 }).days).toHaveLength(14);
  });

  it('steps a month from the 31st and back without drifting', () => {
    const jan31 = at('2026-01-31T00:00:00');
    const feb = stepAnchor('month', jan31, 1, 14);
    expect(new Date(feb).toISOString().slice(0, 10)).toBe('2026-02-28');
    expect(new Date(stepAnchor('week', jan31, -1, 14)).toISOString().slice(0, 10)).toBe(
      '2026-01-24',
    );
  });
});
