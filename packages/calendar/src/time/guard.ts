// SPDX-License-Identifier: AGPL-3.0-only

// Guards around ical.js's iterator, which recurrence data from providers and invites reaches.
//
// Bounded work. ical.js's `next()` steps a contracting rule unit by unit until a candidate
// passes, so an unsatisfiable rule (DAILY;INTERVAL=7;BYDAY=MO from a Wednesday) never returns,
// and YEARLY initialisation can walk to the year 20000. `withStepGuard` patches the iterator's
// inner-loop methods once, process-wide: inside a guarded call every step charges the
// expansion's iteration budget and checks its wall-clock deadline, throwing
// `IterationCapError`. Outside a guarded call the patch only reads a null.
//
// Supported shapes. ical.js returns wrong dates for some valid rules; `classifyRule` routes
// those to `unsupported_rule` (the read path then asks the provider) instead of showing them:
// BYWEEKNO, BYYEARDAY, BYSETPOS without BYDAY, ordinal BYDAY in year scope, SECONDLY and
// MINUTELY, and intervals that share a factor with a filter's period (DAILY;INTERVAL=7 with
// BYDAY, HOURLY with BYHOUR, MONTHLY with BYMONTH, YEARLY on dates some years lack). The fuzz
// test compares every supported shape against a brute-force reference expander.
//
// Wrong rollovers. ical.js rolls invalid month days into the next month (YEARLY;BYMONTH=4 with
// day 31 gives May 1) where RFC 5545 skips them; `matchesDayParts` drops those results.
//
// Unsatisfiable filters. `scanRule` checks the date filters on every day of a 400-year
// Gregorian cycle; a rule no date passes generates nothing past DTSTART (RFC 5545).

import ICAL from 'ical.js';
import { daysInMonth, isLeapYear, type LocalDateTime } from './local.ts';

type IcalRecur = InstanceType<typeof ICAL.Recur>;

const CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Largest INTERVAL accepted: ical.js loops INTERVAL times inside some single steps. */
export const MAX_INTERVAL = 10_000;

/** Raised when an expansion runs out of iterations or time. */
export class IterationCapError extends Error {}

/** A shared iteration budget across every rule of one expansion. */
export interface Budget {
  remaining: number;
}

export function spendSteps(budget: Budget, steps: number): void {
  if (steps <= 0) return;
  budget.remaining -= steps;
  if (budget.remaining < 0) throw new IterationCapError('iteration cap');
}

interface StepGuard {
  readonly budget: Budget;
  readonly deadline: number;
  ticks: number;
}

let active: StepGuard | null = null;
let patchState: 'unpatched' | 'patched' | 'failed' = 'unpatched';

/**
 * The installed ical.js lacks a method the step guard wraps (a version change). Expansion is
 * refused (`unsupported_rule`) rather than run unbounded.
 */
export class GuardUnavailableError extends Error {}

/** Raised when an expansion passes its wall-clock backstop: load-dependent, never cache it. */
export class DeadlineError extends IterationCapError {}

function tick(): void {
  const guard = active;
  if (!guard) return;
  spendSteps(guard.budget, 1);
  guard.ticks += 1;
  if ((guard.ticks & 255) === 0 && performance.now() > guard.deadline) {
    throw new DeadlineError('deadline');
  }
}

/** The iterator methods every internal loop of ical.js 2.x goes through. */
const STEP_METHODS = [
  'check_contracting_rules',
  'increment_year',
  'increment_month',
  'increment_monthday',
  'expand_year_days',
  'next_month',
  'next_week',
  'next_year',
];

/**
 * Wraps the step methods once. Every name is checked before anything is wrapped, so a missing
 * method leaves ical.js untouched; the failure is remembered (and logged once) and every guarded
 * call then refuses to run.
 */
function patchIterator(): boolean {
  if (patchState !== 'unpatched') return patchState === 'patched';
  const missing = wrapStepMethods(
    ICAL.RecurIterator.prototype as unknown as Record<string, unknown>,
  );
  if (missing.length > 0) {
    patchState = 'failed';
    console.warn(
      `[calendar/time] ical.js RecurIterator lacks ${missing.join(', ')}; local recurrence expansion is off`,
    );
    return false;
  }
  patchState = 'patched';
  return true;
}

/**
 * Wraps every step method of `proto` with the tick, or none: returns the missing names, and
 * touches nothing when any is missing.
 */
export function wrapStepMethods(proto: Record<string, unknown>): string[] {
  const missing = STEP_METHODS.filter((name) => typeof proto[name] !== 'function');
  if (missing.length > 0) return missing;
  for (const name of STEP_METHODS) {
    const original = proto[name] as (...a: unknown[]) => unknown;
    proto[name] = function (this: unknown, ...args: unknown[]): unknown {
      tick();
      return original.apply(this, args);
    };
  }
  return [];
}

/** Tests only: behave as if patching had failed; returns a function that restores the state. */
export function simulateGuardFailureForTests(): () => void {
  const previous = patchState;
  patchState = 'failed';
  return () => {
    patchState = previous;
  };
}

/** Whether a step guard is active (ical.js iteration is bounded right now). */
export function guardActive(): boolean {
  return active !== null;
}

/**
 * Runs `fn` with every ical.js iterator step charged to `budget` and bounded by `deadlineMs`.
 * Nested calls keep the outer guard's deadline and budget. Throws `GuardUnavailableError` when
 * the iterator could not be patched.
 */
export function withStepGuard<T>(budget: Budget, deadlineMs: number, fn: () => T): T {
  if (!patchIterator()) throw new GuardUnavailableError('step guard unavailable');
  if (active) return fn();
  active = { budget, deadline: performance.now() + deadlineMs, ticks: 0 };
  try {
    return fn();
  } finally {
    active = null;
  }
}

interface ByDayEntry {
  readonly pos: number | null;
  readonly weekday: number;
}

function numbers(recur: IcalRecur, part: string): number[] | null {
  const value = (recur.parts as Record<string, unknown>)[part];
  return Array.isArray(value) && value.length > 0 ? (value as number[]) : null;
}

function byDay(recur: IcalRecur): ByDayEntry[] | null {
  const value = (recur.parts as Record<string, unknown>).BYDAY;
  if (!Array.isArray(value) || value.length === 0) return null;
  return (value as string[]).map((item) => {
    const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item);
    if (!match) throw new Error(`invalid BYDAY value "${item}"`);
    return {
      pos: match[1] === undefined ? null : Number(match[1]),
      weekday: CODES.indexOf(match[2] as string),
    };
  });
}

function inRange(values: number[] | null, min: number, max: number): boolean {
  return values === null || values.every((v) => Number.isInteger(v) && v >= min && v <= max);
}

function inSignedRange(values: number[] | null, max: number): boolean {
  return (
    values === null || values.every((v) => Number.isInteger(v) && v !== 0 && Math.abs(v) <= max)
  );
}

/** Throws on rule shapes RFC 5545 forbids (and ical.js may loop on). */
export function validateRule(recur: IcalRecur): void {
  const days = byDay(recur);
  const monthlyOrYearly = recur.freq === 'MONTHLY' || recur.freq === 'YEARLY';
  if (days?.some((d) => d.pos !== null) && !monthlyOrYearly) {
    throw new Error('BYDAY ordinals need FREQ=MONTHLY or YEARLY');
  }
  if (days?.some((d) => d.pos !== null && (d.pos === 0 || Math.abs(d.pos) > 53))) {
    throw new Error('BYDAY ordinal out of range');
  }
  if (numbers(recur, 'BYWEEKNO') && recur.freq !== 'YEARLY') {
    throw new Error('BYWEEKNO needs FREQ=YEARLY');
  }
  if (!inSignedRange(numbers(recur, 'BYMONTHDAY'), 31)) throw new Error('Month day out of range');
  if (!inSignedRange(numbers(recur, 'BYYEARDAY'), 366)) throw new Error('Year day out of range');
  if (!inSignedRange(numbers(recur, 'BYWEEKNO'), 53)) throw new Error('Week number out of range');
  if (!inSignedRange(numbers(recur, 'BYSETPOS'), 366)) throw new Error('Set position out of range');
  if (!inRange(numbers(recur, 'BYMONTH'), 1, 12)) throw new Error('Month out of range');
  if (!inRange(numbers(recur, 'BYHOUR'), 0, 23)) throw new Error('Hour out of range');
  if (!inRange(numbers(recur, 'BYMINUTE'), 0, 59)) throw new Error('Minute out of range');
  if (!inRange(numbers(recur, 'BYSECOND'), 0, 60)) throw new Error('Second out of range');
  const interval = recur.interval || 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > MAX_INTERVAL) {
    throw new Error('Interval out of range');
  }
}

export interface ScanResult {
  /** Some date in the Gregorian cycle passes every date filter. */
  readonly satisfiable: boolean;
  /** Every year of the cycle has a passing date. */
  readonly everyYear: boolean;
  /** Every month of the cycle has a passing date. */
  readonly everyMonth: boolean;
}

const CYCLE_START = 2000;
const CYCLE_YEARS = 400;
const scanCache = new Map<string, ScanResult>();
const SCAN_CACHE_LIMIT = 2048;

/**
 * Tests the rule's date filters (BYMONTH, BYMONTHDAY, BYYEARDAY, BYDAY with ordinals in the
 * rule's month or year scope) on every day of a 400-year cycle. BYWEEKNO and BYSETPOS are left
 * out, which can only over-report satisfiability.
 */
export function scanRule(recur: IcalRecur): ScanResult {
  const months = numbers(recur, 'BYMONTH');
  const monthDays = numbers(recur, 'BYMONTHDAY');
  const yearDays = numbers(recur, 'BYYEARDAY');
  const days = byDay(recur);
  if (!months && !monthDays && !yearDays && !days) {
    return { satisfiable: true, everyYear: true, everyMonth: true };
  }
  const key = `${recur.freq}|${String(months)}|${String(monthDays)}|${String(yearDays)}|${String(
    (recur.parts as Record<string, unknown>).BYDAY,
  )}`;
  const cached = scanCache.get(key);
  if (cached) return cached;

  const monthSet = months ? new Set(months) : null;
  const yearScope = recur.freq === 'YEARLY' && !months;
  let weekday = 6; // 2000-01-01 was a Saturday.
  let satisfiable = false;
  let everyYear = true;
  let everyMonth = true;
  for (let y = CYCLE_START; y < CYCLE_START + CYCLE_YEARS; y += 1) {
    const daysInYear = isLeapYear(y) ? 366 : 365;
    const yearTotals = [0, 0, 0, 0, 0, 0, 0];
    {
      let wd = weekday;
      for (let i = 0; i < daysInYear; i += 1) {
        yearTotals[wd] = (yearTotals[wd] as number) + 1;
        wd = (wd + 1) % 7;
      }
    }
    const yearSeen = [0, 0, 0, 0, 0, 0, 0];
    let yearDay = 0;
    let yearHit = false;
    for (let m = 1; m <= 12; m += 1) {
      const dim = daysInMonth(y, m);
      const monthSeen = [0, 0, 0, 0, 0, 0, 0];
      let monthHit = false;
      for (let d = 1; d <= dim; d += 1) {
        yearDay += 1;
        yearSeen[weekday] = (yearSeen[weekday] as number) + 1;
        monthSeen[weekday] = (monthSeen[weekday] as number) + 1;
        let pass = !monthSet || monthSet.has(m);
        if (pass && monthDays) pass = monthDays.some((v) => (v > 0 ? v === d : dim + v + 1 === d));
        if (pass && yearDays) {
          pass = yearDays.some((v) => (v > 0 ? v === yearDay : daysInYear + v + 1 === yearDay));
        }
        if (pass && days) {
          pass = days.some((entry) => {
            if (entry.weekday !== weekday) return false;
            if (entry.pos === null) return true;
            const seen = yearScope ? (yearSeen[weekday] as number) : (monthSeen[weekday] as number);
            const total = yearScope
              ? (yearTotals[weekday] as number)
              : Math.floor((dim - d) / 7) + (monthSeen[weekday] as number);
            return entry.pos > 0 ? entry.pos === seen : total + entry.pos + 1 === seen;
          });
        }
        if (pass) monthHit = true;
        weekday = (weekday + 1) % 7;
      }
      if (monthHit) yearHit = true;
      else everyMonth = false;
    }
    if (yearHit) satisfiable = true;
    else everyYear = false;
  }
  const result: ScanResult = { satisfiable, everyYear, everyMonth };
  if (scanCache.size >= SCAN_CACHE_LIMIT) scanCache.clear();
  scanCache.set(key, result);
  return result;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Why ical.js cannot be trusted with this rule, or null when it can (see the module note). The
 * rule's implicit parts must already be explicit (`withExplicitDay`).
 */
export function unsupportedReason(recur: IcalRecur): string | null {
  const interval = recur.interval || 1;
  const days = byDay(recur);
  const months = numbers(recur, 'BYMONTH');
  const monthDays = numbers(recur, 'BYMONTHDAY');
  const setPos = numbers(recur, 'BYSETPOS');
  const ordinals = days?.some((d) => d.pos !== null) ?? false;
  const freq = recur.freq;
  // A whitelist: the shapes calendar apps write, each checked against the reference expander.
  const anyPart = Object.values(recur.parts).some((v) => Array.isArray(v) && v.length > 0);
  if (freq === 'HOURLY' && !anyPart) return null;
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
    return `${freq} frequency`;
  }
  for (const part of ['BYSECOND', 'BYMINUTE', 'BYHOUR', 'BYWEEKNO', 'BYYEARDAY']) {
    if (numbers(recur, part)) return part;
  }
  if (setPos && (!days || monthDays || (freq !== 'MONTHLY' && freq !== 'YEARLY'))) {
    return 'BYSETPOS outside MONTHLY/YEARLY BYDAY';
  }
  switch (freq) {
    case 'DAILY':
    case 'WEEKLY':
      // ical.js tests these by stepping day by day and compares negative month days literally.
      if (monthDays?.some((v) => v < 0)) return 'negative BYMONTHDAY in a day-stepped rule';
      if (freq === 'WEEKLY' && monthDays) return 'WEEKLY with BYMONTHDAY';
      if (freq === 'DAILY' && days && gcd(interval, 7) > 1) return 'DAILY interval vs BYDAY';
      if (interval > 1 && (months || monthDays)) return 'interval with month filters';
      break;
    case 'MONTHLY':
      if (months && interval > 1) return 'MONTHLY interval with BYMONTH';
      if (interval > 1 && !scanRule(recur).everyMonth && gcd(interval, 12) > 1) {
        return 'MONTHLY interval vs months without a match';
      }
      break;
    case 'YEARLY':
      if (!months) return 'YEARLY without BYMONTH';
      // RFC 5545 applies BYSETPOS to the whole year; ical.js applies it per month.
      if (setPos && months.length > 1) return 'YEARLY BYSETPOS across months';
      // ical.js resolves negative month days against one month only.
      if (monthDays?.some((v) => v < 0) && (months.length > 1 || monthDays.length > 1)) {
        return 'YEARLY negative BYMONTHDAY with several months or days';
      }
      if (days && monthDays && months.length > 1)
        return 'YEARLY BYDAY with BYMONTHDAY across months';
      if (interval > 1 && !scanRule(recur).everyYear)
        return 'YEARLY interval vs years without a match';
      break;
  }
  if (ordinals && days && monthDays) return 'ordinal BYDAY with BYMONTHDAY';
  return null;
}

/** Whether a generated date honours BYMONTH and BYMONTHDAY (drops ical.js month rollovers). */
export function matchesDayParts(recur: IcalRecur, local: LocalDateTime): boolean {
  const months = numbers(recur, 'BYMONTH');
  if (months && !months.includes(local.month)) return false;
  const monthDays = numbers(recur, 'BYMONTHDAY');
  if (monthDays) {
    const dim = daysInMonth(local.year, local.month);
    if (!monthDays.some((v) => (v > 0 ? v === local.day : dim + v + 1 === local.day))) return false;
  }
  return true;
}
