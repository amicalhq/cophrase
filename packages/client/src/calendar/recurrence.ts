// SPDX-License-Identifier: AGPL-3.0-only

// The recurrence editor's model: only rules inside Microsoft Graph's pattern subset (daily,
// weekly on some days, monthly on a day 1–28 or the last day, monthly on the first–fourth or
// last weekday, the yearly equivalents, ending never, on a date or after a count), so a series
// made here is expressible on both providers. RRULE text follows the server's canonical form
// (the order Graph → RRULE conversion writes), so a rule round-trips unchanged.
import { DAY_MS, fromDayKey, fromFloating, toFloating } from './zone.ts';

export const RRULE_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export type RruleDay = (typeof RRULE_DAYS)[number];

/** Graph's day order (Sunday first), which RRULE BYDAY lists follow here. */
const DAY_ORDER: Record<RruleDay, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** 1–4 or -1 (last). */
export type WeekOrdinal = 1 | 2 | 3 | 4 | -1;

export type RecurrenceEnd =
  { kind: 'never' } | { kind: 'until'; date: string } | { kind: 'count'; count: number };

export type RecurrenceRule =
  | { freq: 'daily'; interval: number; end: RecurrenceEnd }
  | { freq: 'weekly'; interval: number; days: RruleDay[]; end: RecurrenceEnd }
  | {
      freq: 'monthly';
      interval: number;
      /** Day 1–28, or -1 for the last day. */
      on: { kind: 'day'; day: number } | { kind: 'weekday'; ordinal: WeekOrdinal; day: RruleDay };
      end: RecurrenceEnd;
    }
  | {
      freq: 'yearly';
      interval: number;
      /** 1–12. */
      month: number;
      on: { kind: 'day'; day: number } | { kind: 'weekday'; ordinal: WeekOrdinal; day: RruleDay };
      end: RecurrenceEnd;
    };

export interface SeriesStart {
  /** `YYYY-MM-DD` of the first occurrence, in the event's zone. */
  date: string;
  allDay: boolean;
  /** The event's IANA zone; null writes UNTIL as floating time. */
  timeZone: string | null;
}

const compactDate = (date: string) => date.replaceAll('-', '');

function untilValue(date: string, start: SeriesStart): string {
  if (start.allDay) return compactDate(date);
  const lastSecond = fromDayKey(date) + DAY_MS - 1000;
  if (start.timeZone === null) {
    return new Date(lastSecond).toISOString().slice(0, 19).replace(/[-:]/g, '');
  }
  const instant = fromFloating(lastSecond, start.timeZone);
  return `${new Date(instant).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

function byDayOn(ordinal: WeekOrdinal, day: RruleDay): string {
  return `BYDAY=${ordinal}${day}`;
}

/** Errors a rule can have for its series start (the UI keeps Save off while any exists). */
export function validateRule(rule: RecurrenceRule, start: SeriesStart): string | null {
  if (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 99) {
    return 'Repeat every 1 to 99';
  }
  if (rule.end.kind === 'count' && (!Number.isInteger(rule.end.count) || rule.end.count < 1)) {
    return 'Enter how many times';
  }
  if (rule.end.kind === 'until' && rule.end.date < start.date) {
    return 'The end date is before the start';
  }
  if (rule.freq === 'weekly' && rule.days.length === 0) return 'Pick at least one day';
  if (rule.freq === 'monthly' || rule.freq === 'yearly') {
    if (rule.on.kind === 'day' && !(rule.on.day === -1 || (rule.on.day >= 1 && rule.on.day <= 28)))
      return 'Choose a day from 1 to 28, or the last day';
  }
  if (!startMatches(rule, start.date)) return 'The event’s date is not in this pattern';
  return null;
}

/** The `RRULE:` line for a rule (canonical order: FREQ, INTERVAL, BY…, COUNT/UNTIL). */
export function ruleToRrule(rule: RecurrenceRule, start: SeriesStart): string {
  const parts: string[] = [];
  switch (rule.freq) {
    case 'daily':
      parts.push('FREQ=DAILY');
      break;
    case 'weekly':
      parts.push('FREQ=WEEKLY', `BYDAY=${sortDays(rule.days).join(',')}`);
      break;
    case 'monthly':
      parts.push(
        'FREQ=MONTHLY',
        rule.on.kind === 'day'
          ? `BYMONTHDAY=${rule.on.day}`
          : byDayOn(rule.on.ordinal, rule.on.day),
      );
      break;
    case 'yearly':
      parts.push(
        'FREQ=YEARLY',
        `BYMONTH=${rule.month}`,
        rule.on.kind === 'day'
          ? `BYMONTHDAY=${rule.on.day}`
          : byDayOn(rule.on.ordinal, rule.on.day),
      );
      break;
  }
  if (rule.interval > 1) parts.splice(1, 0, `INTERVAL=${rule.interval}`);
  if (rule.end.kind === 'count') parts.push(`COUNT=${rule.end.count}`);
  if (rule.end.kind === 'until') parts.push(`UNTIL=${untilValue(rule.end.date, start)}`);
  return `RRULE:${parts.join(';')}`;
}

export function sortDays(days: readonly RruleDay[]): RruleDay[] {
  return [...new Set(days)].sort((a, b) => DAY_ORDER[a] - DAY_ORDER[b]);
}

function parseUntil(value: string, start: SeriesStart): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec(value);
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (!m[4]) return date;
  // A timed UNTIL is the end date's last second in the event's zone; read the date back there.
  const wall = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4], +m[5]!, +m[6]!);
  if (m[7] !== 'Z' || start.timeZone === null) return new Date(wall).toISOString().slice(0, 10);
  return new Date(toFloating(wall, start.timeZone)).toISOString().slice(0, 10);
}

/**
 * The editor model for recurrence lines, or null when they are outside the editor's subset
 * (RDATE/EXDATE lines, several rules, BYSETPOS, unsupported parts). Null means "Custom": shown,
 * not editable here.
 */
export function rruleToRule(
  lines: readonly string[] | null,
  start: SeriesStart,
): RecurrenceRule | null {
  if (!lines || lines.length !== 1) return null;
  const line = lines[0]!;
  if (!/^RRULE:/i.test(line)) return null;
  const parts = new Map<string, string>();
  for (const part of line.slice(6).split(';')) {
    const [key, value] = part.split('=');
    if (!key || value === undefined || parts.has(key.toUpperCase())) return null;
    parts.set(key.toUpperCase(), value.toUpperCase());
  }
  const known = new Set([
    'FREQ',
    'INTERVAL',
    'BYDAY',
    'BYMONTHDAY',
    'BYMONTH',
    'COUNT',
    'UNTIL',
    'WKST',
  ]);
  if ([...parts.keys()].some((key) => !known.has(key))) return null;
  if (parts.has('COUNT') && parts.has('UNTIL')) return null;
  const interval = Number(parts.get('INTERVAL') ?? '1');
  if (!Number.isInteger(interval) || interval < 1) return null;
  let end: RecurrenceEnd = { kind: 'never' };
  if (parts.has('COUNT')) {
    const count = Number(parts.get('COUNT'));
    if (!Number.isInteger(count) || count < 1) return null;
    end = { kind: 'count', count };
  } else if (parts.has('UNTIL')) {
    const date = parseUntil(parts.get('UNTIL')!, start);
    if (!date) return null;
    end = { kind: 'until', date };
  }
  const byDay = parts.get('BYDAY');
  const byMonthDay = parts.get('BYMONTHDAY');
  const byMonth = parts.get('BYMONTH');
  const relative = (): { kind: 'weekday'; ordinal: WeekOrdinal; day: RruleDay } | null => {
    const m = /^(-1|[1-4])(SU|MO|TU|WE|TH|FR|SA)$/.exec(byDay ?? '');
    return m
      ? { kind: 'weekday', ordinal: Number(m[1]) as WeekOrdinal, day: m[2] as RruleDay }
      : null;
  };
  const monthDay = (): { kind: 'day'; day: number } | null => {
    if (byMonthDay === undefined) return null;
    const day = Number(byMonthDay);
    return day === -1 || (Number.isInteger(day) && day >= 1 && day <= 28)
      ? { kind: 'day', day }
      : null;
  };
  let rule: RecurrenceRule | null = null;
  switch (parts.get('FREQ')) {
    case 'DAILY':
      if (byDay || byMonthDay || byMonth) return null;
      rule = { freq: 'daily', interval, end };
      break;
    case 'WEEKLY': {
      if (byMonthDay || byMonth) return null;
      const days = (byDay ?? RRULE_DAYS[new Date(fromDayKey(start.date)).getUTCDay()]!).split(',');
      if (!days.every((d): d is RruleDay => (RRULE_DAYS as readonly string[]).includes(d)))
        return null;
      rule = { freq: 'weekly', interval, days: sortDays(days), end };
      break;
    }
    case 'MONTHLY': {
      if (byMonth || (byDay && byMonthDay)) return null;
      const on = byDay ? relative() : byMonthDay ? monthDay() : implicitDay(start.date);
      if (!on) return null;
      rule = { freq: 'monthly', interval, on, end };
      break;
    }
    case 'YEARLY': {
      if (byDay && byMonthDay) return null;
      const startMonth = new Date(fromDayKey(start.date)).getUTCMonth() + 1;
      const month = byMonth === undefined ? startMonth : Number(byMonth);
      if (!Number.isInteger(month) || month < 1 || month > 12) return null;
      if (byMonth === undefined && byDay) return null;
      const on = byDay
        ? relative()
        : byMonthDay
          ? yearlyDay(byMonthDay, month)
          : implicitDay(start.date);
      if (!on) return null;
      rule = { freq: 'yearly', interval, month, on, end };
      break;
    }
    default:
      return null;
  }
  return rule;
}

function implicitDay(date: string): { kind: 'day'; day: number } | null {
  const day = new Date(fromDayKey(date)).getUTCDate();
  return day <= 28 ? { kind: 'day', day } : null;
}

function yearlyDay(raw: string, month: number): { kind: 'day'; day: number } | null {
  const day = Number(raw);
  if (day === -1) return { kind: 'day', day: -1 };
  const max = new Date(Date.UTC(2024, month, 0)).getUTCDate();
  return Number.isInteger(day) && day >= 1 && day <= Math.min(max, month === 2 ? 28 : max)
    ? { kind: 'day', day }
    : null;
}

function ordinalOf(date: string): { ordinal: WeekOrdinal; day: RruleDay; last: boolean } {
  const d = new Date(fromDayKey(date));
  const dom = d.getUTCDate();
  const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const nth = Math.ceil(dom / 7);
  const last = dom + 7 > daysInMonth;
  return {
    ordinal: (nth >= 5 ? -1 : nth) as WeekOrdinal,
    day: RRULE_DAYS[d.getUTCDay()]!,
    last,
  };
}

/** Whether the series' first date lies in the pattern (Graph starts at the first match). */
export function startMatches(rule: RecurrenceRule, date: string): boolean {
  const d = new Date(fromDayKey(date));
  const day = RRULE_DAYS[d.getUTCDay()]!;
  const dom = d.getUTCDate();
  const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const matchesOn = (on: Extract<RecurrenceRule, { freq: 'monthly' }>['on']) => {
    if (on.kind === 'day') return on.day === -1 ? dom === daysInMonth : on.day === dom;
    if (on.day !== day) return false;
    if (on.ordinal === -1) return dom + 7 > daysInMonth;
    return Math.ceil(dom / 7) === on.ordinal;
  };
  switch (rule.freq) {
    case 'daily':
      return true;
    case 'weekly':
      return rule.days.includes(day);
    case 'monthly':
      return matchesOn(rule.on);
    case 'yearly':
      return d.getUTCMonth() + 1 === rule.month && matchesOn(rule.on);
  }
}

export interface RecurrencePreset {
  id: string;
  label: string;
  rule: RecurrenceRule | null;
}

const DAY_NAMES: Record<RruleDay, string> = {
  SU: 'Sunday',
  MO: 'Monday',
  TU: 'Tuesday',
  WE: 'Wednesday',
  TH: 'Thursday',
  FR: 'Friday',
  SA: 'Saturday',
};
const SHORT_DAYS: Record<RruleDay, string> = {
  SU: 'Sun',
  MO: 'Mon',
  TU: 'Tue',
  WE: 'Wed',
  TH: 'Thu',
  FR: 'Fri',
  SA: 'Sat',
};
const ORDINALS: Record<string, string> = {
  '1': 'first',
  '2': 'second',
  '3': 'third',
  '4': 'fourth',
  '-1': 'last',
};
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** The quick choices for a series starting on `date` (the common ones, inside our subset). */
export function recurrencePresets(date: string): RecurrencePreset[] {
  const d = new Date(fromDayKey(date));
  const dom = d.getUTCDate();
  const month = d.getUTCMonth() + 1;
  const { ordinal, day, last } = ordinalOf(date);
  const never: RecurrenceEnd = { kind: 'never' };
  const out: RecurrencePreset[] = [
    { id: 'none', label: 'Does not repeat', rule: null },
    { id: 'daily', label: 'Daily', rule: { freq: 'daily', interval: 1, end: never } },
    {
      id: 'weekly',
      label: `Weekly on ${DAY_NAMES[day]}`,
      rule: { freq: 'weekly', interval: 1, days: [day], end: never },
    },
  ];
  // Graph starts a series on its first matching date, so weekdays only fit a weekday start.
  if (day !== 'SA' && day !== 'SU') {
    out.push({
      id: 'weekdays',
      label: 'Every weekday (Monday to Friday)',
      rule: { freq: 'weekly', interval: 1, days: ['MO', 'TU', 'WE', 'TH', 'FR'], end: never },
    });
  }
  if (dom <= 28) {
    out.push({
      id: 'monthly-day',
      label: `Monthly on day ${dom}`,
      rule: { freq: 'monthly', interval: 1, on: { kind: 'day', day: dom }, end: never },
    });
  }
  out.push({
    id: 'monthly-weekday',
    label: `Monthly on the ${ORDINALS[String(ordinal)]} ${DAY_NAMES[day]}`,
    rule: { freq: 'monthly', interval: 1, on: { kind: 'weekday', ordinal, day }, end: never },
  });
  if (last && ordinal !== -1) {
    out.push({
      id: 'monthly-last-weekday',
      label: `Monthly on the last ${DAY_NAMES[day]}`,
      rule: { freq: 'monthly', interval: 1, on: { kind: 'weekday', ordinal: -1, day }, end: never },
    });
  }
  // February 29 repeats on the month's last day (as Outlook places it); days 29–31 otherwise
  // fall outside the editor's subset.
  const dayOn = month === 2 && dom === 29 ? -1 : dom <= 28 ? dom : null;
  if (dayOn !== null) {
    out.push({
      id: 'yearly',
      label: `Annually on ${MONTHS[month - 1]} ${dom}`,
      rule: { freq: 'yearly', interval: 1, month, on: { kind: 'day', day: dayOn }, end: never },
    });
  }
  return out;
}

/** "Weekly on Mon, Wed, until Dec 1, 2026" for the inspector. */
export function describeRule(rule: RecurrenceRule): string {
  const every = (unit: string) =>
    rule.interval === 1
      ? unit[0]!.toUpperCase() + unit.slice(1) + 'ly'
      : `Every ${rule.interval} ${unit}s`;
  let text: string;
  const onText = (on: Extract<RecurrenceRule, { freq: 'monthly' }>['on']) =>
    on.kind === 'day'
      ? on.day === -1
        ? 'on the last day'
        : `on day ${on.day}`
      : `on the ${ORDINALS[String(on.ordinal)]} ${DAY_NAMES[on.day]}`;
  switch (rule.freq) {
    case 'daily':
      text = rule.interval === 1 ? 'Daily' : `Every ${rule.interval} days`;
      break;
    case 'weekly':
      text = `${rule.interval === 1 ? 'Weekly' : `Every ${rule.interval} weeks`} on ${rule.days
        .map((d) => SHORT_DAYS[d])
        .join(', ')}`;
      break;
    case 'monthly':
      text = `${every('month')} ${onText(rule.on)}`;
      break;
    case 'yearly':
      text = `${rule.interval === 1 ? 'Annually' : `Every ${rule.interval} years`} in ${MONTHS[rule.month - 1]} ${onText(rule.on)}`;
      break;
  }
  if (rule.end.kind === 'count') text += `, ${rule.end.count} times`;
  if (rule.end.kind === 'until') {
    const date = new Date(fromDayKey(rule.end.date)).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    text += `, until ${date}`;
  }
  return text;
}

/** Same rule, by RRULE text. */
export function sameRule(
  a: RecurrenceRule | null,
  b: RecurrenceRule | null,
  start: SeriesStart,
): boolean {
  if (a === null || b === null) return a === b;
  return ruleToRrule(a, start) === ruleToRrule(b, start);
}

/**
 * The series' recurrence lines ending just before an occurrence ("delete this and following"):
 * the RRULE's COUNT or UNTIL is replaced by an UNTIL one second before the occurrence's
 * original start (the day before, for all-day series). Null when there is no RRULE.
 */
export function endBefore(
  lines: readonly string[],
  original: { instant: string } | { date: string },
): string[] | null {
  const at = lines.findIndex((line) => /^RRULE:/i.test(line));
  if (at < 0) return null;
  const until =
    'date' in original
      ? new Date(Date.parse(`${original.date}T00:00:00Z`) - DAY_MS)
          .toISOString()
          .slice(0, 10)
          .replaceAll('-', '')
      : `${new Date(Date.parse(original.instant) - 1000)
          .toISOString()
          .slice(0, 19)
          .replace(/[-:]/g, '')}Z`;
  const parts = lines[at]!.slice(6)
    .split(';')
    .filter((part) => !/^(COUNT|UNTIL)=/i.test(part));
  const out = [...lines];
  out[at] = `RRULE:${[...parts, `UNTIL=${until}`].join(';')}`;
  return out;
}
