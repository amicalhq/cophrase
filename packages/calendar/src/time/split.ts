// SPDX-License-Identifier: AGPL-3.0-only

// Helpers for "this and following": splitting a series at an occurrence into the old series,
// truncated before the split, and a new series from the split. The new series carries the old
// series' later changes: exceptions after the split are recreated on it (their original starts
// moved with the edit) and cancelled occurrences after the split become its EXDATEs (on Graph,
// occurrences to delete after creation). Truncating the old series drops its post-split
// exceptions at the provider.
//
// An edit that moves the occurrence to another day shifts the rule's day parts with it (BYDAY,
// WKST, BYMONTHDAY) where that keeps every later occurrence the same distance from its old date;
// where it cannot (ordinal BYDAY, BYSETPOS, a month day leaving 1–28, a move across a BYMONTH
// month), the result is `rule_needs_rewrite` and the caller passes the edited rule in `newRules`.

import {
  DAY_MS,
  SECOND_MS,
  addDays,
  formatDate,
  fromNaiveMs,
  parseDate,
  secondOfDay,
  toNaiveMs,
  type CalendarDate,
  type LocalDateTime,
} from './local.ts';
import {
  defaultResolveTzid,
  generateStarts,
  guarded,
  instantOf,
  isDateTime,
  rdateNaive,
  ruleStarts,
  seriesFrame,
  untilBound,
  type Budget,
  type EventTimeLike,
  type SeriesFrame,
} from './expand.ts';
import {
  parseRecurrence,
  RecurrenceParseError,
  type ParsedRecurrence,
  type RecurrenceDate,
} from './recurrence.ts';
import { instantToZoned, isValidTimeZone, naiveInZone, offsetAt, zonedToInstant } from './zoned.ts';

export interface SplitException<T> {
  readonly originalStart: EventTimeLike;
  readonly value: T;
}

export interface SplitInput<T> {
  /** The series master's start, end and recurrence lines. */
  readonly start: EventTimeLike;
  readonly end: EventTimeLike;
  readonly recurrence: readonly string[];
  /** The original start of the occurrence the user chose. */
  readonly splitAt: EventTimeLike;
  /** Where the edited occurrence starts; defaults to `splitAt`. */
  readonly newStart?: EventTimeLike;
  /**
   * The new series' RRULE/RDATE lines when the edit changes the rule (EXDATEs are added). Without
   * it the old rules continue: COUNT reduced by the occurrences before the split, UNTIL and the
   * day parts moved with the edit.
   */
  readonly newRules?: readonly string[];
  /** Every exception of the series. */
  readonly exceptions: readonly SplitException<T>[];
  /** Original starts of every cancelled occurrence of the series. */
  readonly cancelled: readonly EventTimeLike[];
  readonly maxIterations?: number;
  readonly deadlineMs?: number;
}

export type SplitErrorReason =
  | 'invalid_recurrence'
  | 'unsupported_rule'
  | 'iteration_cap'
  | 'no_time_zone'
  | 'start_end_mismatch'
  | 'not_an_occurrence'
  /** The edit moves the occurrence to another day and the rule cannot follow; pass `newRules`. */
  | 'rule_needs_rewrite';

export type SplitResult<T> =
  /** The split is at the first remaining occurrence: edit the whole series instead. */
  | { readonly kind: 'all' }
  | {
      readonly kind: 'split';
      /** The old series' lines, ending before the split. */
      readonly truncatedRecurrence: readonly string[];
      /** For Graph: the old series' new inclusive `range.endDate`. */
      readonly lastDateBeforeSplit: CalendarDate;
      /**
       * The new series' DTSTART: the edited occurrence's start, or, when the split occurrence is
       * an RDATE, the next rule occurrence (moved with the edit; the RDATE stays an RDATE).
       */
      readonly newSeriesStart: EventTimeLike;
      /** The new series' lines, with post-split cancellations as EXDATEs. */
      readonly newRecurrence: readonly string[];
      /** Exceptions to recreate on the new series, with their original starts there. */
      readonly carried: readonly SplitException<T>[];
      /** `originalStartKey`s of old exceptions at or after the split (dropped by truncation). */
      readonly droppedKeys: readonly string[];
      /** For Graph: the new series' occurrences to delete after creating it. */
      readonly cancelledOnNewSeries: readonly EventTimeLike[];
    }
  | { readonly kind: 'error'; readonly reason: SplitErrorReason };

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function compactDate(local: LocalDateTime): string {
  return formatDate(local).replaceAll('-', '');
}

function compactLocal(local: LocalDateTime): string {
  return `${compactDate(local)}T${pad(local.hour)}${pad(local.minute)}${pad(local.second)}`;
}

function compactUtc(instant: Date): string {
  return `${compactLocal(instantToZoned(instant, 'UTC'))}Z`;
}

function ruleTokens(line: string): { name: string; tokens: string[] } {
  const colon = line.indexOf(':');
  return {
    name: line.slice(0, colon),
    tokens: line
      .slice(colon + 1)
      .split(';')
      .filter((t) => t.length > 0),
  };
}

/** Rewrites a rule line's COUNT and UNTIL, keeping its other parts in order. */
function withEnd(line: string, end: { count?: number; until?: string }): string {
  const { name, tokens } = ruleTokens(line);
  const kept = tokens.filter((t) => !/^(COUNT|UNTIL)=/i.test(t));
  if (end.count !== undefined) kept.push(`COUNT=${end.count}`);
  if (end.until !== undefined) kept.push(`UNTIL=${end.until}`);
  return `${name}:${kept.join(';')}`;
}

const CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/**
 * Moves a rule's day parts by `days` (and checks its time parts against a time-of-day change),
 * or returns null when the rule cannot follow the move exactly.
 */
function shiftRule(
  line: string,
  days: number,
  timeChanged: boolean,
  monthChanged: boolean,
  dtstartDay: number,
): string | null {
  const { name, tokens } = ruleTokens(line);
  const parts = new Map(tokens.map((t) => [t.split('=')[0]?.toUpperCase() ?? '', t] as const));
  const value = (key: string) =>
    parts
      .get(key)
      ?.slice(key.length + 1)
      .toUpperCase();
  if (timeChanged && (parts.has('BYHOUR') || parts.has('BYMINUTE') || parts.has('BYSECOND'))) {
    return null;
  }
  if (days === 0) return line;
  if (parts.has('BYYEARDAY') || parts.has('BYWEEKNO') || parts.has('BYSETPOS')) return null;
  if (parts.has('BYMONTH') && monthChanged) return null;
  const freq = value('FREQ');
  const byDay = value('BYDAY');
  const byMonthDay = value('BYMONTHDAY');
  if (byDay && byMonthDay) return null;
  if ((freq === 'MONTHLY' || freq === 'YEARLY') && !byDay && !byMonthDay) {
    // The month day comes from DTSTART and moves with the new DTSTART; that keeps every later
    // occurrence the same distance only while old and new days exist in every month (1–28):
    // from Jan 31 the series skips short months, from Jan 30 it would not.
    const moved = dtstartDay + days;
    if (dtstartDay > 28 || moved < 1 || moved > 28) return null;
  }
  const replace = new Map<string, string>();
  if (byDay) {
    const items = byDay.split(',');
    if (items.some((d) => !CODES.includes(d))) return null; // ordinals
    if ((freq === 'MONTHLY' || freq === 'YEARLY') && parts.has('BYMONTH')) return null;
    const shift = (code: string) => CODES[(CODES.indexOf(code) + (days % 7) + 7) % 7] as string;
    replace.set('BYDAY', `BYDAY=${items.map(shift).join(',')}`);
    if (freq === 'WEEKLY') {
      // Week boundaries move with the days, so every-other-week rules keep their weeks.
      replace.set('WKST', `WKST=${shift(value('WKST') ?? 'MO')}`);
    }
  }
  if (byMonthDay) {
    const shifted: number[] = [];
    for (const v of byMonthDay.split(',').map(Number)) {
      const moved = v + days;
      const fits =
        v > 0 ? v <= 28 && moved >= 1 && moved <= 28 : v >= -28 && moved <= -1 && moved >= -28;
      if (!fits) return null;
      shifted.push(moved);
    }
    replace.set('BYMONTHDAY', `BYMONTHDAY=${shifted.join(',')}`);
  }
  const out = tokens.map((t) => replace.get(t.split('=')[0]?.toUpperCase() ?? '') ?? t);
  const wkst = replace.get('WKST');
  if (wkst && !parts.has('WKST')) out.push(wkst);
  return `${name}:${out.join(';')}`;
}

function lineName(line: string): string {
  return (/^[A-Za-z-]+/.exec(line.trim())?.[0] ?? '').toUpperCase();
}

/** A series position: instant ms for timed series, date naive ms for all-day ones. */
type Position = number;

interface DateLocal {
  readonly local: LocalDateTime;
  readonly durationMs: number | null;
}

function formatDates(
  name: 'RDATE' | 'EXDATE',
  locals: readonly DateLocal[],
  frame: { allDay: boolean; zone: string | null },
): string[] {
  if (locals.length === 0) return [];
  if (frame.allDay) {
    return [`${name};VALUE=DATE:${locals.map((l) => compactDate(l.local)).join(',')}`];
  }
  const plain = locals.filter((l) => l.durationMs === null);
  const periods = locals.filter((l) => l.durationMs !== null);
  const lines: string[] = [];
  if (plain.length > 0) {
    lines.push(`${name};TZID=${frame.zone}:${plain.map((l) => compactLocal(l.local)).join(',')}`);
  }
  if (periods.length > 0) {
    const values = periods.map(
      (l) => `${compactLocal(l.local)}/PT${Math.round((l.durationMs as number) / SECOND_MS)}S`,
    );
    lines.push(`${name};VALUE=PERIOD;TZID=${frame.zone}:${values.join(',')}`);
  }
  return lines;
}

/** Splits a series at `splitAt`; pure, no provider calls. */
export function splitSeries<T>(input: SplitInput<T>): SplitResult<T> {
  const framed = seriesFrame(input.start, input.end);
  if (!framed.ok) return { kind: 'error', reason: framed.reason };
  const frame = framed.frame;
  let parsed: ParsedRecurrence;
  try {
    parsed = parseRecurrence(input.recurrence);
  } catch (error) {
    if (error instanceof RecurrenceParseError)
      return { kind: 'error', reason: 'invalid_recurrence' };
    throw error;
  }
  if (isDateTime(input.splitAt) !== frame.allDay) {
    return { kind: 'error', reason: 'not_an_occurrence' };
  }
  const result = guarded(input, (budget) => split(input, frame, parsed, budget));
  return result.ok ? result.value : { kind: 'error', reason: result.reason };
}

function split<T>(
  input: SplitInput<T>,
  frame: SeriesFrame,
  parsed: ParsedRecurrence,
  budget: Budget,
): SplitResult<T> {
  const zone = frame.zone;
  const resolveTzid = defaultResolveTzid;

  /** Position of a naive wall-clock start in the old series. */
  const positionOfNaive = (naive: number): Position =>
    frame.allDay ? naive : zonedToInstant(fromNaiveMs(naive), zone as string).getTime();
  /** Position of a stored original start (instant or date). */
  const positionOfTime = (time: EventTimeLike): Position => {
    if (isDateTime(time)) {
      return frame.allDay
        ? toNaiveMs(parseDate(time.date))
        : zonedToInstant(parseDate(time.date), zone as string).getTime();
    }
    const instant = instantOf(time);
    return frame.allDay
      ? toNaiveMs(parseDate(formatDate(instantToZoned(instant, 'UTC'))))
      : instant.getTime();
  };
  const positionOfDate = (at: RecurrenceDate): Position =>
    positionOfNaive(rdateNaive(at, frame, resolveTzid));
  /**
   * The wall-clock start of a stored original. Inside a DST gap the instant reads later than
   * the series' wall-clock time (02:30 is stored as 03:30): prefer the series' time of day.
   */
  const naiveOfTime = (time: EventTimeLike): number => {
    if (isDateTime(time)) return toNaiveMs(parseDate(time.date));
    const instant = instantOf(time);
    if (frame.allDay) return toNaiveMs(parseDate(formatDate(instantToZoned(instant, 'UTC'))));
    const z = zone as string;
    const read = naiveInZone(instant, z);
    const jump = offsetAt(instant, z) - offsetAt(instant.getTime() - DAY_MS, z);
    if (jump > 0) {
      const before = read - jump;
      const sameInstant = zonedToInstant(fromNaiveMs(before), z).getTime() === instant.getTime();
      if (sameInstant && secondOfDay(fromNaiveMs(before)) === secondOfDay(frame.dtstart)) {
        return before;
      }
    }
    return read;
  };

  const splitPos = positionOfTime(input.splitAt);
  const approxSplitNaive = frame.allDay ? splitPos : naiveInZone(splitPos, zone as string);

  // Every generated start up to just past the split, to find the split's own wall-clock start
  // (it differs from the instant's reading inside a DST gap) and what remains before it.
  const starts = generateStarts(
    parsed,
    frame,
    { lower: frame.dtstartNaive, upper: approxSplitNaive + 2 * DAY_MS },
    budget,
    resolveTzid,
  );
  const splitStart = starts.find((s) => positionOfNaive(s.naive) === splitPos);
  if (!splitStart) return { kind: 'error', reason: 'not_an_occurrence' };
  const splitNaive = splitStart.naive;

  const excluded = new Set<Position>([
    ...parsed.exdates.map(positionOfDate),
    ...input.cancelled.map(positionOfTime),
  ]);
  const remainsBefore = starts.some(
    (s) => s.naive < splitNaive && !excluded.has(positionOfNaive(s.naive)),
  );
  if (!remainsBefore) return { kind: 'all' };

  // The edit's wall-clock shift, applied to everything carried to the new series. Naive
  // wall-clock arithmetic also maps between all-day and timed (a date is its midnight).
  const newStart = input.newStart ?? input.splitAt;
  const newFrame: { allDay: boolean; zone: string | null } = isDateTime(newStart)
    ? { allDay: true, zone: null }
    : {
        allDay: false,
        zone: newStart.timeZone && isValidTimeZone(newStart.timeZone) ? newStart.timeZone : zone,
      };
  if (!newFrame.allDay && newFrame.zone === null) return { kind: 'error', reason: 'no_time_zone' };
  const newStartNaive = isDateTime(newStart)
    ? toNaiveMs(parseDate(newStart.date))
    : naiveInZone(instantOf(newStart), newFrame.zone as string);
  const delta = newStartNaive - splitNaive;
  const unchanged = delta === 0 && newFrame.zone === zone;
  const remapNaive = (naive: number): LocalDateTime => fromNaiveMs(naive + delta);
  const toTime = (local: LocalDateTime): EventTimeLike =>
    newFrame.allDay
      ? { date: formatDate(local) }
      : { instant: zonedToInstant(local, newFrame.zone as string), timeZone: newFrame.zone };
  const remapTime = (time: EventTimeLike): EventTimeLike =>
    unchanged ? time : toTime(remapNaive(naiveOfTime(time)));
  const splitLocal = fromNaiveMs(splitNaive);
  const newLocal = fromNaiveMs(newStartNaive);
  const dayShift = Math.round(
    (toNaiveMs(parseDate(formatDate(newLocal))) - toNaiveMs(parseDate(formatDate(splitLocal)))) /
      DAY_MS,
  );
  const timeChanged = secondOfDay(newLocal) !== secondOfDay(splitLocal);
  const monthChanged = newLocal.month !== splitLocal.month || newLocal.year !== splitLocal.year;

  // Is the split occurrence one the rules generate, or only an RDATE?
  const fromRule = parsed.rrules.some(
    (rule) =>
      [...ruleStarts(rule, frame, { lower: splitNaive, upper: splitNaive + 1 }, budget)].length > 0,
  );

  // Old series: rules end just before the split; dates at or after it go.
  const lastBefore = frame.allDay
    ? compactDate(fromNaiveMs(splitNaive - DAY_MS))
    : compactUtc(new Date(splitPos - SECOND_MS));
  const truncated: string[] = [];
  const newLines: string[] = [];
  let nextRuleStart: number | null = null;
  let ruleIndex = 0;
  let exruleIndex = 0;
  for (const raw of input.recurrence) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const name = lineName(line);
    if (name !== 'RRULE' && name !== 'EXRULE') continue;
    const rule = name === 'RRULE' ? parsed.rrules[ruleIndex++] : parsed.exrules[exruleIndex++];
    if (!rule) continue;
    const until = untilBound(rule, frame);
    const endsBefore = until !== null && !until.includes(splitNaive) && until.wall < splitNaive;
    truncated.push(endsBefore ? line : withEnd(line, { until: lastBefore }));
    if (input.newRules && name === 'RRULE') continue;
    if (endsBefore) continue;
    if (name === 'RRULE' && !fromRule) {
      for (const naive of ruleStarts(
        rule,
        frame,
        { lower: splitNaive + 1, upper: Infinity },
        budget,
      )) {
        if (nextRuleStart === null || naive < nextRuleStart) nextRuleStart = naive;
        break;
      }
    }
    const shifted = shiftRule(line, dayShift, timeChanged, monthChanged, frame.dtstart.day);
    if (shifted === null) return { kind: 'error', reason: 'rule_needs_rewrite' };
    if (rule.count) {
      let before = 0;
      for (const _ of ruleStarts(
        rule,
        frame,
        { lower: frame.dtstartNaive, upper: splitNaive },
        budget,
        name === 'RRULE',
      )) {
        before += 1;
      }
      const remaining = rule.count - before;
      if (remaining > 0) newLines.push(withEnd(shifted, { count: remaining }));
    } else if (until !== null) {
      const moved = remapNaive(until.wall);
      newLines.push(
        withEnd(shifted, {
          until: newFrame.allDay
            ? compactDate(moved)
            : compactUtc(zonedToInstant(moved, newFrame.zone as string)),
        }),
      );
    } else {
      newLines.push(shifted);
    }
  }
  if (input.newRules) newLines.push(...input.newRules.filter((l) => lineName(l) === 'RRULE'));

  // The new series' DTSTART: the edited occurrence, or the next rule occurrence after an RDATE
  // split (the edited RDATE stays an RDATE on the new series).
  const hasNewRule = newLines.some((l) => lineName(l) === 'RRULE');
  const reanchor = !input.newRules && !fromRule && hasNewRule && nextRuleStart !== null;
  const newSeriesStartNaive = reanchor ? (nextRuleStart as number) + delta : newStartNaive;

  const keptRdates: DateLocal[] = [];
  const carriedRdates: DateLocal[] = [];
  for (const { at, durationMs } of parsed.rdates) {
    const naive = rdateNaive(at, frame, resolveTzid);
    if (positionOfNaive(naive) < splitPos)
      keptRdates.push({ local: fromNaiveMs(naive), durationMs });
    else if (!input.newRules && naive + delta !== newSeriesStartNaive) {
      carriedRdates.push({ local: remapNaive(naive), durationMs });
    }
  }
  const keptExdates: DateLocal[] = [];
  const carriedExdates: DateLocal[] = [];
  for (const at of parsed.exdates) {
    const naive = rdateNaive(at, frame, resolveTzid);
    if (positionOfNaive(naive) < splitPos) {
      keptExdates.push({ local: fromNaiveMs(naive), durationMs: null });
    } else {
      carriedExdates.push({ local: remapNaive(naive), durationMs: null });
    }
  }
  truncated.push(
    ...formatDates('RDATE', keptRdates, frame),
    ...formatDates('EXDATE', keptExdates, frame),
  );
  if (input.newRules) newLines.push(...input.newRules.filter((l) => lineName(l) === 'RDATE'));

  const cancelledOnNewSeries: EventTimeLike[] = [];
  for (const time of input.cancelled) {
    if (positionOfTime(time) < splitPos) continue;
    const local = remapNaive(naiveOfTime(time));
    carriedExdates.push({ local, durationMs: null });
    cancelledOnNewSeries.push(unchanged ? time : toTime(local));
  }
  newLines.push(
    ...formatDates('RDATE', carriedRdates, newFrame),
    ...formatDates('EXDATE', dedupeLocals(carriedExdates), newFrame),
  );

  const carried: SplitException<T>[] = [];
  const droppedKeys: string[] = [];
  for (const exception of input.exceptions) {
    if (positionOfTime(exception.originalStart) < splitPos) continue;
    droppedKeys.push(
      isDateTime(exception.originalStart)
        ? exception.originalStart.date
        : instantOf(exception.originalStart).toISOString(),
    );
    carried.push({ originalStart: remapTime(exception.originalStart), value: exception.value });
  }

  return {
    kind: 'split',
    truncatedRecurrence: truncated,
    lastDateBeforeSplit: addDays(formatDate(splitLocal), -1),
    newSeriesStart: reanchor ? toTime(fromNaiveMs(newSeriesStartNaive)) : newStart,
    newRecurrence: newLines,
    carried,
    droppedKeys,
    cancelledOnNewSeries,
  };
}

function dedupeLocals<L extends { local: LocalDateTime }>(items: readonly L[]): L[] {
  const seen = new Set<number>();
  return items.filter((item) => {
    const key = toNaiveMs(item.local);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type { SeriesFrame };
