// SPDX-License-Identifier: AGPL-3.0-only

// Formatting for floating times (wall clock in the display zone, carried as UTC fields), so every
// formatter here reads them in UTC. Locale follows the browser.
import type { CalendarFormatters } from '@cophrase/ui';

const utc = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...options });

const hourFormat = utc({ hour: 'numeric' });
const timeFormat = utc({ hour: 'numeric', minute: '2-digit' });
const weekdayShort = utc({ weekday: 'short' });
const weekdayNarrow = utc({ weekday: 'narrow' });
const dayLong = utc({ weekday: 'long', month: 'long', day: 'numeric' });
const dayLongYear = utc({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const monthYear = utc({ month: 'long', year: 'numeric' });
const monthShort = utc({ month: 'short', day: 'numeric' });
const monthShortYear = utc({ month: 'short', day: 'numeric', year: 'numeric' });

export const calendarFormat: CalendarFormatters = {
  hour: (minutes) => hourFormat.format(minutes * 60_000),
  time: (floating) => timeFormat.format(floating),
  weekdayShort: (floating) => weekdayShort.format(floating),
  dayOfMonth: (floating) => String(new Date(floating).getUTCDate()),
  dayLong: (floating) => dayLong.format(floating),
};

export const formatMonth = (floating: number) => monthYear.format(floating);
export const formatWeekdayNarrow = (floating: number) => weekdayNarrow.format(floating);

/** The toolbar title for a view's visible range. */
export function periodTitle(view: string, start: number, end: number, anchor: number): string {
  if (view === 'month') return monthYear.format(anchor);
  if (view === 'day') return dayLongYear.format(start);
  const last = end - 86_400_000;
  const sameYear = new Date(start).getUTCFullYear() === new Date(last).getUTCFullYear();
  const sameMonth = sameYear && new Date(start).getUTCMonth() === new Date(last).getUTCMonth();
  if (sameMonth) return monthYear.format(start);
  return `${(sameYear ? monthShort : monthShortYear).format(start)} – ${monthShortYear.format(last)}`;
}

/** "Wednesday, November 4 · 2:00 – 3:00 PM" for the inspector. */
export function whenText(start: number, end: number, allDay: boolean): string {
  if (allDay) {
    const last = end - 86_400_000;
    return last <= start
      ? dayLong.format(start)
      : `${dayLong.format(start)} – ${dayLong.format(last)}`;
  }
  const sameDay = Math.floor(start / 86_400_000) === Math.floor((end - 1) / 86_400_000);
  if (sameDay)
    return `${dayLong.format(start)} · ${timeFormat.format(start)} – ${timeFormat.format(end)}`;
  return `${dayLong.format(start)} ${timeFormat.format(start)} – ${dayLong.format(end)} ${timeFormat.format(end)}`;
}

/** Short zone label for the hour column ("GMT-5", "UTC"). */
export function zoneLabel(timeZone: string, at: number): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName');
    return part?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

/** `HH:MM` of a floating time (for time inputs). */
export function hhmm(floating: number): string {
  return new Date(floating).toISOString().slice(11, 16);
}
