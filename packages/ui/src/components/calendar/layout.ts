// SPDX-License-Identifier: AGPL-3.0-only AND MIT
// Calendar layout math: view ranges, per-day segmentation, side-by-side packing of overlapping
// timed events and lane packing of all-day bars. Pure and React-free.
//
// Adapted from ReUI's Event Calendar (event-calendar-lib.tsx, https://reui.io). Changed on the way
// in: its recurrence and time-zone engines are removed (instances arrive expanded and zoned), so
// every time here is "floating" — milliseconds whose UTC fields are the wall clock in the display
// zone — and date-fns is replaced by plain UTC arithmetic.
//
// MIT License
//
// Copyright (c) 2025 Keenthemes Inc
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software
// and associated documentation files (the "Software"), to deal in the Software without
// restriction, including without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
// Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
// BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

export const MINUTE = 60_000;
export const DAY = 86_400_000;
export const DAY_MINUTES = 1440;

/** Packing-effective minimum in minutes so tiny events do not stack invisibly. */
const MIN_PACK_SLOT = 30;

export type CalendarViewKind = 'day' | 'week' | 'work_week' | 'month' | 'agenda';

/** What the grid needs of an event (floating times; all-day bounds are midnights, end exclusive). */
export interface LayoutEvent {
  key: string;
  start: number;
  end: number;
  allDay: boolean;
}

export interface Range {
  start: number;
  end: number;
}

export interface Segment<E extends LayoutEvent = LayoutEvent> {
  event: E;
  /** Floating midnight of the segment's day. */
  day: number;
  isStart: boolean;
  isEnd: boolean;
  /** Timed segments: minutes from midnight. */
  startMin: number;
  endMin: number;
  /** Side-by-side packing (timed). */
  column: number;
  columnCount: number;
  columnSpan: number;
  /** Bar packing (all-day row, month rows). */
  lane: number;
  colStart: number;
  colSpan: number;
}

export const startOfDay = (t: number) => Math.floor(t / DAY) * DAY;
export const addDays = (t: number, days: number) => t + days * DAY;
export const weekdayOf = (t: number) => new Date(t).getUTCDay();

export function startOfWeek(t: number, weekStartsOn: number): number {
  const day = startOfDay(t);
  return addDays(day, -((weekdayOf(day) - weekStartsOn + 7) % 7));
}

export function startOfMonth(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function addMonths(t: number, months: number): number {
  const d = new Date(t);
  const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months + 1, 0)).getUTCDate();
  return target + (Math.min(d.getUTCDate(), last) - 1) * DAY;
}

export interface ViewRangeOptions {
  weekStartsOn: number;
  /** Days shown by the agenda. */
  agendaDays: number;
  /** Week views leave out Saturday and Sunday. */
  hideWeekends?: boolean;
}

/** The days a view shows around an anchor day (`visible`), and the period it stands for. */
export function viewRange(
  view: CalendarViewKind,
  anchor: number,
  options: ViewRangeOptions,
): { visible: Range; active: Range; days: number[] } {
  const day = startOfDay(anchor);
  const span = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => addDays(start, i));
  if (view === 'month') {
    const activeStart = startOfMonth(day);
    const activeEnd = addMonths(activeStart, 1);
    const visibleStart = startOfWeek(activeStart, options.weekStartsOn);
    const visibleEnd = addDays(startOfWeek(addDays(activeEnd, -1), options.weekStartsOn), 7);
    return {
      active: { start: activeStart, end: activeEnd },
      visible: { start: visibleStart, end: visibleEnd },
      days: span(visibleStart, (visibleEnd - visibleStart) / DAY),
    };
  }
  if (view === 'week' || view === 'work_week') {
    const start = startOfWeek(day, options.weekStartsOn);
    const range = { start, end: addDays(start, 7) };
    let days = span(start, 7);
    if (view === 'work_week' || options.hideWeekends) {
      days = days.filter((d) => weekdayOf(d) !== 0 && weekdayOf(d) !== 6);
    }
    return { active: range, visible: range, days };
  }
  if (view === 'day') {
    const range = { start: day, end: addDays(day, 1) };
    return { active: range, visible: range, days: [day] };
  }
  const range = { start: day, end: addDays(day, Math.max(1, options.agendaDays)) };
  return { active: range, visible: range, days: span(day, Math.max(1, options.agendaDays)) };
}

/** The anchor stepped one period forward or backward. */
export function stepAnchor(
  view: CalendarViewKind,
  anchor: number,
  direction: 1 | -1,
  agendaDays: number,
): number {
  if (view === 'month') return addMonths(anchor, direction);
  if (view === 'week' || view === 'work_week') return addDays(anchor, 7 * direction);
  if (view === 'day') return addDays(anchor, direction);
  return addDays(anchor, Math.max(1, agendaDays) * direction);
}

/**
 * An event ending exactly at the next midnight is still single-day (exclusive end), so this
 * compares against a strictly longer span.
 */
export function spansDays(event: Pick<LayoutEvent, 'start' | 'end'>): boolean {
  // Floating days are always 24 hours long (no DST in wall-clock time).
  return event.end - event.start > DAY;
}

/** Shown as a bar (all-day row, month lanes) rather than a block in the hour grid. */
export function isBar(event: LayoutEvent): boolean {
  return event.allDay || spansDays(event);
}

/**
 * Splits an event into per-day segments clamped to the range. Exclusive end: an event ending
 * exactly at midnight emits no segment for that day; a zero-length event emits one segment.
 */
export function segment<E extends LayoutEvent>(event: E, range: Range): Segment<E>[] {
  const zero = event.end === event.start;
  const clampStart = Math.max(event.start, range.start);
  const clampEnd = Math.min(event.end, range.end);
  if (clampEnd < clampStart || (clampEnd === clampStart && !zero)) return [];
  const out: Segment<E>[] = [];
  let cursor = startOfDay(clampStart);
  while (cursor < clampEnd || (zero && out.length === 0)) {
    const next = addDays(cursor, 1);
    const segStart = Math.max(clampStart, cursor);
    const segEnd = Math.min(clampEnd, next);
    if (segEnd > segStart || zero) {
      out.push({
        event,
        day: cursor,
        isStart: segStart === event.start,
        isEnd: segEnd === event.end,
        startMin: Math.round((segStart - cursor) / MINUTE),
        endMin: Math.max(
          Math.round((segEnd - cursor) / MINUTE),
          Math.round((segStart - cursor) / MINUTE),
        ),
        column: 0,
        columnCount: 1,
        columnSpan: 1,
        lane: 0,
        colStart: 0,
        colSpan: 1,
      });
    }
    if (zero) break;
    cursor = next;
  }
  return out;
}

/**
 * Overlap packing for one day's timed segments: overlapping events sit side by side in
 * columns; an event widens rightward into free columns. Mutates the segments.
 */
export function packTimed<E extends LayoutEvent>(segments: Segment<E>[]): void {
  type Working = { seg: Segment<E>; startMin: number; effEnd: number };
  const items: Working[] = segments
    .map((seg) => ({
      seg,
      startMin: seg.startMin,
      effEnd: Math.max(seg.endMin, seg.startMin + MIN_PACK_SLOT),
    }))
    .sort(
      (a, b) =>
        a.startMin - b.startMin ||
        b.effEnd - b.startMin - (a.effEnd - a.startMin) ||
        a.seg.event.key.localeCompare(b.seg.event.key),
    );

  // Sweep into connected clusters.
  const clusters: Working[][] = [];
  let current: Working[] = [];
  let clusterEnd = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    if (item.startMin >= clusterEnd) {
      current = [];
      clusters.push(current);
      clusterEnd = Number.NEGATIVE_INFINITY;
    }
    current.push(item);
    clusterEnd = Math.max(clusterEnd, item.effEnd);
  }

  for (const cluster of clusters) {
    // Greedy column assignment.
    const colEnds: number[] = [];
    const byColumn = new Map<number, Working[]>();
    for (const item of cluster) {
      let col = colEnds.findIndex((end) => end <= item.startMin);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(0);
      }
      colEnds[col] = item.effEnd;
      item.seg.column = col;
      const bucket = byColumn.get(col) ?? [];
      bucket.push(item);
      byColumn.set(col, bucket);
    }
    const columnCount = colEnds.length;
    // Partial-overlap expansion: widen rightward into free columns.
    for (const item of cluster) {
      let span = 1;
      const col = item.seg.column;
      while (col + span < columnCount) {
        const blocked = (byColumn.get(col + span) ?? []).some(
          (o) => o.startMin < item.effEnd && o.effEnd > item.startMin,
        );
        if (blocked) break;
        span++;
      }
      item.seg.columnCount = columnCount;
      item.seg.columnSpan = span;
    }
  }
}

/**
 * Bars for one row of `columns` days starting at `rowStart`: consecutive-day segments of one
 * event merge into one bar, stacked into lanes. Returns new segment objects.
 */
export function packLanes<E extends LayoutEvent>(
  segments: Segment<E>[],
  rowStart: number,
  dayIndex: (day: number) => number,
  columns: number,
): Segment<E>[] {
  const merged = new Map<string, Segment<E>>();
  for (const seg of segments) {
    const index = dayIndex(seg.day);
    if (index < 0 || index >= columns) continue;
    const existing = merged.get(seg.event.key);
    if (existing) {
      const start = Math.min(existing.colStart, index);
      const end = Math.max(existing.colStart + existing.colSpan, index + 1);
      existing.colStart = start;
      existing.colSpan = end - start;
      existing.isStart ||= seg.isStart;
      existing.isEnd ||= seg.isEnd;
    } else {
      merged.set(seg.event.key, { ...seg, day: rowStart, colStart: index, colSpan: 1 });
    }
  }
  const bars = [...merged.values()].sort(
    (a, b) =>
      a.colStart - b.colStart || b.colSpan - a.colSpan || a.event.key.localeCompare(b.event.key),
  );
  const lanes: boolean[][] = [];
  for (const bar of bars) {
    let lane = 0;
    for (;;) {
      const row = (lanes[lane] ??= new Array<boolean>(columns).fill(false));
      let free = true;
      for (let c = bar.colStart; c < bar.colStart + bar.colSpan; c++) {
        if (row[c]) {
          free = false;
          break;
        }
      }
      if (free) break;
      lane++;
    }
    for (let c = bar.colStart; c < bar.colStart + bar.colSpan; c++) lanes[lane]![c] = true;
    bar.lane = lane;
  }
  return bars;
}

export interface DayBucket<E extends LayoutEvent> {
  /** Bar segments (all-day and multi-day), one per day. */
  bars: Segment<E>[];
  /** Timed segments, packed. */
  timed: Segment<E>[];
}

/** Events by day key (floating midnight), timed segments packed side by side. */
export function indexByDay<E extends LayoutEvent>(
  events: readonly E[],
  range: Range,
): Map<number, DayBucket<E>> {
  const byDay = new Map<number, DayBucket<E>>();
  for (const event of events) {
    const bar = isBar(event);
    for (const seg of segment(event, range)) {
      let bucket = byDay.get(seg.day);
      if (!bucket) byDay.set(seg.day, (bucket = { bars: [], timed: [] }));
      (bar ? bucket.bars : bucket.timed).push(seg);
    }
  }
  for (const bucket of byDay.values()) packTimed(bucket.timed);
  return byDay;
}

/** Bars for a row of days (the week view's all-day row, a month week), laned. */
export function rowBars<E extends LayoutEvent>(
  events: readonly E[],
  days: readonly number[],
): Segment<E>[] {
  if (days.length === 0) return [];
  const range = { start: days[0]!, end: addDays(days.at(-1)!, 1) };
  const index = new Map(days.map((d, i) => [d, i]));
  const segs: Segment<E>[] = [];
  for (const event of events) {
    if (!isBar(event)) continue;
    segs.push(...segment(event, range));
  }
  return packLanes(segs, days[0]!, (day) => index.get(day) ?? -1, days.length);
}

/** Saturday and Sunday (floating midnights are UTC-based). */
export function isWeekend(day: number): boolean {
  const weekday = new Date(day).getUTCDay();
  return weekday === 0 || weekday === 6;
}
