// SPDX-License-Identifier: AGPL-3.0-only

// Graph `patternedRecurrence` → local occurrence dates, for the Graph calendar fake. Dates are
// day numbers (days since 1970-01-01) of the series' local calendar; the fake places each one at
// the series' local start time in the recurrence zone.
import type { GraphPatternedRecurrence } from '../calendar/adapter.ts';

const DAY = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const INDEXES = ['first', 'second', 'third', 'fourth'];
/** Iteration guard for any one expansion. */
const MAX_STEPS = 20_000;

export interface ExpandOptions {
  /**
   * `absoluteMonthly`/`absoluteYearly` on a day the month lacks (29–31): true moves it to the
   * month's last day, false skips the month. Which Outlook does is a pending live check.
   */
  monthEndClamp: boolean;
}

export const dayNumber = (date: string): number =>
  Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY);
export const dayString = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);

function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

function weekdayOf(day: number): number {
  return new Date(day * DAY).getUTCDay();
}

function dayOf(year: number, month0: number, date: number): number {
  return Math.floor(Date.UTC(year, month0, date) / DAY);
}

/** A pattern Graph would accept (the subset the fake models). */
export function validPattern(recurrence: GraphPatternedRecurrence): boolean {
  const { pattern, range } = recurrence;
  if (!Number.isInteger(pattern.interval) || pattern.interval < 1) return false;
  if (Number.isNaN(Date.parse(`${range.startDate}T00:00:00Z`))) return false;
  if (range.type === 'endDate' && (!range.endDate || range.endDate < range.startDate)) return false;
  if (range.type === 'numbered' && !((range.numberOfOccurrences ?? 0) >= 1)) return false;
  const days = pattern.daysOfWeek ?? [];
  switch (pattern.type) {
    case 'daily':
      return true;
    case 'weekly':
      return days.length > 0;
    case 'absoluteMonthly':
      return (pattern.dayOfMonth ?? 0) >= 1 && (pattern.dayOfMonth ?? 0) <= 31;
    case 'relativeMonthly':
      return days.length > 0;
    case 'absoluteYearly':
      return (
        (pattern.month ?? 0) >= 1 && (pattern.month ?? 0) <= 12 && (pattern.dayOfMonth ?? 0) >= 1
      );
    case 'relativeYearly':
      return (pattern.month ?? 0) >= 1 && (pattern.month ?? 0) <= 12 && days.length > 0;
    default:
      return false;
  }
}

function relativeDay(
  year: number,
  month0: number,
  days: readonly string[],
  index: string | undefined,
): number | null {
  const wanted = new Set(days.map((d) => WEEKDAYS.indexOf(d)));
  const matches: number[] = [];
  for (let date = 1; date <= daysInMonth(year, month0); date += 1) {
    const day = dayOf(year, month0, date);
    if (wanted.has(weekdayOf(day))) matches.push(day);
  }
  if (index === 'last') return matches.at(-1) ?? null;
  return matches[INDEXES.indexOf(index ?? 'first')] ?? null;
}

function absoluteDay(
  year: number,
  month0: number,
  dayOfMonth: number,
  options: ExpandOptions,
): number | null {
  const last = daysInMonth(year, month0);
  if (dayOfMonth > last) return options.monthEndClamp ? dayOf(year, month0, last) : null;
  return dayOf(year, month0, dayOfMonth);
}

/**
 * The series' local dates, in order, from the range start until the range ends or `untilDay`
 * (inclusive) passes. `numbered` counts every pattern date, cancelled ones included.
 */
export function patternDays(
  recurrence: GraphPatternedRecurrence,
  untilDay: number,
  options: ExpandOptions,
): number[] {
  const { pattern, range } = recurrence;
  const start = dayNumber(range.startDate);
  const end = range.type === 'endDate' && range.endDate ? dayNumber(range.endDate) : Infinity;
  const count = range.type === 'numbered' ? (range.numberOfOccurrences ?? 0) : Infinity;
  const stop = Math.min(end, untilDay);
  const out: number[] = [];
  const emit = (day: number | null): boolean => {
    if (day === null || day < start) return true;
    if (day > stop || out.length >= count) return false;
    out.push(day);
    return true;
  };
  const interval = pattern.interval;
  const startDate = new Date(start * DAY);
  const year0 = startDate.getUTCFullYear();
  const month0 = startDate.getUTCMonth();

  for (let step = 0; step < MAX_STEPS; step += 1) {
    let more = true;
    switch (pattern.type) {
      case 'daily':
        more = emit(start + step * interval);
        break;
      case 'weekly': {
        const first = WEEKDAYS.indexOf(pattern.firstDayOfWeek ?? 'sunday');
        const weekStart = start - ((weekdayOf(start) - first + 7) % 7) + step * 7 * interval;
        const offsets = (pattern.daysOfWeek ?? [])
          .map((d) => (WEEKDAYS.indexOf(d) - first + 7) % 7)
          .sort((a, b) => a - b);
        for (const offset of offsets) {
          more = emit(weekStart + offset);
          if (!more) break;
        }
        break;
      }
      case 'absoluteMonthly':
      case 'relativeMonthly': {
        const months = month0 + step * interval;
        const year = year0 + Math.floor(months / 12);
        const month = months % 12;
        more = emit(
          pattern.type === 'absoluteMonthly'
            ? absoluteDay(year, month, pattern.dayOfMonth ?? 1, options)
            : relativeDay(year, month, pattern.daysOfWeek ?? [], pattern.index),
        );
        if (more && dayOf(year, month, 1) > stop) more = false;
        break;
      }
      case 'absoluteYearly':
      case 'relativeYearly': {
        const year = year0 + step * interval;
        const month = (pattern.month ?? 1) - 1;
        more = emit(
          pattern.type === 'absoluteYearly'
            ? absoluteDay(year, month, pattern.dayOfMonth ?? 1, options)
            : relativeDay(year, month, pattern.daysOfWeek ?? [], pattern.index),
        );
        if (more && dayOf(year, month, 1) > stop) more = false;
        break;
      }
    }
    if (!more || out.length >= count) break;
  }
  return out;
}
