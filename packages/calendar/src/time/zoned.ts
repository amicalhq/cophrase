// SPDX-License-Identifier: AGPL-3.0-only

// Conversions between wall-clock times in an IANA zone and instants, on the runtime's `Intl` zone
// data (no VTIMEZONE data is bundled). RFC 5545 section 3.3.5 rules:
// - a wall-clock time inside a gap (it never happened) is read with the offset in force before
//   the gap, which moves it forward by the gap's length (02:30 on a spring-forward night in
//   New York is 03:30 EDT; any time on Apia's skipped 2011-12-30 lands on 2011-12-31);
// - a wall-clock time inside an overlap (it happened twice) is the first of the two instants.

import { DAY_MS, fromNaiveMs, SECOND_MS, toNaiveMs, type LocalDateTime } from './local.ts';

// Zone names are case-insensitive to Intl, so the cache keys on the lowercased name: one entry
// per real zone however a provider spells it. Only names Intl accepts are cached; the bound is a
// backstop against offset-style names.
const formatters = new Map<string, Intl.DateTimeFormat>();
const FORMATTER_CACHE_LIMIT = 1024;

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const key = timeZone.toLowerCase();
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    if (formatters.size >= FORMATTER_CACHE_LIMIT) formatters.clear();
    formatters.set(key, formatter);
  }
  return formatter;
}

/** Whether the runtime knows `timeZone` as an IANA zone (or an alias such as `UTC`). */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.length === 0) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

function toEpochMs(instant: Date | number): number {
  const ms = typeof instant === 'number' ? instant : instant.getTime();
  if (!Number.isFinite(ms)) throw new RangeError('Invalid instant');
  return ms;
}

/** The wall-clock time in `timeZone` at `instant` (sub-second parts dropped). */
export function instantToZoned(instant: Date | number, timeZone: string): LocalDateTime {
  const ms = Math.floor(toEpochMs(instant) / SECOND_MS) * SECOND_MS;
  const fields: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  return {
    year: fields.year ?? 0,
    month: fields.month ?? 0,
    day: fields.day ?? 0,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
    second: fields.second ?? 0,
  };
}

/** The zone's UTC offset at `instant`, in milliseconds (positive east of Greenwich). */
export function offsetAt(instant: Date | number, timeZone: string): number {
  const ms = Math.floor(toEpochMs(instant) / SECOND_MS) * SECOND_MS;
  return toNaiveMs(instantToZoned(ms, timeZone)) - ms;
}

export type ZonedStatus = 'exact' | 'gap' | 'overlap';

export interface ZonedResolution {
  readonly instant: Date;
  /** `gap`: the wall-clock time never happened; `overlap`: it happened twice. */
  readonly status: ZonedStatus;
}

/** `zonedToInstant` with the gap or overlap it resolved. */
export function resolveZoned(local: LocalDateTime, timeZone: string): ZonedResolution {
  const naive = toNaiveMs(local);
  // Offsets a day either side bracket any single transition, including Apia's 24-hour skip.
  const before = offsetAt(naive - DAY_MS, timeZone);
  const after = offsetAt(naive + DAY_MS, timeZone);
  const candidates = before === after ? [naive - before] : [naive - before, naive - after];
  const matches = candidates.filter((ms) => toNaiveMs(instantToZoned(ms, timeZone)) === naive);
  if (matches.length === 2) {
    return { instant: new Date(Math.min(...matches)), status: 'overlap' };
  }
  if (matches.length === 1) return { instant: new Date(matches[0] as number), status: 'exact' };
  return { instant: new Date(naive - before), status: 'gap' };
}

/** The instant of a wall-clock time in `timeZone`, with the RFC 5545 gap and overlap rules. */
export function zonedToInstant(local: LocalDateTime, timeZone: string): Date {
  return resolveZoned(local, timeZone).instant;
}

/** The wall-clock time at `instant` read in `timeZone`, as a naive millisecond count. */
export function naiveInZone(instant: Date | number, timeZone: string): number {
  return toNaiveMs(instantToZoned(instant, timeZone));
}

/** Converts a wall-clock time from one zone to another through its instant. */
export function convertZoned(local: LocalDateTime, from: string, to: string): LocalDateTime {
  return fromNaiveMs(naiveInZone(zonedToInstant(local, from), to));
}
