// SPDX-License-Identifier: AGPL-3.0-only

// Display-zone math for the calendar screens. Instants from the server become "floating" times:
// milliseconds whose UTC fields are the wall clock in the display zone, so the grid lays out
// days and hours with plain UTC arithmetic and no zone engine. Built on `Intl` (no zone data is
// bundled). A nonexistent local time moves forward by the gap; an ambiguous one takes the first
// instant (RFC 5545 3.3.5), as the server's expansion does.

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The device's IANA zone. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Whether the runtime knows the zone. */
export function isKnownTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** An instant as floating wall-clock milliseconds in `timeZone`. */
export function toFloating(instant: number, timeZone: string): number {
  if (timeZone === 'UTC') return instant;
  const fields: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  const wall = Date.UTC(
    fields.year!,
    fields.month! - 1,
    fields.day,
    fields.hour! % 24,
    fields.minute,
    fields.second,
  );
  return wall + (((instant % 1000) + 1000) % 1000);
}

/** The zone's offset from UTC at an instant, in milliseconds. */
export function offsetAt(instant: number, timeZone: string): number {
  const whole = Math.floor(instant / 1000) * 1000;
  return toFloating(whole, timeZone) - whole;
}

/** Floating wall-clock milliseconds in `timeZone` back to an instant. */
export function fromFloating(floating: number, timeZone: string): number {
  if (timeZone === 'UTC') return floating;
  const before = offsetAt(floating - 12 * HOUR_MS, timeZone);
  const after = offsetAt(floating + 12 * HOUR_MS, timeZone);
  const candidates = [...new Set([before, after])]
    .map((offset) => floating - offset)
    .filter((instant) => toFloating(instant, timeZone) === floating)
    .sort((a, b) => a - b);
  // Ambiguous: the first instant. Nonexistent: the earlier offset, which moves past the gap.
  return candidates[0] ?? floating - before;
}

/** Floating midnight of the day containing `floating`. */
export function startOfDay(floating: number): number {
  return Math.floor(floating / DAY_MS) * DAY_MS;
}

/** `YYYY-MM-DD` of a floating time. */
export function dayKey(floating: number): string {
  return new Date(startOfDay(floating)).toISOString().slice(0, 10);
}

/** Floating midnight of a `YYYY-MM-DD` date. */
export function fromDayKey(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(floating: number): number {
  return new Date(floating).getUTCDay();
}

export function addDays(floating: number, days: number): number {
  return floating + days * DAY_MS;
}

/** Same day of month `months` later, clamped to the month's last day. */
export function addMonths(floating: number, months: number): number {
  const d = new Date(floating);
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes()),
  );
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target.getTime();
}

export function startOfMonth(floating: number): number {
  const d = new Date(floating);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Floating midnight of the week containing `floating`; `weekStartsOn` 0 = Sunday. */
export function startOfWeek(floating: number, weekStartsOn: number): number {
  const day = startOfDay(floating);
  const back = (weekday(day) - weekStartsOn + 7) % 7;
  return addDays(day, -back);
}

/** Minutes since floating midnight. */
export function minutesOfDay(floating: number): number {
  return Math.floor((floating - startOfDay(floating)) / MINUTE_MS);
}

/** First day of the week for a locale (`Intl.Locale#getWeekInfo` where available). */
export function localeWeekStart(locale?: string): number {
  try {
    const loc = new Intl.Locale(
      locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    ) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info) return info.firstDay % 7;
  } catch {
    // Older runtimes: fall through.
  }
  return 0;
}
