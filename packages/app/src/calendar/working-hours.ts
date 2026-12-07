// SPDX-License-Identifier: AGPL-3.0-only

// Working hours as the settings screen edits them: one range per weekday (a day may hold more,
// which the screen keeps and says so), on or off per day.
import { WEEKDAYS, type Weekday, type WorkingHours } from '@cophrase/contracts';

export const WEEKDAY_LABELS: Record<Weekday, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

export const DEFAULT_RANGE = { start: '09:00', end: '17:00' } as const;

/** Weekdays in display order for a week starting on `weekStart` (0 Sunday, 1 Monday, 6 Saturday). */
export function orderedWeekdays(weekStart: number): Weekday[] {
  // WEEKDAYS starts on Monday (index 0 = Monday = JS day 1).
  const offset = (weekStart + 6) % 7;
  return [...WEEKDAYS.slice(offset), ...WEEKDAYS.slice(0, offset)];
}

/** Turns a day on (with its last range, else 9–5) or off. */
export function setDayEnabled(
  hours: WorkingHours,
  day: Weekday,
  enabled: boolean,
  remembered?: { start: string; end: string },
): WorkingHours {
  const next: WorkingHours = { ...hours };
  if (enabled) next[day] = hours[day]?.length ? hours[day] : [{ ...(remembered ?? DEFAULT_RANGE) }];
  else delete next[day];
  return next;
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Changes the first range of a day to `range` (edges left out keep their saved value); null
 * when the result is not a valid range (`HH:MM`, end after start), so the screen keeps the
 * input without saving it.
 */
export function setDayRange(
  hours: WorkingHours,
  day: Weekday,
  range: { start?: string | undefined; end?: string | undefined },
): WorkingHours | null {
  const ranges = hours[day] ?? [{ ...DEFAULT_RANGE }];
  const first = {
    start: range.start ?? ranges[0]!.start,
    end: range.end ?? ranges[0]!.end,
  };
  if (!HH_MM.test(first.start) || !HH_MM.test(first.end)) return null;
  if (first.end <= first.start) return null;
  return { ...hours, [day]: [first, ...ranges.slice(1)] };
}

/** "Mon–Fri 9:00–17:00"-style summary for the description line. */
export function workingHoursSummary(hours: WorkingHours): string {
  const days = WEEKDAYS.filter((day) => hours[day]?.length);
  if (days.length === 0) return 'No working hours set';
  return `${days.length} ${days.length === 1 ? 'day' : 'days'} a week`;
}
