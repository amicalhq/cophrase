// SPDX-License-Identifier: AGPL-3.0-only

// Local expansion of a recurring series over a window. Rules run in the event's own zone as
// floating wall-clock times (ical.js); each occurrence becomes an instant through
// `zonedToInstant`, so a 09:00 meeting stays at 09:00 across DST changes. All-day series expand
// as dates and are never shifted by a zone.
//
// Choices where RFC 5545 leaves room:
// - DTSTART is always the first occurrence and counts toward COUNT (section 3.3.10), even when it
//   does not match the rule (ical.js alone would skip it).
// - UNTIL is compared in the event's zone: a UTC UNTIL is converted to the zone's wall clock; a
//   date-only UNTIL on a timed series includes that whole local day.
// - An EXDATE matches an occurrence by instant (timed) or by date (all-day, or a date-only EXDATE
//   on a timed series). An RDATE with a period keeps its own duration.

import type ICAL from 'ical.js';
import {
  DeadlineError,
  GuardUnavailableError,
  guardActive,
  IterationCapError,
  matchesDayParts,
  scanRule,
  spendSteps,
  unsupportedReason,
  withStepGuard,
  type Budget,
} from './guard.ts';
import {
  DAY_MS,
  HOUR_MS,
  SECOND_MS,
  formatDate,
  fromNaiveMs,
  parseDate,
  secondOfDay,
  toNaiveMs,
  type CalendarDate,
  type LocalDateTime,
} from './local.ts';
import {
  icalToLocal,
  localToIcal,
  parseRecurrence,
  RecurrenceParseError,
  type ParsedRecurrence,
  type RecurrenceDate,
} from './recurrence.ts';
import { resolveTimeZone } from './zones.ts';
import { instantToZoned, isValidTimeZone, naiveInZone, zonedToInstant } from './zoned.ts';

type IcalRecur = InstanceType<typeof ICAL.Recur>;

/** Spec cap: a rule that needs more iterations than this to cover the window is not expanded. */
export const MAX_ITERATIONS = 100_000;

/**
 * Wall-clock backstop of one expansion, so one bad master cannot stall a read. The step budget
 * decides normal results; passing this depends on load, so such a failure is not cacheable.
 */
export const DEADLINE_MS = 1000;

/** ical.js refused the rule or failed while iterating it. */
export class InvalidRuleError extends Error {}

/** ical.js is known to expand this valid rule wrongly (see guard.ts). */
export class UnsupportedRuleError extends Error {}

/** The shape of a contracts `EventTime` (`instant` may also be a `Date`). */
export type EventTimeLike =
  | { readonly instant: string | Date; readonly timeZone?: string | null }
  | { readonly date: CalendarDate };

export function isDateTime(time: EventTimeLike): time is { readonly date: CalendarDate } {
  return 'date' in time;
}

export function instantOf(time: { readonly instant: string | Date }): Date {
  const date = time.instant instanceof Date ? time.instant : new Date(time.instant);
  if (Number.isNaN(date.getTime()))
    throw new RangeError(`Invalid instant: ${String(time.instant)}`);
  return date;
}

/**
 * The key of an occurrence's original start inside `instanceKey`: the UTC ISO instant with
 * milliseconds for timed occurrences, the date for all-day ones.
 */
export function originalStartKey(time: EventTimeLike): string {
  return isDateTime(time) ? time.date : instantOf(time).toISOString();
}

export interface SeriesInput {
  readonly start: EventTimeLike;
  readonly end: EventTimeLike;
  /** RFC 5545 lines: `RRULE:`, `EXRULE:`, `RDATE…`, `EXDATE…`. */
  readonly recurrence: readonly string[];
}

export interface ExpandWindow {
  readonly from: Date;
  /** Exclusive. */
  readonly to: Date;
  /**
   * The zone all-day dates are placed in to test overlap with the window. Without it an all-day
   * occurrence is kept if it overlaps the window in any zone (UTC−12 to UTC+14).
   */
  readonly allDayZone?: string;
}

export interface ExpandOptions {
  readonly maxIterations?: number;
  /** Wall-clock limit for this expansion (default `DEADLINE_MS`). */
  readonly deadlineMs?: number;
  /**
   * Resolves an `RDATE`/`EXDATE` `TZID`; defaults to `resolveTimeZone` (IANA, then the CLDR
   * Windows table). Unknown ones read as the event's zone.
   */
  readonly resolveTzid?: (tzid: string) => string | null;
}

export type Occurrence =
  | {
      readonly kind: 'timed';
      /** `originalStartKey` of this occurrence. */
      readonly key: string;
      readonly start: Date;
      readonly end: Date;
    }
  | {
      readonly kind: 'date';
      readonly key: string;
      readonly start: CalendarDate;
      /** Exclusive. */
      readonly end: CalendarDate;
    };

/**
 * Why a series could not be expanded locally. For the first three the caller must not treat
 * `first` as the whole series: the read path (WP-S) reads the window's instances from the
 * provider instead (Google `events.instances` with `timeMin`/`timeMax`, as Graph read-through
 * does) and shows "Repeats (shown in Google Calendar)" when offline.
 * - `invalid_recurrence`: ical.js refused the lines or failed while iterating them;
 * - `unsupported_rule`: a valid rule ical.js is known to expand wrongly (see guard.ts);
 * - `iteration_cap`: more than `maxIterations` steps to cover the window (deterministic,
 *   `cacheable: true`), or past the `deadlineMs` backstop (load-dependent, `cacheable: false`:
 *   cache nothing and try again on the next read).
 * The last two are data problems of the series, not of the provider:
 * - `no_time_zone`: a timed series without a known IANA zone (Graph custom zones);
 * - `start_end_mismatch`: one of start and end is all-day and the other is not.
 */
export type UnexpandableReason =
  | 'invalid_recurrence'
  | 'unsupported_rule'
  | 'iteration_cap'
  | 'no_time_zone'
  | 'start_end_mismatch';

export type ExpandResult =
  | { readonly ok: true; readonly occurrences: readonly Occurrence[] }
  | {
      readonly ok: false;
      readonly reason: UnexpandableReason;
      /** False when the outcome depends on load (the deadline backstop); do not cache it. */
      readonly cacheable: boolean;
      /** The series' first instance (its DTSTART); a placeholder, not the expansion. */
      readonly first: Occurrence;
    };

export { IterationCapError, type Budget };

function spend(budget: Budget): void {
  spendSteps(budget, 1);
}

/** A series' time frame: floating DTSTART, zone (null only for all-day) and duration. */
export interface SeriesFrame {
  readonly allDay: boolean;
  readonly zone: string | null;
  readonly dtstart: LocalDateTime;
  readonly dtstartNaive: number;
  /** Milliseconds for timed series, whole days × DAY_MS for all-day ones. */
  readonly durationMs: number;
  /** All-day series: the viewer's zone, used to read a date-time UNTIL (UTC when absent). */
  readonly allDayZone?: string;
}

export type FrameResult =
  | { readonly ok: true; readonly frame: SeriesFrame }
  | { readonly ok: false; readonly reason: 'no_time_zone' | 'start_end_mismatch' };

/** Reads DTSTART, zone and duration from a series' start and end. */
export function seriesFrame(
  start: EventTimeLike,
  end: EventTimeLike,
  allDayZone?: string,
): FrameResult {
  if (isDateTime(start) !== isDateTime(end)) return { ok: false, reason: 'start_end_mismatch' };
  if (isDateTime(start) && isDateTime(end)) {
    const dtstart = parseDate(start.date);
    const days = Math.round((toNaiveMs(parseDate(end.date)) - toNaiveMs(dtstart)) / DAY_MS);
    return {
      ok: true,
      frame: {
        allDay: true,
        zone: null,
        dtstart,
        dtstartNaive: toNaiveMs(dtstart),
        durationMs: Math.max(1, days) * DAY_MS,
        ...(allDayZone && isValidTimeZone(allDayZone) ? { allDayZone } : {}),
      },
    };
  }
  const s = start as { instant: string | Date; timeZone?: string | null };
  const e = end as { instant: string | Date; timeZone?: string | null };
  const zone = s.timeZone ?? null;
  if (zone === null || !isValidTimeZone(zone)) return { ok: false, reason: 'no_time_zone' };
  const startInstant = instantOf(s);
  const dtstart = instantToZoned(startInstant, zone);
  return {
    ok: true,
    frame: {
      allDay: false,
      zone,
      dtstart,
      dtstartNaive: toNaiveMs(dtstart),
      durationMs: Math.max(0, instantOf(e).getTime() - startInstant.getTime()),
    },
  };
}

/** How UNTIL bounds a rule's wall-clock starts. */
export interface UntilBound {
  /** Starts past this naive ms are never included. */
  readonly naive: number;
  /** UNTIL's own wall-clock reading in the series' frame (naive ms). */
  readonly wall: number;
  /** Whether a wall-clock start (naive ms) is on or before UNTIL. */
  readonly includes: (naive: number) => boolean;
}

/** UNTIL as a bound on wall-clock starts; null when unbounded. */
export function untilBound(recur: IcalRecur, frame: SeriesFrame): UntilBound | null {
  const until = recur.until;
  if (!until) return null;
  const local = icalToLocal(until);
  const byNaive = (naive: number): UntilBound => ({
    naive,
    wall: naive,
    includes: (n) => n <= naive,
  });
  if (frame.allDay) {
    if (until.isDate || until.zone?.tzid !== 'UTC') {
      return byNaive(toNaiveMs({ ...local, hour: 0, minute: 0, second: 0 }));
    }
    // A UTC date-time UNTIL on an all-day series: the last date that starts on or before it in
    // the viewer's zone (a client east of UTC writes local midnight as the previous UTC day).
    const zone = frame.allDayZone ?? 'UTC';
    const at = until.toJSDate().getTime();
    let date = toNaiveMs(parseDate(formatDate(instantToZoned(at, zone))));
    if (zonedToInstant(fromNaiveMs(date), zone).getTime() > at) date -= DAY_MS;
    return byNaive(date);
  }
  if (until.isDate) return byNaive(toNaiveMs(local) + DAY_MS - SECOND_MS);
  if (until.zone?.tzid === 'UTC') {
    // Compared by instant: in a fall-back hour the wall clock repeats, so a UTC UNTIL in the
    // second pass still includes first-pass starts after its wall-clock reading.
    const zone = frame.zone as string;
    const at = until.toJSDate().getTime();
    return {
      naive: naiveInZone(at, zone) + HOUR_MS * 3,
      wall: naiveInZone(at, zone),
      includes: (n) => zonedToInstant(fromNaiveMs(n), zone).getTime() <= at,
    };
  }
  return byNaive(toNaiveMs(local));
}

/**
 * Where iteration may start instead of DTSTART when the window lies far ahead: a whole number of
 * FREQ×INTERVAL periods later, so the rule's period alignment (weeks counted from DTSTART's
 * week, months from its month) is unchanged. Iteration from there is not forced: ical.js emits
 * the first rule match at or after it, and DTSTART itself is below the window. Needs no COUNT
 * (which counts from DTSTART). MONTHLY and YEARLY start on the first of a month or year one
 * period short of the window, so no occurrence of the target period is skipped.
 */
function fastForwardStart(recur: IcalRecur, frame: SeriesFrame, lower: number): number | null {
  if (recur.count) return null;
  const dt = frame.dtstartNaive;
  if (lower <= dt) return null;
  const interval = recur.interval || 1;
  const byFixedPeriod = (periodMs: number) => {
    const k = Math.floor((lower - dt) / periodMs);
    return k >= 1 ? dt + k * periodMs : null;
  };
  const d = frame.dtstart;
  switch (recur.freq) {
    case 'HOURLY':
      return byFixedPeriod(interval * HOUR_MS);
    case 'DAILY':
      return byFixedPeriod(interval * DAY_MS);
    case 'WEEKLY':
      return byFixedPeriod(7 * interval * DAY_MS);
    case 'MONTHLY':
    case 'YEARLY': {
      const target = fromNaiveMs(lower);
      const months = (target.year - d.year) * 12 + (target.month - d.month);
      const periodMonths = recur.freq === 'MONTHLY' ? interval : 12 * interval;
      const k = Math.floor(months / periodMonths) - 1;
      if (k < 1) return null;
      const index = d.year * 12 + (d.month - 1) + k * periodMonths;
      return toNaiveMs({
        year: Math.floor(index / 12),
        month: recur.freq === 'YEARLY' ? 1 : (index % 12) + 1,
        day: 1,
        hour: d.hour,
        minute: d.minute,
        second: d.second,
      });
    }
    default:
      return null;
  }
}

function hasPart(recur: IcalRecur, part: string): boolean {
  const value = (recur.parts as Record<string, unknown>)[part];
  return Array.isArray(value) && value.length > 0;
}

/**
 * Makes the day parts RFC 5545 derives from DTSTART explicit. ical.js rolls an implicit day past a
 * short month's end into the next month (YEARLY from Feb 29 gives Mar 1 in common years), where
 * RFC 5545 skips the invalid date; with explicit BYMONTH/BYMONTHDAY it skips correctly.
 */
function withExplicitDay(recur: IcalRecur, dtstart: LocalDateTime): IcalRecur {
  const dayParts = ['BYMONTHDAY', 'BYDAY', 'BYYEARDAY', 'BYWEEKNO'].some((p) => hasPart(recur, p));
  if (dayParts) return recur;
  if (recur.freq === 'YEARLY') {
    if (!hasPart(recur, 'BYMONTH')) recur.setComponent('BYMONTH', [dtstart.month]);
    recur.setComponent('BYMONTHDAY', [dtstart.day]);
  } else if (recur.freq === 'MONTHLY') {
    recur.setComponent('BYMONTHDAY', [dtstart.day]);
  }
  return recur;
}

/**
 * Wall-clock starts (naive ms) a rule generates, in order, from DTSTART (always first, counted
 * by COUNT) up to `upper` (exclusive), skipping those below `lower`. When `forceStart` is false
 * DTSTART is not added (EXRULE).
 */
export function* ruleStarts(
  recur: IcalRecur,
  frame: SeriesFrame,
  bounds: { readonly lower: number; readonly upper: number },
  budget: Budget,
  forceStart = true,
): Generator<number> {
  if (!guardActive()) throw new Error('ruleStarts must run inside withStepGuard (guarded)');
  const until = untilBound(recur, frame);
  const count = recur.count;
  const iterRule = withExplicitDay(recur.clone(), frame.dtstart);
  iterRule.count = null;
  iterRule.until = null;
  // Checked before DTSTART is emitted, so a rule ical.js would get wrong is refused whole.
  const unsupported = unsupportedReason(iterRule);
  if (unsupported) throw new UnsupportedRuleError(unsupported);
  if (forceStart && until !== null && !until.includes(frame.dtstartNaive)) return;
  const moved = forceStart ? fastForwardStart(recur, frame, bounds.lower) : null;
  const start = moved ?? frame.dtstartNaive;
  const forced = forceStart && moved === null;
  let emitted = 0;
  if (forced) {
    emitted = 1;
    if (start >= bounds.upper) return;
    if (start >= bounds.lower) yield start;
  }
  // An unsatisfiable rule generates nothing past DTSTART (RFC 5545). Every step ical.js takes
  // runs under the caller's step guard (budget and deadline).
  if (!scanRule(iterRule).satisfiable) return;
  const iterator = icalCall(() => iterRule.iterator(localToIcal(fromNaiveMs(start), frame.allDay)));
  for (;;) {
    if (count && emitted >= count) return;
    spend(budget);
    const next = icalCall(() => iterator.next());
    if (!next) return;
    const local = icalToLocal(next);
    const naive = toNaiveMs(local);
    if (!matchesDayParts(iterRule, local)) continue;
    if (forced && naive === start) continue;
    if (until !== null && !until.includes(naive)) {
      if (naive > until.naive) return;
      continue;
    }
    if (naive >= bounds.upper) return;
    emitted += 1;
    if (naive >= bounds.lower) yield naive;
  }
}

/** Runs an ical.js call, turning its own errors into `InvalidRuleError`. */
function icalCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof IterationCapError) throw error;
    throw new InvalidRuleError(error instanceof Error ? error.message : 'ical.js failed');
  }
}

/** A recurrence date as a naive wall-clock time in the series' frame. */
export function rdateNaive(
  at: RecurrenceDate,
  frame: SeriesFrame,
  resolveTzid: (tzid: string) => string | null,
): number {
  switch (at.kind) {
    case 'date':
      return frame.allDay
        ? toNaiveMs(parseDate(at.date))
        : toNaiveMs(parseDate(at.date)) + secondOfDay(frame.dtstart) * SECOND_MS;
    case 'utc':
      return frame.allDay
        ? toNaiveMs(parseDate(at.instant.toISOString().slice(0, 10)))
        : naiveInZone(at.instant, frame.zone as string);
    case 'local': {
      if (frame.allDay) return toNaiveMs({ ...at.local, hour: 0, minute: 0, second: 0 });
      const zone = frame.zone as string;
      const tzid = at.tzid === null ? zone : (resolveTzid(at.tzid) ?? zone);
      return tzid === zone
        ? toNaiveMs(at.local)
        : naiveInZone(zonedToInstant(at.local, tzid), zone);
    }
  }
}

export function defaultResolveTzid(tzid: string): string | null {
  return resolveTimeZone(tzid);
}

/** Exclusion keys: instants (timed) and dates (all-day, or date-only EXDATEs). */
interface Exclusions {
  readonly instants: Set<number>;
  readonly dates: Set<CalendarDate>;
}

function exdateExclusions(
  exdates: readonly RecurrenceDate[],
  frame: SeriesFrame,
  resolveTzid: (tzid: string) => string | null,
): Exclusions {
  const instants = new Set<number>();
  const dates = new Set<CalendarDate>();
  for (const at of exdates) {
    if (frame.allDay || at.kind === 'date') {
      dates.add(formatDate(fromNaiveMs(rdateNaive(at, frame, resolveTzid))));
    } else if (at.kind === 'utc') {
      instants.add(at.instant.getTime());
    } else {
      const zone = at.tzid === null ? frame.zone : (resolveTzid(at.tzid) ?? frame.zone);
      instants.add(zonedToInstant(at.local, zone as string).getTime());
    }
  }
  return { instants, dates };
}

/** A generated start with an optional own duration (an RDATE period). */
export interface GeneratedStart {
  readonly naive: number;
  readonly durationMs: number | null;
}

/**
 * Every wall-clock start of the recurrence set in `[lower, upper)`, sorted and deduped, before
 * EXDATE removal (EXRULE already removed). Throws `IterationCapError` past the budget.
 */
export function generateStarts(
  parsed: ParsedRecurrence,
  frame: SeriesFrame,
  bounds: { readonly lower: number; readonly upper: number },
  budget: Budget,
  resolveTzid: (tzid: string) => string | null = defaultResolveTzid,
): GeneratedStart[] {
  const starts = new Map<number, number | null>();
  if (parsed.rrules.length === 0) {
    if (frame.dtstartNaive >= bounds.lower && frame.dtstartNaive < bounds.upper) {
      starts.set(frame.dtstartNaive, null);
    }
  }
  for (const rule of parsed.rrules) {
    for (const naive of ruleStarts(rule, frame, bounds, budget)) starts.set(naive, null);
  }
  for (const { at, durationMs } of parsed.rdates) {
    const naive = rdateNaive(at, frame, resolveTzid);
    if (naive < bounds.lower || naive >= bounds.upper) continue;
    if (durationMs !== null || !starts.has(naive)) starts.set(naive, durationMs);
  }
  for (const rule of parsed.exrules) {
    for (const naive of ruleStarts(rule, frame, bounds, budget, false)) starts.delete(naive);
  }
  return [...starts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([naive, durationMs]) => ({ naive, durationMs }));
}

function firstOccurrence(series: SeriesInput): Occurrence {
  if (isDateTime(series.start)) {
    const end = isDateTime(series.end) ? series.end.date : series.start.date;
    return { kind: 'date', key: series.start.date, start: series.start.date, end };
  }
  const start = instantOf(series.start);
  const end = isDateTime(series.end) ? start : instantOf(series.end);
  return { kind: 'timed', key: start.toISOString(), start, end };
}

/** Earliest local midnight anywhere (UTC+14) and latest (UTC−12), relative to UTC midnight. */
const EARLIEST_ZONE_MS = 14 * 3600 * 1000;
const LATEST_ZONE_MS = 12 * 3600 * 1000;

/** Whether an all-day span `[start, end)` overlaps an instant window. */
export function datesOverlapWindow(
  start: CalendarDate,
  end: CalendarDate,
  window: ExpandWindow,
): boolean {
  const from = window.from.getTime();
  const to = window.to.getTime();
  if (window.allDayZone) {
    const s = zonedToInstant(parseDate(start), window.allDayZone).getTime();
    const e = zonedToInstant(parseDate(end), window.allDayZone).getTime();
    return s < to && e > from;
  }
  const s = toNaiveMs(parseDate(start)) - EARLIEST_ZONE_MS;
  const e = toNaiveMs(parseDate(end)) + LATEST_ZONE_MS;
  return s < to && e > from;
}

/** Whether a timed span overlaps an instant window (a zero-length span counts at its start). */
export function instantsOverlapWindow(start: Date, end: Date, window: ExpandWindow): boolean {
  const s = start.getTime();
  const e = end.getTime();
  const from = window.from.getTime();
  const to = window.to.getTime();
  if (s === e) return s >= from && s < to;
  return s < to && e > from;
}

/** Whether a start/end pair (as stored on an event) overlaps an instant window. */
export function overlapsWindow(
  start: EventTimeLike,
  end: EventTimeLike,
  window: ExpandWindow,
): boolean {
  if (isDateTime(start)) {
    return datesOverlapWindow(start.date, isDateTime(end) ? end.date : start.date, window);
  }
  const s = instantOf(start);
  return instantsOverlapWindow(s, isDateTime(end) ? s : instantOf(end), window);
}

/**
 * The occurrences of a recurring series that overlap `window`, sorted by start. Exceptions and
 * cancellations are applied separately (`overlayExceptions`).
 */
export function expandSeries(
  series: SeriesInput,
  window: ExpandWindow,
  options: ExpandOptions = {},
): ExpandResult {
  const resolveTzid = options.resolveTzid ?? defaultResolveTzid;
  const framed = seriesFrame(series.start, series.end, window.allDayZone);
  if (!framed.ok) {
    return { ok: false, reason: framed.reason, cacheable: true, first: firstOccurrence(series) };
  }
  const frame = framed.frame;
  let parsed: ParsedRecurrence;
  try {
    parsed = parseRecurrence(series.recurrence);
  } catch (error) {
    if (error instanceof RecurrenceParseError) {
      return {
        ok: false,
        reason: 'invalid_recurrence',
        cacheable: true,
        first: firstOccurrence(series),
      };
    }
    throw error;
  }
  const maxRdateDuration = Math.max(0, ...parsed.rdates.map((r) => r.durationMs ?? 0));
  const longest = Math.max(frame.durationMs, maxRdateDuration);
  // Generous wall-clock bounds (any zone offset and DST shift fits in two days); exact overlap is
  // tested on the instants afterwards.
  const lowerAnchor = frame.allDay
    ? toNaiveMs(parseDate(window.from.toISOString().slice(0, 10)))
    : naiveInZone(window.from, frame.zone as string);
  const upperAnchor = frame.allDay
    ? toNaiveMs(parseDate(window.to.toISOString().slice(0, 10)))
    : naiveInZone(window.to, frame.zone as string);
  const bounds = { lower: lowerAnchor - longest - 2 * DAY_MS, upper: upperAnchor + 2 * DAY_MS };
  const generated = guarded(options, (budget) =>
    generateStarts(parsed, frame, bounds, budget, resolveTzid),
  );
  if (!generated.ok) {
    return {
      ok: false,
      reason: generated.reason,
      cacheable: generated.cacheable,
      first: firstOccurrence(series),
    };
  }
  const starts = generated.value;
  const exclusions = exdateExclusions(parsed.exdates, frame, resolveTzid);
  const occurrences: Occurrence[] = [];
  const seen = new Set<string>();
  for (const { naive, durationMs } of starts) {
    const local = fromNaiveMs(naive);
    if (frame.allDay) {
      const date = formatDate(local);
      if (exclusions.dates.has(date)) continue;
      const days = Math.max(1, Math.round((durationMs ?? frame.durationMs) / DAY_MS));
      const end = formatDate(fromNaiveMs(naive + days * DAY_MS));
      if (!datesOverlapWindow(date, end, window) || seen.has(date)) continue;
      seen.add(date);
      occurrences.push({ kind: 'date', key: date, start: date, end });
      continue;
    }
    if (exclusions.dates.has(formatDate(local))) continue;
    const start = zonedToInstant(local, frame.zone as string);
    if (exclusions.instants.has(start.getTime())) continue;
    const end = new Date(start.getTime() + (durationMs ?? frame.durationMs));
    const key = start.toISOString();
    if (!instantsOverlapWindow(start, end, window) || seen.has(key)) continue;
    seen.add(key);
    occurrences.push({ kind: 'timed', key, start, end });
  }
  occurrences.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: true, occurrences };
}

/**
 * Runs `fn` (which iterates rules) under the step guard and maps the guard's and ical.js's
 * failures to an unexpandable reason. Other errors are bugs and propagate.
 */
export function guarded<T>(
  options: { readonly maxIterations?: number; readonly deadlineMs?: number },
  fn: (budget: Budget) => T,
):
  | { ok: true; value: T }
  | {
      ok: false;
      reason: 'iteration_cap' | 'invalid_recurrence' | 'unsupported_rule';
      cacheable: boolean;
    } {
  const budget: Budget = { remaining: options.maxIterations ?? MAX_ITERATIONS };
  try {
    return {
      ok: true,
      value: withStepGuard(budget, options.deadlineMs ?? DEADLINE_MS, () => fn(budget)),
    };
  } catch (error) {
    if (error instanceof DeadlineError) {
      return { ok: false, reason: 'iteration_cap', cacheable: false };
    }
    if (error instanceof IterationCapError) {
      return { ok: false, reason: 'iteration_cap', cacheable: true };
    }
    if (error instanceof UnsupportedRuleError) {
      return { ok: false, reason: 'unsupported_rule', cacheable: true };
    }
    // ical.js changed under the guard (logged once when patching): refuse, never run unbounded.
    if (error instanceof GuardUnavailableError) {
      return { ok: false, reason: 'unsupported_rule', cacheable: true };
    }
    if (error instanceof InvalidRuleError) {
      return { ok: false, reason: 'invalid_recurrence', cacheable: true };
    }
    throw error;
  }
}
