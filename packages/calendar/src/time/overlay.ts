// SPDX-License-Identifier: AGPL-3.0-only

// Exceptions and cancellations laid over a series' expanded occurrences. An exception replaces the
// occurrence with the same original start wherever it moved: one moved out of the window hides
// its occurrence, one moved into the window shows although its original start is outside it. A
// cancelled occurrence (an EXDATE-like cancellation or a cancelled exception) hides it.
//
// An exception whose original start is not an occurrence of the series (the series changed under
// it, or the provider recorded the original start differently) replaces nothing. Such orphans are
// returned separately, not mixed into `instances`; the read path shows them as standalone events
// (as Google does), and can tell them apart from exceptions that replace an occurrence.

import { addDays, parseDate, toNaiveMs } from './local.ts';
import {
  DEADLINE_MS,
  datesOverlapWindow,
  expandSeries,
  instantOf,
  isDateTime,
  originalStartKey,
  overlapsWindow,
  type EventTimeLike,
  type ExpandWindow,
  type Occurrence,
  type SeriesInput,
} from './expand.ts';

export interface ExceptionInput<T> {
  /** The occurrence this exception replaces. */
  readonly originalStart: EventTimeLike;
  /** Where the exception is now. */
  readonly start: EventTimeLike;
  readonly end: EventTimeLike;
  /** A cancelled exception hides its occurrence and shows nothing. */
  readonly cancelled?: boolean;
  readonly value: T;
}

export type OverlaidInstance<T> =
  | { readonly kind: 'occurrence'; readonly occurrence: Occurrence }
  | {
      readonly kind: 'exception';
      /** `originalStartKey` of the occurrence it replaces. */
      readonly key: string;
      readonly start: EventTimeLike;
      readonly end: EventTimeLike;
      readonly value: T;
    };

export interface OrphanedException<T> {
  /** `originalStartKey` that matches no occurrence of the series. */
  readonly key: string;
  readonly value: T;
}

export interface OverlayResult<T> {
  /** Sorted by start instant. */
  readonly instances: OverlaidInstance<T>[];
  readonly orphans: OrphanedException<T>[];
}

export interface OverlayOptions {
  /**
   * The series, to check exceptions whose original start lies outside the window. Without it
   * only originals inside the window are checked against `occurrences`.
   */
  readonly series?: SeriesInput;
}

/** Sort position: the instant for timed values, UTC midnight for dates. */
function instantValue(time: EventTimeLike): number {
  return isDateTime(time) ? toNaiveMs(parseDate(time.date)) : instantOf(time).getTime();
}

function startOf<T>(instance: OverlaidInstance<T>): number {
  if (instance.kind === 'exception') return instantValue(instance.start);
  const occurrence = instance.occurrence;
  return occurrence.kind === 'date'
    ? toNaiveMs(parseDate(occurrence.start))
    : occurrence.start.getTime();
}

/** Whether an occurrence starting at `original` would be inside the expansion of `window`. */
function originalInWindow(original: EventTimeLike, window: ExpandWindow): boolean {
  if (isDateTime(original))
    return datesOverlapWindow(original.date, addDays(original.date, 1), window);
  const at = instantOf(original).getTime();
  return at >= window.from.getTime() && at < window.to.getTime();
}

/** At most this many out-of-window originals are checked against the series per overlay. */
export const MAX_ORIGINAL_CHECKS = 50;

/** One budget for every check of one overlay: a shared deadline and a count. */
interface CheckBudget {
  readonly deadline: number;
  checks: number;
}

function isOccurrenceOf(
  series: SeriesInput,
  original: EventTimeLike,
  key: string,
  budget: CheckBudget,
): boolean | null {
  const remainingMs = budget.deadline - performance.now();
  if (budget.checks >= MAX_ORIGINAL_CHECKS || remainingMs <= 0) return null;
  budget.checks += 1;
  const window: ExpandWindow = isDateTime(original)
    ? {
        from: new Date(`${original.date}T00:00:00Z`),
        to: new Date(`${addDays(original.date, 1)}T00:00:00Z`),
        allDayZone: 'UTC',
      }
    : { from: instantOf(original), to: new Date(instantOf(original).getTime() + 1) };
  const expanded = expandSeries(series, window, { deadlineMs: remainingMs });
  if (!expanded.ok) return null;
  return expanded.occurrences.some((o) => o.key === key);
}

/**
 * Instances of one series in `window`: occurrences minus those replaced or cancelled, plus every
 * non-cancelled exception that overlaps the window and replaces a real occurrence. Pass all of
 * the series' exceptions, not only those stored inside the window.
 */
export function overlayExceptions<T>(
  occurrences: readonly Occurrence[],
  exceptions: readonly ExceptionInput<T>[],
  cancelled: readonly EventTimeLike[],
  window: ExpandWindow,
  options: OverlayOptions = {},
): OverlayResult<T> {
  const occurrenceKeys = new Set(occurrences.map((o) => o.key));
  const hidden = new Set<string>(cancelled.map(originalStartKey));
  for (const exception of exceptions) hidden.add(originalStartKey(exception.originalStart));
  const instances: OverlaidInstance<T>[] = [];
  const orphans: OrphanedException<T>[] = [];
  for (const occurrence of occurrences) {
    if (!hidden.has(occurrence.key)) instances.push({ kind: 'occurrence', occurrence });
  }
  // Checks of originals outside the window share one deadline and a count, so a series with
  // many exceptions costs at most one expansion's time; past it, originals count as verified.
  const budget: CheckBudget = { deadline: performance.now() + DEADLINE_MS, checks: 0 };
  for (const exception of exceptions) {
    if (exception.cancelled) continue;
    const key = originalStartKey(exception.originalStart);
    const inWindow = originalInWindow(exception.originalStart, window);
    const shown = overlapsWindow(exception.start, exception.end, window);
    // An exception neither shown here nor replacing an occurrence here needs no check.
    if (!inWindow && !shown) continue;
    const real = inWindow
      ? occurrenceKeys.has(key)
      : options.series
        ? (isOccurrenceOf(options.series, exception.originalStart, key, budget) ?? true)
        : true;
    if (!real) {
      orphans.push({ key, value: exception.value });
      continue;
    }
    if (!shown) continue;
    instances.push({
      kind: 'exception',
      key,
      start: exception.start,
      end: exception.end,
      value: exception.value,
    });
  }
  instances.sort((a, b) => startOf(a) - startOf(b));
  return { instances, orphans };
}
