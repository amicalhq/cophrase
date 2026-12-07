// SPDX-License-Identifier: AGPL-3.0-only

// A brute-force RFC 5545 reference expander for tests: for each FREQ period it lists every
// candidate (day, hour) in the period, keeps those that pass every BY part (with the defaults RFC
// 5545 derives from DTSTART), applies BYSETPOS, and walks periods by INTERVAL. Slow and simple on
// purpose; it covers DAILY, WEEKLY, MONTHLY, YEARLY and HOURLY with BYMONTH, BYYEARDAY,
// BYMONTHDAY, BYDAY (ordinals in month or year scope), BYHOUR, BYSETPOS, INTERVAL, WKST and
// COUNT. Wall-clock times only (no zones), as naive milliseconds.

import {
  DAY_MS,
  HOUR_MS,
  daysInMonth,
  fromNaiveMs,
  isLeapYear,
  toNaiveMs,
  type LocalDateTime,
} from './local.ts';

const CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export interface ReferenceRule {
  readonly freq: 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  readonly interval: number;
  readonly count?: number;
  readonly wkst: number;
  readonly byMonth?: readonly number[];
  readonly byYearDay?: readonly number[];
  readonly byMonthDay?: readonly number[];
  readonly byDay?: readonly { pos: number | null; weekday: number }[];
  readonly byHour?: readonly number[];
  readonly bySetPos?: readonly number[];
}

export function parseReferenceRule(value: string): ReferenceRule {
  const parts = new Map(value.split(';').map((t) => t.split('=') as [string, string]));
  const ints = (key: string) => parts.get(key)?.split(',').map(Number);
  const byDay = parts
    .get('BYDAY')
    ?.split(',')
    .map((item) => {
      const m = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(item);
      if (!m) throw new Error(item);
      return {
        pos: m[1] === undefined ? null : Number(m[1]),
        weekday: CODES.indexOf(m[2] as string),
      };
    });
  return {
    freq: parts.get('FREQ') as ReferenceRule['freq'],
    interval: Number(parts.get('INTERVAL') ?? 1),
    ...(parts.has('COUNT') ? { count: Number(parts.get('COUNT')) } : {}),
    wkst: CODES.indexOf(parts.get('WKST') ?? 'MO'),
    ...(ints('BYMONTH') ? { byMonth: ints('BYMONTH') } : {}),
    ...(ints('BYYEARDAY') ? { byYearDay: ints('BYYEARDAY') } : {}),
    ...(ints('BYMONTHDAY') ? { byMonthDay: ints('BYMONTHDAY') } : {}),
    ...(byDay ? { byDay } : {}),
    ...(ints('BYHOUR') ? { byHour: ints('BYHOUR') } : {}),
    ...(ints('BYSETPOS') ? { bySetPos: ints('BYSETPOS') } : {}),
  };
}

function weekdayOfNaive(ms: number): number {
  return new Date(ms).getUTCDay();
}

function dayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** Days (naive midnight ms) of one FREQ period at index k from DTSTART. */
function periodDays(rule: ReferenceRule, dtstart: LocalDateTime, k: number): number[] {
  const step = k * rule.interval;
  const days: number[] = [];
  const pushRange = (from: number, count: number) => {
    for (let i = 0; i < count; i += 1) days.push(from + i * DAY_MS);
  };
  switch (rule.freq) {
    case 'YEARLY': {
      const y = dtstart.year + step;
      pushRange(
        toNaiveMs({ year: y, month: 1, day: 1, hour: 0, minute: 0, second: 0 }),
        isLeapYear(y) ? 366 : 365,
      );
      break;
    }
    case 'MONTHLY': {
      const index = dtstart.year * 12 + (dtstart.month - 1) + step;
      const y = Math.floor(index / 12);
      const m = (index % 12) + 1;
      pushRange(
        toNaiveMs({ year: y, month: m, day: 1, hour: 0, minute: 0, second: 0 }),
        daysInMonth(y, m),
      );
      break;
    }
    case 'WEEKLY': {
      const start = dayStart(toNaiveMs(dtstart));
      const back = (weekdayOfNaive(start) - rule.wkst + 7) % 7;
      pushRange(start - back * DAY_MS + step * 7 * DAY_MS, 7);
      break;
    }
    case 'DAILY':
      days.push(dayStart(toNaiveMs(dtstart)) + step * DAY_MS);
      break;
    case 'HOURLY':
      days.push(dayStart(toNaiveMs(dtstart) + step * HOUR_MS));
      break;
  }
  return days;
}

function passesDay(rule: ReferenceRule, dtstart: LocalDateTime, day: number): boolean {
  const local = fromNaiveMs(day);
  const dim = daysInMonth(local.year, local.month);
  const yearStart = toNaiveMs({
    year: local.year,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
  });
  const diy = isLeapYear(local.year) ? 366 : 365;
  const yearDay = Math.round((day - yearStart) / DAY_MS) + 1;
  const weekday = weekdayOfNaive(day);
  const freq = rule.freq;
  if (rule.byMonth && !rule.byMonth.includes(local.month)) return false;
  if (
    rule.byYearDay &&
    !rule.byYearDay.some((v) => (v > 0 ? v === yearDay : diy + v + 1 === yearDay))
  )
    return false;
  if (
    rule.byMonthDay &&
    !rule.byMonthDay.some((v) => (v > 0 ? v === local.day : dim + v + 1 === local.day))
  ) {
    return false;
  }
  if (rule.byDay) {
    const monthScope = freq === 'MONTHLY' || (freq === 'YEARLY' && rule.byMonth !== undefined);
    const ok = rule.byDay.some((entry) => {
      if (entry.weekday !== weekday) return false;
      if (entry.pos === null) return true;
      const seen = monthScope
        ? Math.floor((local.day - 1) / 7) + 1
        : Math.floor((yearDay - 1) / 7) + 1;
      const total = monthScope
        ? seen + Math.floor((dim - local.day) / 7)
        : seen + Math.floor((diy - yearDay) / 7);
      return entry.pos > 0 ? entry.pos === seen : total + entry.pos + 1 === seen;
    });
    if (!ok) return false;
  }
  // Defaults RFC 5545 takes from DTSTART when the rule leaves the day out.
  const hasDay = rule.byYearDay || rule.byMonthDay || rule.byDay;
  if (freq === 'YEARLY' && !hasDay) {
    if (!rule.byMonth && local.month !== dtstart.month) return false;
    if (local.day !== dtstart.day) return false;
  }
  if (freq === 'MONTHLY' && !hasDay && local.day !== dtstart.day) return false;
  if (freq === 'WEEKLY' && !rule.byDay && weekday !== weekdayOfNaive(dayStart(toNaiveMs(dtstart))))
    return false;
  return true;
}

/** Occurrence starts (naive ms) in `[from, to)`, DTSTART first and counted. */
export function referenceExpand(
  ruleValue: string,
  dtstart: LocalDateTime,
  from: number,
  to: number,
  maxPeriods = 200_000,
): number[] {
  const rule = parseReferenceRule(ruleValue);
  const start = toNaiveMs(dtstart);
  const timeOfDay = start - dayStart(start);
  const minuteSecond = timeOfDay % HOUR_MS;
  const out: number[] = [start];
  let emitted = 1;
  for (let k = 0; k < maxPeriods; k += 1) {
    let candidates: number[] = [];
    for (const day of periodDays(rule, dtstart, k)) {
      if (!passesDay(rule, dtstart, day)) continue;
      if (rule.freq === 'HOURLY') {
        const at = start + k * rule.interval * HOUR_MS;
        const hour = fromNaiveMs(at).hour;
        if (!rule.byHour || rule.byHour.includes(hour)) candidates.push(at);
      } else if (rule.byHour) {
        for (const h of [...rule.byHour].sort((a, b) => a - b))
          candidates.push(day + h * HOUR_MS + minuteSecond);
      } else {
        candidates.push(day + timeOfDay);
      }
    }
    candidates.sort((a, b) => a - b);
    if (rule.bySetPos) {
      const n = candidates.length;
      const set = candidates;
      candidates = [
        ...new Set(
          rule.bySetPos
            .map((p) => (p > 0 ? set[p - 1] : set[n + p]))
            .filter((v) => v !== undefined),
        ),
      ].sort((a, b) => a - b);
    }
    const periodFirst = periodDays(rule, dtstart, k)[0] as number;
    if (periodFirst >= to + DAY_MS) break;
    for (const at of candidates) {
      if (at <= start) continue;
      if (rule.count !== undefined && emitted >= rule.count)
        return out.filter((v) => v >= from && v < to);
      emitted += 1;
      if (at >= to) return out.filter((v) => v >= from && v < to);
      out.push(at);
    }
  }
  return out.filter((v) => v >= from && v < to);
}
