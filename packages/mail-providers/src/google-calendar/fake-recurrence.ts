// SPDX-License-Identifier: AGPL-3.0-only

// Recurrence expansion for the Google Calendar fake only (the product expands with ical.js in the
// calendar module). Covers what tests write: RRULE with FREQ DAILY/WEEKLY/MONTHLY/YEARLY,
// INTERVAL, COUNT, UNTIL and plain BYDAY on weekly rules, plus RDATE and EXDATE values. All
// arithmetic is in UTC: a series in a zone with DST keeps its UTC time across transitions here,
// unlike Google. Other rule parts are ignored.

const DAY = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const MAX_ITERATIONS = 100_000;

/** `YYYYMMDD` or `YYYYMMDDTHHMMSS[Z]` (read as UTC) → epoch ms, or null. */
export function parseIcsStamp(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(value.trim());
  if (!match) return null;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4] ?? 0),
    Number(match[5] ?? 0),
    Number(match[6] ?? 0),
  );
}

function valuesOf(line: string): number[] {
  const colon = line.indexOf(':');
  return line
    .slice(colon + 1)
    .split(',')
    .map(parseIcsStamp)
    .filter((ms): ms is number => ms !== null);
}

export interface ParsedRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count: number | null;
  untilMs: number | null;
  byDay: number[] | null;
}

export function parseRule(line: string): ParsedRule | null {
  if (!/^RRULE:/i.test(line)) return null;
  const parts = new Map(
    line
      .slice(6)
      .split(';')
      .map((part) => {
        const [key = '', value = ''] = part.split('=');
        return [key.toUpperCase(), value.toUpperCase()] as const;
      }),
  );
  const freq = parts.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
    return null;
  }
  const interval = Math.max(1, Number.parseInt(parts.get('INTERVAL') ?? '1', 10) || 1);
  const count = parts.has('COUNT') ? Number.parseInt(parts.get('COUNT')!, 10) : null;
  const until = parts.get('UNTIL');
  const byDay = parts.get('BYDAY');
  return {
    freq,
    interval,
    count: count !== null && Number.isFinite(count) ? count : null,
    untilMs: until ? parseIcsStamp(until) : null,
    byDay: byDay
      ? byDay
          .split(',')
          .map((code) => WEEKDAYS.indexOf(code.replace(/^[+-]?\d+/, '')))
          .filter((day) => day >= 0)
      : null,
  };
}

/** Whether every line is one Google accepts in `recurrence` (and the RRULE has a FREQ we read). */
export function validRecurrence(lines: readonly string[]): boolean {
  return lines.every((line) => {
    if (/^RRULE:/i.test(line)) return parseRule(line) !== null;
    return /^(RDATE|EXDATE|EXRULE)[;:]/i.test(line);
  });
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * Occurrence starts of a series from `startMs` up to `limitMs` (inclusive), sorted, without
 * EXDATEs. COUNT counts occurrences before EXDATEs are removed (RFC 5545).
 */
export function expandSeries(startMs: number, lines: readonly string[], limitMs: number): number[] {
  const rule = lines.map(parseRule).find((r): r is ParsedRule => r !== null);
  const out = new Set<number>();
  if (!rule) out.add(startMs);
  else {
    const start = new Date(startMs);
    const timeOfDay =
      startMs - Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
    let produced = 0;
    const emit = (candidate: number): boolean => {
      if (candidate < startMs) return true;
      if (rule.untilMs !== null && candidate > rule.untilMs) return false;
      if (candidate > limitMs) return false;
      if (rule.count !== null && produced >= rule.count) return false;
      produced += 1;
      out.add(candidate);
      return true;
    };
    let iterations = 0;
    outer: for (let step = 0; iterations < MAX_ITERATIONS; step += 1) {
      iterations += 1;
      if (rule.freq === 'DAILY') {
        if (!emit(startMs + step * rule.interval * DAY)) break;
      } else if (rule.freq === 'WEEKLY') {
        const weekday = start.getUTCDay();
        // Weeks start on Monday (WKST=MO, Google's default).
        const weekStart = startMs - timeOfDay - ((weekday + 6) % 7) * DAY;
        const days = [...new Set(rule.byDay ?? [weekday])].sort(
          (a, b) => ((a + 6) % 7) - ((b + 6) % 7),
        );
        for (const day of days) {
          const candidate =
            weekStart + step * rule.interval * 7 * DAY + ((day + 6) % 7) * DAY + timeOfDay;
          if (!emit(candidate)) break outer;
        }
      } else {
        const months = rule.freq === 'MONTHLY' ? step * rule.interval : step * rule.interval * 12;
        const year = start.getUTCFullYear() + Math.floor((start.getUTCMonth() + months) / 12);
        const month = (start.getUTCMonth() + months) % 12;
        if (start.getUTCDate() > daysInMonth(year, month)) continue;
        if (!emit(Date.UTC(year, month, start.getUTCDate()) + timeOfDay)) break;
      }
    }
  }
  for (const line of lines) {
    if (/^RDATE[;:]/i.test(line)) for (const ms of valuesOf(line)) if (ms <= limitMs) out.add(ms);
  }
  for (const line of lines) {
    if (/^EXDATE[;:]/i.test(line)) for (const ms of valuesOf(line)) out.delete(ms);
  }
  return [...out].sort((a, b) => a - b);
}
