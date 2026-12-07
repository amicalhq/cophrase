// SPDX-License-Identifier: AGPL-3.0-only

// Which reminders an instance has and when each fires: the event's own reminders, or the
// calendar's defaults when the event uses them (Google `useDefault`); Graph events always carry
// their own. Only `popup` reminders notify here (`email` ones are the provider's to send).
import type { CalendarInstance, EventReminders } from '@cophrase/contracts';
import { parseDate, zonedToInstant } from '../time/index.ts';

const MINUTE_MS = 60_000;

/** Instance kinds and states that never remind. */
export function remindsAtAll(instance: CalendarInstance): boolean {
  return (
    instance.status !== 'cancelled' &&
    instance.selfResponse !== 'declined' &&
    // A free/busy-only calendar shows blocks without details: nothing to remind about.
    !instance.busyOnly &&
    // Not stored (read through from the provider): no row to log against.
    !instance.readThrough &&
    instance.eventType !== 'workingLocation'
  );
}

/** The instant an instance starts; all-day instances start at midnight of their date in `zone`. */
export function startInstant(instance: CalendarInstance, zone: string): Date {
  return 'date' in instance.start
    ? zonedToInstant(parseDate(instance.start.date), zone)
    : new Date(instance.start.instant);
}

/**
 * The instance's start as the `reminder_log` key: the instant for timed instances, midnight UTC
 * of the date for all-day ones, so a change of the user's time zone never re-fires an all-day
 * reminder (its fire time moves with the zone, its identity does not).
 */
export function logStart(instance: CalendarInstance, startMs: number): number {
  return 'date' in instance.start ? Date.parse(`${instance.start.date}T00:00:00Z`) : startMs;
}

/** The instance's start date (`YYYY-MM-DD`) in `zone`: the day a click on its reminder opens. */
export function startDate(instance: CalendarInstance, startMs: number, zone: string): string {
  if ('date' in instance.start) return instance.start.date;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(startMs));
}

/** The distinct popup offsets (minutes before the start) in effect for an event. */
export function popupOffsets(
  reminders: EventReminders,
  calendarDefaults: readonly { method: 'popup' | 'email'; minutes: number }[],
): number[] {
  const source = reminders.useDefault ? calendarDefaults : reminders.overrides;
  const offsets = new Set<number>();
  for (const reminder of source) {
    if (reminder.method === 'popup') offsets.add(reminder.minutes);
  }
  return [...offsets].sort((a, b) => a - b);
}

export interface ReminderCandidate {
  startMs: number;
  offsetMinutes: number;
  fireAtMs: number;
}

/** Each offset with its fire time. */
export function candidatesFor(startMs: number, offsets: readonly number[]): ReminderCandidate[] {
  return offsets.map((offsetMinutes) => ({
    startMs,
    offsetMinutes,
    fireAtMs: startMs - offsetMinutes * MINUTE_MS,
  }));
}
