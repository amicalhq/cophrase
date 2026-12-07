// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Graph `patternedRecurrence` ↔ RRULE. Graph patterns are (almost) a subset of RRULE;
// an RRULE converts to Graph only when it lies inside that subset, and the recurrence editor only
// offers rules inside it, so a series created here is expressible on both providers.
//
// Month ends: for `absoluteMonthly` day 29–31 and `absoluteYearly` February 29, Outlook places
// the occurrence on the last day of shorter months, which plain BYMONTHDAY does not (it skips
// those months). Day 31 and February 29 convert exactly as BYMONTHDAY=-1 (the last day). Monthly
// day 30 and 29 do have exact RRULEs (BYMONTHDAY=28,29,30;BYSETPOS=-1 and BYMONTHDAY=28,29;
// BYSETPOS=-1), but ical.js expands BYSETPOS over month days wrongly, so local expansion would
// refuse them (`unsupported_rule`); they convert to BYMONTHDAY=29/30 with `exact: false`, and
// those RRULEs are outside the editor's subset.
//
// Week start: Graph's `firstDayOfWeek` defaults to Sunday and RFC 5545's WKST to Monday, so a
// weekly pattern without `firstDayOfWeek` converts with WKST=SU.
//
// UNTIL is the end date's last second in `range.recurrenceTimeZone` when that resolves (IANA or
// Windows name), else in the series' zone. Which of the two Graph sends there for Outlook-made
// series is a live check for the Graph adapter.

import {
  addDays,
  atSecondOfDay,
  daysInMonth,
  formatDate,
  parseDate,
  secondOfDay,
  weekdayOf,
  type CalendarDate,
  type LocalDateTime,
} from './local.ts';
import { parseRecurrence } from './recurrence.ts';
import { resolveTimeZone } from './zones.ts';
import { instantToZoned, zonedToInstant } from './zoned.ts';

export type GraphDayOfWeek =
  'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday';

export type GraphWeekIndex = 'first' | 'second' | 'third' | 'fourth' | 'last';

export type GraphPatternType =
  'daily' | 'weekly' | 'absoluteMonthly' | 'relativeMonthly' | 'absoluteYearly' | 'relativeYearly';

export interface GraphRecurrencePattern {
  readonly type: GraphPatternType;
  readonly interval: number;
  readonly month?: number;
  readonly dayOfMonth?: number;
  readonly daysOfWeek?: readonly GraphDayOfWeek[];
  readonly firstDayOfWeek?: GraphDayOfWeek;
  readonly index?: GraphWeekIndex;
}

export interface GraphRecurrenceRange {
  readonly type: 'endDate' | 'noEnd' | 'numbered';
  readonly startDate: CalendarDate;
  readonly endDate?: CalendarDate;
  readonly numberOfOccurrences?: number;
  readonly recurrenceTimeZone?: string;
}

export interface GraphPatternedRecurrence {
  readonly pattern: GraphRecurrencePattern;
  readonly range: GraphRecurrenceRange;
}

/** Where a series starts, which RRULE needs (DTSTART) and Graph needs (`range.startDate`). */
export interface SeriesAnchor {
  readonly allDay: boolean;
  /** The local date of the first occurrence. */
  readonly startDate: CalendarDate;
  /** Seconds past local midnight of the start (0 for all-day). */
  readonly startSecondOfDay: number;
  /** The series' IANA zone; null reads UNTIL as floating (or UTC when it carries `Z`). */
  readonly timeZone: string | null;
}

export const GRAPH_DAYS: readonly GraphDayOfWeek[] = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];
const CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
const INDEX_POS: Record<GraphWeekIndex, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  last: -1,
};
const POS_INDEX = new Map<number, GraphWeekIndex>(
  Object.entries(INDEX_POS).map(([k, v]) => [v, k as GraphWeekIndex]),
);

function dayCode(day: GraphDayOfWeek): string {
  return CODES[GRAPH_DAYS.indexOf(day)] as string;
}

function sortDays(days: readonly GraphDayOfWeek[]): GraphDayOfWeek[] {
  return [...new Set(days)].sort((a, b) => GRAPH_DAYS.indexOf(a) - GRAPH_DAYS.indexOf(b));
}

function compact(date: CalendarDate): string {
  return date.replaceAll('-', '');
}

function compactDateTime(local: LocalDateTime): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${compact(formatDate(local))}T${p(local.hour)}${p(local.minute)}${p(local.second)}`;
}

function isGraphDay(value: unknown): value is GraphDayOfWeek {
  return typeof value === 'string' && (GRAPH_DAYS as readonly string[]).includes(value);
}

export type GraphToRruleResult =
  | {
      readonly ok: true;
      /** An `RRULE:` line. */
      readonly rrule: string;
      /** False where Outlook's month-end placement has no exact RRULE (see the module note). */
      readonly exact: boolean;
    }
  | { readonly ok: false; readonly reason: 'invalid_pattern' | 'invalid_range' };

const LEAP_YEAR = 2000;

/** Converts a Graph recurrence to an RRULE line. */
export function graphToRrule(
  recurrence: GraphPatternedRecurrence,
  anchor: SeriesAnchor,
): GraphToRruleResult {
  const { pattern, range } = recurrence;
  const parts: string[] = [];
  let exact = true;
  const interval = pattern.interval;
  if (!Number.isInteger(interval) || interval < 1) return { ok: false, reason: 'invalid_pattern' };
  const relative = (): string[] | null => {
    const days = sortDays(pattern.daysOfWeek ?? []);
    if (days.length === 0 || !days.every(isGraphDay)) return null;
    const pos = INDEX_POS[pattern.index ?? 'first'];
    if (pos === undefined) return null;
    if (days.length === 1) return [`BYDAY=${pos}${dayCode(days[0] as GraphDayOfWeek)}`];
    return [`BYDAY=${days.map(dayCode).join(',')}`, `BYSETPOS=${pos}`];
  };
  switch (pattern.type) {
    case 'daily':
      parts.push('FREQ=DAILY');
      break;
    case 'weekly': {
      const days = sortDays(pattern.daysOfWeek ?? []);
      if (days.length === 0 || !days.every(isGraphDay))
        return { ok: false, reason: 'invalid_pattern' };
      parts.push('FREQ=WEEKLY', `BYDAY=${days.map(dayCode).join(',')}`);
      break;
    }
    case 'absoluteMonthly': {
      const day = pattern.dayOfMonth ?? 0;
      if (!Number.isInteger(day) || day < 1 || day > 31)
        return { ok: false, reason: 'invalid_pattern' };
      if (day === 31) parts.push('FREQ=MONTHLY', 'BYMONTHDAY=-1');
      else {
        parts.push('FREQ=MONTHLY', `BYMONTHDAY=${day}`);
        if (day > 28) exact = false;
      }
      break;
    }
    case 'relativeMonthly': {
      const rel = relative();
      if (!rel) return { ok: false, reason: 'invalid_pattern' };
      parts.push('FREQ=MONTHLY', ...rel);
      break;
    }
    case 'absoluteYearly': {
      const month = pattern.month ?? 0;
      const day = pattern.dayOfMonth ?? 0;
      if (!Number.isInteger(month) || month < 1 || month > 12)
        return { ok: false, reason: 'invalid_pattern' };
      if (!Number.isInteger(day) || day < 1 || day > daysInMonth(LEAP_YEAR, month)) {
        return { ok: false, reason: 'invalid_pattern' };
      }
      parts.push(
        'FREQ=YEARLY',
        `BYMONTH=${month}`,
        `BYMONTHDAY=${month === 2 && day === 29 ? -1 : day}`,
      );
      break;
    }
    case 'relativeYearly': {
      const month = pattern.month ?? 0;
      const rel = relative();
      if (!rel || !Number.isInteger(month) || month < 1 || month > 12) {
        return { ok: false, reason: 'invalid_pattern' };
      }
      parts.push('FREQ=YEARLY', `BYMONTH=${month}`, ...rel);
      break;
    }
    default:
      return { ok: false, reason: 'invalid_pattern' };
  }
  if (interval > 1) parts.splice(1, 0, `INTERVAL=${interval}`);
  if (pattern.type === 'weekly') {
    const firstDay = pattern.firstDayOfWeek ?? 'sunday';
    if (!isGraphDay(firstDay)) return { ok: false, reason: 'invalid_pattern' };
    if (firstDay !== 'monday') parts.push(`WKST=${dayCode(firstDay)}`);
  }
  switch (range.type) {
    case 'noEnd':
      break;
    case 'numbered': {
      const count = range.numberOfOccurrences ?? 0;
      if (!Number.isInteger(count) || count < 1) return { ok: false, reason: 'invalid_range' };
      parts.push(`COUNT=${count}`);
      break;
    }
    case 'endDate': {
      let endDate: LocalDateTime;
      try {
        endDate = parseDate(range.endDate ?? '');
      } catch {
        return { ok: false, reason: 'invalid_range' };
      }
      const rangeZone = resolveTimeZone(range.recurrenceTimeZone);
      const zoned = rangeZone === null ? anchor : { ...anchor, timeZone: rangeZone };
      parts.push(`UNTIL=${untilValue(formatDate(endDate), zoned)}`);
      break;
    }
    default:
      return { ok: false, reason: 'invalid_range' };
  }
  return { ok: true, rrule: `RRULE:${parts.join(';')}`, exact };
}

/** UNTIL for an inclusive end date: the date (all-day) or the last second of it in the zone. */
function untilValue(endDate: CalendarDate, anchor: SeriesAnchor): string {
  if (anchor.allDay) return compact(endDate);
  const last = atSecondOfDay(endDate, 86_399);
  if (anchor.timeZone === null) return compactDateTime(last);
  return `${compactDateTime(instantToZoned(zonedToInstant(last, anchor.timeZone), 'UTC'))}Z`;
}

export type GraphSubsetReason =
  | 'invalid_rule'
  | 'unsupported_frequency'
  | 'unsupported_part'
  | 'unsupported_combination'
  | 'month_day_clamp'
  | 'start_not_in_pattern';

export type RruleToGraphResult =
  | { readonly ok: true; readonly recurrence: GraphPatternedRecurrence }
  | { readonly ok: false; readonly reason: GraphSubsetReason };

const UNSUPPORTED_PARTS = ['BYSECOND', 'BYMINUTE', 'BYHOUR', 'BYYEARDAY', 'BYWEEKNO'];

function parseRuleParts(value: string): Map<string, string> | null {
  const parts = new Map<string, string>();
  for (const token of value.split(';')) {
    if (token.length === 0) continue;
    const eq = token.indexOf('=');
    if (eq <= 0) return null;
    const key = token.slice(0, eq).toUpperCase();
    if (parts.has(key)) return null;
    parts.set(key, token.slice(eq + 1).toUpperCase());
  }
  return parts;
}

interface ByDay {
  readonly pos: number | null;
  readonly day: GraphDayOfWeek;
}

function parseByDay(value: string): ByDay[] | null {
  const out: ByDay[] = [];
  for (const item of value.split(',')) {
    const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item);
    if (!match) return null;
    out.push({
      pos: match[1] === undefined ? null : Number(match[1]),
      day: GRAPH_DAYS[CODES.indexOf(match[2] as (typeof CODES)[number])] as GraphDayOfWeek,
    });
  }
  return out;
}

function parseIntList(value: string): number[] | null {
  const list = value.split(',').map((v) => Number(v));
  return list.every((n) => Number.isInteger(n)) ? list : null;
}

/** The inclusive end date implied by UNTIL for a series that starts at `anchor`. */
function endDateFromUntil(until: string, anchor: SeriesAnchor): CalendarDate | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(until);
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  if (match[4] === undefined || anchor.allDay) return date;
  let local: LocalDateTime = {
    ...parseDate(date),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6]),
  };
  if (match[7] === 'Z') {
    const instant = new Date(
      Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second),
    );
    local = instantToZoned(instant, anchor.timeZone ?? 'UTC');
  }
  const endDate = formatDate(local);
  return anchor.startSecondOfDay > secondOfDay(local) ? addDays(endDate, -1) : endDate;
}

/**
 * Converts an RRULE (line or bare value) to a Graph recurrence when it lies inside Graph's subset:
 * DAILY, WEEKLY with plain BYDAY, MONTHLY on a day 1–28 or the last day, MONTHLY on the
 * first–fourth or last of some weekdays, the YEARLY equivalents in one BYMONTH, and COUNT or
 * UNTIL. DTSTART must itself match the pattern (Graph starts at the first matching date; RFC 5545
 * always counts DTSTART).
 */
export function rruleToGraph(rule: string, anchor: SeriesAnchor): RruleToGraphResult {
  const value = rule.replace(/^RRULE:/i, '').trim();
  try {
    parseRecurrence([`RRULE:${value}`]);
  } catch {
    return { ok: false, reason: 'invalid_rule' };
  }
  const parts = parseRuleParts(value);
  if (!parts) return { ok: false, reason: 'invalid_rule' };
  const freq = parts.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
    return { ok: false, reason: 'unsupported_frequency' };
  }
  if (UNSUPPORTED_PARTS.some((p) => parts.has(p))) return { ok: false, reason: 'unsupported_part' };
  const interval = parts.has('INTERVAL') ? Number(parts.get('INTERVAL')) : 1;
  if (!Number.isInteger(interval) || interval < 1) return { ok: false, reason: 'invalid_rule' };
  const byDay = parts.has('BYDAY') ? parseByDay(parts.get('BYDAY') as string) : null;
  const byMonthDay = parts.has('BYMONTHDAY')
    ? parseIntList(parts.get('BYMONTHDAY') as string)
    : null;
  const byMonth = parts.has('BYMONTH') ? parseIntList(parts.get('BYMONTH') as string) : null;
  const bySetPos = parts.has('BYSETPOS') ? parseIntList(parts.get('BYSETPOS') as string) : null;
  if ((parts.has('BYDAY') && !byDay) || (parts.has('BYMONTHDAY') && !byMonthDay)) {
    return { ok: false, reason: 'invalid_rule' };
  }
  if ((parts.has('BYMONTH') && !byMonth) || (parts.has('BYSETPOS') && !bySetPos)) {
    return { ok: false, reason: 'invalid_rule' };
  }
  const wkstCode = parts.get('WKST');
  const firstDayOfWeek =
    wkstCode === undefined
      ? 'monday'
      : GRAPH_DAYS[CODES.indexOf(wkstCode as (typeof CODES)[number])];
  if (firstDayOfWeek === undefined) return { ok: false, reason: 'invalid_rule' };
  const start = parseDate(anchor.startDate);

  const relativeFrom = (): Pick<GraphRecurrencePattern, 'daysOfWeek' | 'index'> | null => {
    if (!byDay || byMonthDay) return null;
    if (bySetPos) {
      if (bySetPos.length !== 1 || byDay.some((d) => d.pos !== null)) return null;
      const index = POS_INDEX.get(bySetPos[0] as number);
      return index ? { daysOfWeek: sortDays(byDay.map((d) => d.day)), index } : null;
    }
    if (byDay.length !== 1 || byDay[0]?.pos === null || byDay[0] === undefined) return null;
    const index = POS_INDEX.get(byDay[0].pos);
    return index ? { daysOfWeek: [byDay[0].day], index } : null;
  };

  let pattern: GraphRecurrencePattern;
  if (freq === 'DAILY') {
    if (byMonth || byMonthDay || bySetPos) return { ok: false, reason: 'unsupported_combination' };
    if (byDay) {
      // Every-weekday style DAILY;BYDAY=… equals WEEKLY;BYDAY=… only at interval 1.
      if (interval !== 1 || byDay.some((d) => d.pos !== null)) {
        return { ok: false, reason: 'unsupported_combination' };
      }
      pattern = {
        type: 'weekly',
        interval,
        daysOfWeek: sortDays(byDay.map((d) => d.day)),
        firstDayOfWeek,
      };
    } else {
      pattern = { type: 'daily', interval };
    }
  } else if (freq === 'WEEKLY') {
    if (byMonth || byMonthDay || bySetPos) return { ok: false, reason: 'unsupported_combination' };
    if (byDay?.some((d) => d.pos !== null)) return { ok: false, reason: 'unsupported_combination' };
    const days = byDay
      ? sortDays(byDay.map((d) => d.day))
      : [GRAPH_DAYS[weekdayOf(anchor.startDate)] as GraphDayOfWeek];
    pattern = { type: 'weekly', interval, daysOfWeek: days, firstDayOfWeek };
  } else {
    let month: number | undefined;
    if (freq === 'YEARLY') {
      if (byMonth) {
        if (byMonth.length !== 1 || (byMonth[0] as number) < 1 || (byMonth[0] as number) > 12) {
          return { ok: false, reason: 'unsupported_combination' };
        }
        month = byMonth[0];
      } else {
        // Without BYMONTH, YEARLY BYDAY/BYMONTHDAY mean days of the year or of every month.
        if (byDay || byMonthDay || bySetPos)
          return { ok: false, reason: 'unsupported_combination' };
        month = start.month;
      }
    } else if (byMonth) {
      return { ok: false, reason: 'unsupported_combination' };
    }
    const kind = freq === 'YEARLY' ? 'Yearly' : 'Monthly';
    if (byDay) {
      const rel = relativeFrom();
      if (!rel) return { ok: false, reason: 'unsupported_combination' };
      pattern = { type: `relative${kind}`, interval, ...rel, ...(month ? { month } : {}) };
    } else {
      if (bySetPos) return { ok: false, reason: 'unsupported_combination' };
      if (byMonthDay && byMonthDay.length !== 1) {
        return { ok: false, reason: 'unsupported_combination' };
      }
      const raw = byMonthDay ? (byMonthDay[0] as number) : start.day;
      let day: number;
      if (raw === -1) {
        day = month === undefined ? 31 : daysInMonth(LEAP_YEAR, month);
      } else if (raw >= 1 && raw <= 28) {
        day = raw;
      } else if (
        month !== undefined &&
        month !== 2 &&
        raw >= 29 &&
        raw <= daysInMonth(LEAP_YEAR, month)
      ) {
        // A fixed day 29–31 of a month that always has it.
        day = raw;
      } else {
        return { ok: false, reason: 'month_day_clamp' };
      }
      pattern = { type: `absolute${kind}`, interval, dayOfMonth: day, ...(month ? { month } : {}) };
    }
  }
  if (!matchesGraphPattern(anchor.startDate, pattern)) {
    return { ok: false, reason: 'start_not_in_pattern' };
  }

  const zone = anchor.timeZone === null ? {} : { recurrenceTimeZone: anchor.timeZone };
  let range: GraphRecurrenceRange;
  const count = parts.get('COUNT');
  const until = parts.get('UNTIL');
  if (count !== undefined) {
    const n = Number(count);
    if (!Number.isInteger(n) || n < 1) return { ok: false, reason: 'invalid_rule' };
    range = { type: 'numbered', startDate: anchor.startDate, numberOfOccurrences: n, ...zone };
  } else if (until !== undefined) {
    const endDate = endDateFromUntil(until, anchor);
    if (endDate === null) return { ok: false, reason: 'invalid_rule' };
    range =
      endDate < anchor.startDate
        ? // UNTIL before the first occurrence leaves only DTSTART.
          { type: 'numbered', startDate: anchor.startDate, numberOfOccurrences: 1, ...zone }
        : { type: 'endDate', startDate: anchor.startDate, endDate, ...zone };
  } else {
    range = { type: 'noEnd', startDate: anchor.startDate, ...zone };
  }
  return { ok: true, recurrence: { pattern, range } };
}

function nthWeekdayMatch(
  date: CalendarDate,
  days: readonly GraphDayOfWeek[],
  pos: number,
): boolean {
  const local = parseDate(date);
  const wanted = new Set(days.map((d) => GRAPH_DAYS.indexOf(d)));
  const matches: number[] = [];
  const first = formatDate({ year: local.year, month: local.month, day: 1 });
  const firstWeekday = weekdayOf(first);
  for (let day = 1; day <= daysInMonth(local.year, local.month); day += 1) {
    if (wanted.has((firstWeekday + day - 1) % 7)) matches.push(day);
  }
  const hit = pos === -1 ? matches[matches.length - 1] : matches[pos - 1];
  return hit === local.day;
}

/**
 * Whether `date` is one of the pattern's dates, ignoring the interval (Outlook semantics,
 * including month-end placement for days past a month's end).
 */
export function matchesGraphPattern(date: CalendarDate, pattern: GraphRecurrencePattern): boolean {
  const local = parseDate(date);
  const weekday = GRAPH_DAYS[weekdayOf(date)] as GraphDayOfWeek;
  const pos = INDEX_POS[pattern.index ?? 'first'];
  switch (pattern.type) {
    case 'daily':
      return true;
    case 'weekly':
      return (pattern.daysOfWeek ?? []).includes(weekday);
    case 'absoluteMonthly':
      return local.day === Math.min(pattern.dayOfMonth ?? 0, daysInMonth(local.year, local.month));
    case 'relativeMonthly':
      return nthWeekdayMatch(date, pattern.daysOfWeek ?? [], pos);
    case 'absoluteYearly':
      return (
        local.month === pattern.month &&
        local.day === Math.min(pattern.dayOfMonth ?? 0, daysInMonth(local.year, local.month))
      );
    case 'relativeYearly':
      return local.month === pattern.month && nthWeekdayMatch(date, pattern.daysOfWeek ?? [], pos);
  }
}

/** A Graph recurrence ending on `lastDate` (inclusive), for truncating a series at a split. */
export function truncateGraphRecurrence(
  recurrence: GraphPatternedRecurrence,
  lastDate: CalendarDate,
): GraphPatternedRecurrence {
  const { numberOfOccurrences: _count, endDate: _end, ...range } = recurrence.range;
  return { pattern: recurrence.pattern, range: { ...range, type: 'endDate', endDate: lastDate } };
}
