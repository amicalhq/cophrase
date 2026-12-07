// SPDX-License-Identifier: AGPL-3.0-only

// Wall-clock ("floating") dates and times, with no zone attached. Arithmetic runs on a naive
// millisecond count (the wall-clock fields read as if they were UTC), which has no DST and so
// keeps "same time tomorrow" exact.

/** A wall-clock date and time with no zone. Months are 1–12; seconds 0–59. */
export interface LocalDateTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/** A calendar date as `YYYY-MM-DD`. */
export type CalendarDate = string;

export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** The naive millisecond count of a wall-clock time (its fields read as UTC). */
export function toNaiveMs(local: LocalDateTime): number {
  const date = new Date(0);
  // setUTCFullYear keeps years 0–99 literal, which Date.UTC would map to 1900–1999.
  date.setUTCFullYear(local.year, local.month - 1, local.day);
  date.setUTCHours(local.hour, local.minute, local.second, 0);
  return date.getTime();
}

/** The wall-clock time of a naive millisecond count. Sub-second parts are dropped. */
export function fromNaiveMs(ms: number): LocalDateTime {
  const date = new Date(Math.floor(ms / SECOND_MS) * SECOND_MS);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

export function compareLocal(a: LocalDateTime, b: LocalDateTime): number {
  return toNaiveMs(a) - toNaiveMs(b);
}

export function addSeconds(local: LocalDateTime, seconds: number): LocalDateTime {
  return fromNaiveMs(toNaiveMs(local) + seconds * SECOND_MS);
}

/** `YYYY-MM-DDTHH:MM:SS`. */
export function formatLocal(local: LocalDateTime): string {
  return `${formatDate(local)}T${pad(local.hour, 2)}:${pad(local.minute, 2)}:${pad(local.second, 2)}`;
}

/** Parses `YYYY-MM-DDTHH:MM[:SS]`; throws on anything else or an impossible date. */
export function parseLocal(value: string): LocalDateTime {
  const match = LOCAL_RE.exec(value);
  if (!match) throw new RangeError(`Not a local date-time: ${value}`);
  const local = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0),
  };
  if (!isValidLocal(local)) throw new RangeError(`Not a valid local date-time: ${value}`);
  return local;
}

export function isValidLocal(local: LocalDateTime): boolean {
  return (
    Number.isInteger(local.year) &&
    local.year >= 1 &&
    local.year <= 9999 &&
    local.month >= 1 &&
    local.month <= 12 &&
    local.day >= 1 &&
    local.day <= daysInMonth(local.year, local.month) &&
    local.hour >= 0 &&
    local.hour <= 23 &&
    local.minute >= 0 &&
    local.minute <= 59 &&
    local.second >= 0 &&
    local.second <= 59
  );
}

/** `YYYY-MM-DD` of a wall-clock time (or of any object with year, month and day). */
export function formatDate(local: Pick<LocalDateTime, 'year' | 'month' | 'day'>): CalendarDate {
  return `${pad(local.year, 4)}-${pad(local.month, 2)}-${pad(local.day, 2)}`;
}

/** Parses `YYYY-MM-DD` into midnight of that date; throws on anything else. */
export function parseDate(value: CalendarDate): LocalDateTime {
  const match = DATE_RE.exec(value);
  if (!match) throw new RangeError(`Not a date: ${value}`);
  const local = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: 0,
    minute: 0,
    second: 0,
  };
  if (!isValidLocal(local)) throw new RangeError(`Not a valid date: ${value}`);
  return local;
}

export function isCalendarDate(value: string): boolean {
  try {
    parseDate(value);
    return true;
  } catch {
    return false;
  }
}

export function addDays(date: CalendarDate, days: number): CalendarDate {
  return formatDate(fromNaiveMs(toNaiveMs(parseDate(date)) + days * DAY_MS));
}

/** Whole days from `a` to `b` (negative when `b` is earlier). */
export function daysBetween(a: CalendarDate, b: CalendarDate): number {
  return Math.round((toNaiveMs(parseDate(b)) - toNaiveMs(parseDate(a))) / DAY_MS);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekdayOf(date: CalendarDate): number {
  return new Date(toNaiveMs(parseDate(date))).getUTCDay();
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Seconds since local midnight. */
export function secondOfDay(local: LocalDateTime): number {
  return local.hour * 3600 + local.minute * 60 + local.second;
}

/** The wall-clock time at `seconds` past midnight of `date`. */
export function atSecondOfDay(date: CalendarDate, seconds: number): LocalDateTime {
  return fromNaiveMs(toNaiveMs(parseDate(date)) + seconds * SECOND_MS);
}
