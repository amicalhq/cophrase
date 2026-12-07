// SPDX-License-Identifier: AGPL-3.0-only

// Snooze times: presets in the user's time zone and custom wall-clock times converted to
// instants. Snooze has no provider API; the server wakes the thread at `until`.

/** Offset of `timeZone` from UTC at `instant`, in ms (positive east of Greenwich). */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant of a wall-clock time in `timeZone`; a time skipped by DST moves forward. */
export function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = wall - zoneOffsetMs(wall, timeZone);
  const second = wall - zoneOffsetMs(first, timeZone);
  return new Date(Math.max(first, second));
}

export interface WallClock {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday. */
  weekday: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The wall clock at `instant` in `timeZone`. */
export function wallClock(instant: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: WEEKDAYS.indexOf(get('weekday')),
  };
}

/** The calendar date `days` after a wall-clock date (time zone independent). */
function addDays(clock: Pick<WallClock, 'year' | 'month' | 'day'>, days: number) {
  const d = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export type SnoozePresetKey = 'later_today' | 'tomorrow' | 'this_weekend' | 'next_week';

export interface SnoozePreset {
  key: SnoozePresetKey;
  label: string;
  until: Date;
}

/** Hour of day presets wake at (morning). */
export const SNOOZE_MORNING_HOUR = 8;

/**
 * Presets from `now` in `timeZone`: later today (three hours on, on the hour, while it is still
 * before 21:00), tomorrow morning, this weekend (Saturday morning, on weekdays) and next week
 * (Monday morning).
 */
export function snoozePresets(now: Date, timeZone: string): SnoozePreset[] {
  const clock = wallClock(now, timeZone);
  const at = (date: { year: number; month: number; day: number }, hour: number) =>
    zonedInstant(date.year, date.month, date.day, hour, 0, timeZone);
  const out: SnoozePreset[] = [];
  const laterHour = clock.hour + 3 + (clock.minute > 0 ? 1 : 0);
  if (laterHour <= 21)
    out.push({ key: 'later_today', label: 'Later today', until: at(clock, laterHour) });
  out.push({
    key: 'tomorrow',
    label: 'Tomorrow',
    until: at(addDays(clock, 1), SNOOZE_MORNING_HOUR),
  });
  if (clock.weekday >= 1 && clock.weekday <= 5) {
    out.push({
      key: 'this_weekend',
      label: 'This weekend',
      until: at(addDays(clock, 6 - clock.weekday), SNOOZE_MORNING_HOUR),
    });
  }
  const toMonday = (8 - clock.weekday) % 7 || 7;
  out.push({
    key: 'next_week',
    label: 'Next week',
    until: at(addDays(clock, toMonday), SNOOZE_MORNING_HOUR),
  });
  return out;
}

/**
 * A custom snooze time: `date` (YYYY-MM-DD) and `time` (HH:MM) in `timeZone`. Undefined when
 * either is malformed or the instant is not in the future.
 */
export function customSnooze(
  date: string,
  time: string,
  timeZone: string,
  now: Date = new Date(),
): Date | undefined {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return undefined;
  const [year, month, day, hour, minute] = [d[1], d[2], d[3], t[1], t[2]].map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined;
  const until = zonedInstant(year, month, day, hour, minute, timeZone);
  // Reject dates that rolled over (31 February).
  const check = wallClock(until, timeZone);
  if (check.year !== year || check.month !== month || check.day !== day) return undefined;
  return until.getTime() > now.getTime() ? until : undefined;
}

/** "Tue 8:00 AM" (this week) or "Tue, Nov 10, 8:00 AM", in `timeZone`. */
export function formatSnoozeTime(
  until: Date,
  now: Date,
  timeZone: string,
  locale?: string,
): string {
  const soon = until.getTime() - now.getTime() < 6 * 86_400_000;
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'short',
    ...(soon ? {} : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  }).format(until);
}

/** The device's time zone. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
