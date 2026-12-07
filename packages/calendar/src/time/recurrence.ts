// SPDX-License-Identifier: AGPL-3.0-only

// Parsing of RFC 5545 recurrence lines (`RRULE`, `EXRULE`, `RDATE`, `EXDATE`) with ical.js into
// zone-neutral values. ical.js types stay inside `time/`.

import ICAL from 'ical.js';
import { validateRule } from './guard.ts';
import { formatDate, type CalendarDate, type LocalDateTime } from './local.ts';

type IcalTime = InstanceType<typeof ICAL.Time>;
type IcalRecur = InstanceType<typeof ICAL.Recur>;

/** A date or date-time from an `RDATE` or `EXDATE` value. */
export type RecurrenceDate =
  | { readonly kind: 'date'; readonly date: CalendarDate }
  | { readonly kind: 'utc'; readonly instant: Date }
  /** `tzid` null: floating, read in the event's own zone. */
  | { readonly kind: 'local'; readonly local: LocalDateTime; readonly tzid: string | null };

export interface RecurrencePeriodDate {
  readonly at: RecurrenceDate;
  /** Set for `VALUE=PERIOD` values with an explicit duration; the occurrence keeps it. */
  readonly durationMs: number | null;
}

export interface ParsedRecurrence {
  readonly rrules: readonly IcalRecur[];
  readonly exrules: readonly IcalRecur[];
  readonly rdates: readonly RecurrencePeriodDate[];
  readonly exdates: readonly RecurrenceDate[];
}

export class RecurrenceParseError extends Error {
  readonly line: string;

  constructor(message: string, line: string) {
    super(message);
    this.name = 'RecurrenceParseError';
    this.line = line;
  }
}

/** Fields of an ical.js time as a wall-clock time. */
export function icalToLocal(time: IcalTime): LocalDateTime {
  return {
    year: time.year,
    month: time.month,
    day: time.day,
    hour: time.isDate ? 0 : time.hour,
    minute: time.isDate ? 0 : time.minute,
    second: time.isDate ? 0 : time.second,
  };
}

/** A floating ical.js time (date-only when `isDate`). */
export function localToIcal(local: LocalDateTime, isDate = false): IcalTime {
  return ICAL.Time.fromData({
    year: local.year,
    month: local.month,
    day: local.day,
    hour: isDate ? 0 : local.hour,
    minute: isDate ? 0 : local.minute,
    second: isDate ? 0 : local.second,
    isDate,
  });
}

function isUtc(time: IcalTime): boolean {
  return time.zone?.tzid === 'UTC';
}

/** Converts an ical.js time from a property value into a `RecurrenceDate`. */
export function icalToRecurrenceDate(time: IcalTime, tzid: string | null): RecurrenceDate {
  if (time.isDate) return { kind: 'date', date: formatDate(time) };
  if (isUtc(time)) return { kind: 'utc', instant: time.toJSDate() };
  return { kind: 'local', local: icalToLocal(time), tzid };
}

function tzidOf(property: InstanceType<typeof ICAL.Property>): string | null {
  const tzid = property.getFirstParameter('tzid');
  return typeof tzid === 'string' && tzid.length > 0 ? tzid : null;
}

function parseRecur(value: unknown, line: string): IcalRecur {
  if (!(value instanceof ICAL.Recur)) throw new RecurrenceParseError('Expected a rule', line);
  const recur = value;
  // Shapes RFC 5545 forbids fail here; what ical.js only checks when an iterator starts fails
  // during expansion, under the step guard, as `invalid_recurrence`.
  validateRule(recur);
  return recur;
}

function durationOfPeriod(period: InstanceType<typeof ICAL.Period>): number | null {
  if (period.duration) return period.duration.toSeconds() * 1000;
  if (period.end && period.start) {
    // Both ends share the value's zone, so their naive difference is the duration except across
    // a DST change in a TZID zone, where the wall-clock difference is the closest reading.
    const ms = period.end.toUnixTime() - period.start.toUnixTime();
    return ms * 1000;
  }
  return null;
}

/** Parses recurrence lines; throws `RecurrenceParseError` on anything ical.js refuses. */
export function parseRecurrence(lines: readonly string[]): ParsedRecurrence {
  const rrules: IcalRecur[] = [];
  const exrules: IcalRecur[] = [];
  const rdates: RecurrencePeriodDate[] = [];
  const exdates: RecurrenceDate[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0) continue;
    let property: InstanceType<typeof ICAL.Property>;
    try {
      property = ICAL.Property.fromString(line);
    } catch (error) {
      throw new RecurrenceParseError(error instanceof Error ? error.message : 'Unreadable', line);
    }
    const name = property.name.toLowerCase();
    try {
      switch (name) {
        case 'rrule':
          rrules.push(parseRecur(property.getFirstValue(), line));
          break;
        case 'exrule':
          exrules.push(parseRecur(property.getFirstValue(), line));
          break;
        case 'rdate':
        case 'exdate': {
          const tzid = tzidOf(property);
          for (const value of property.getValues() as unknown[]) {
            if (value instanceof ICAL.Period) {
              if (name === 'exdate')
                throw new RecurrenceParseError('EXDATE cannot be a period', line);
              rdates.push({
                at: icalToRecurrenceDate(value.start, tzid),
                durationMs: durationOfPeriod(value),
              });
            } else if (value instanceof ICAL.Time) {
              const at = icalToRecurrenceDate(value, tzid);
              if (name === 'rdate') rdates.push({ at, durationMs: null });
              else exdates.push(at);
            } else {
              throw new RecurrenceParseError('Unreadable date value', line);
            }
          }
          break;
        }
        default:
          throw new RecurrenceParseError(`Not a recurrence line: ${property.name}`, line);
      }
    } catch (error) {
      if (error instanceof RecurrenceParseError) throw error;
      throw new RecurrenceParseError(error instanceof Error ? error.message : 'Unreadable', line);
    }
  }
  return { rrules, exrules, rdates, exdates };
}
