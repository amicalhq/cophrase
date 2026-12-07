// SPDX-License-Identifier: AGPL-3.0-only

// The iTIP reader (RFC 5546) for invitation parts found in mail. Input is untrusted: everything
// is bounded by `ICS_LIMITS`, only text and time values are kept (ATTACH, URL, IMAGE, CONFERENCE
// and the like are dropped and never fetched), recurrence lines are carried as written and
// never expanded here (any expansion goes through `time/expandSeries`, which is guarded), and a
// part that breaks a rule comes back as a refusal, never as an exception.
//
// A property given more than once (two ORGANIZERs, two SUMMARYs) is read from its first
// occurrence, as is a repeated parameter; later ones never override what was read, and Google's
// import reader takes the same first one (the differential test holds both to it). UID is the
// exception that refuses: VEVENTs of one part must all carry the same UID.
import {
  CALENDAR_METHODS,
  RecurrenceLine,
  type CalendarMethod,
  type EventResponse,
  type EventTime,
} from '@cophrase/contracts';
import { addDays, parseLocal, resolveTimeZone, zonedToInstant } from '../time/index.ts';
import { ICS_LIMITS, lex, type Component, type ContentLine, type IcsRefusal } from './lexer.ts';

/** Why a part could not be read (stored as an `unreadable` invite; never shown verbatim). */
export type ItipRefusal =
  | IcsRefusal
  | 'no_method'
  | 'unknown_method'
  | 'method_mismatch'
  | 'no_event'
  | 'no_uid'
  | 'mixed_uid'
  | 'too_many_events';

export const TEXT_LIMITS = {
  uid: 1000,
  summary: 1024,
  location: 1024,
  name: 200,
  email: 320,
  comment: 1000,
  recurrenceLines: 20,
} as const;

export interface InvitePerson {
  /** Lowercased address from a `mailto:` CAL-ADDRESS. */
  email: string;
  /** `CN`, control characters removed. */
  name: string | null;
}

export interface InviteAttendee extends InvitePerson {
  partstat: EventResponse;
  optional: boolean;
  /** `CUTYPE` ROOM or RESOURCE. */
  resource: boolean;
}

/** `RECURRENCE-ID` normalized: a date, or an instant in UTC. */
export type RecurrenceId = { date: string } | { instant: string };

export interface ParsedInvite {
  method: CalendarMethod;
  uid: string;
  sequence: number;
  /** ISO instant; null when absent or not a UTC date-time. */
  dtstamp: string | null;
  recurrenceId: RecurrenceId | null;
  organizer: (InvitePerson & { sentBy: string | null }) | null;
  summary: string | null;
  location: string | null;
  start: EventTime | null;
  end: EventTime | null;
  /** The event's own zone could not be resolved (times are then null). */
  unknownTimeZone: boolean;
  /** RRULE/RDATE/EXDATE lines of the main event, as written (not expanded). */
  recurrence: string[];
  status: 'confirmed' | 'tentative' | 'cancelled' | null;
  attendees: InviteAttendee[];
  /** Other VEVENTs of the same UID (overridden occurrences) in the part. */
  overrides: number;
}

export type ParseResult = { ok: true; invite: ParsedInvite } | { ok: false; reason: ItipRefusal };

export interface ParseOptions {
  /**
   * The method the message's Content-Type named (`method=`); RFC 6047 requires the calendar's
   * METHOD to match it, and a part where they differ is refused.
   */
  expectedMethod?: CalendarMethod | null;
  /** Zone for floating times (no TZID, no `Z`); without it they read as UTC with no zone. */
  floatingZone?: string | null;
}

/** At most this many VEVENTs (a master and its overridden occurrences). */
const MAX_EVENTS = 40;

/** Removes control characters (other than newline and tab) and trims; null when empty. */
export function cleanText(value: string, max: number): string | null {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    // Unicode line and paragraph separators are line breaks to some readers: one newline.
    if (code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    if ((code < 0x20 && code !== 0x0a && code !== 0x09) || code === 0x7f) continue;
    if (code >= 0x80 && code <= 0x9f) continue;
    // Bidirectional overrides and isolates can disguise text; zero-width ones hide it.
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    if (code === 0x200b || code === 0x200e || code === 0x200f || code === 0xfeff) continue;
    out += char;
    if (out.length >= max) break;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : null;
}

/**
 * `cleanText` on one line: newlines and tabs become single spaces. For values that end up in a
 * header or a parameter (display names, which a reply puts in its To; summaries, which become a
 * subject) and that a single line shows anyway (location).
 */
export function cleanLine(value: string, max: number): string | null {
  const text = cleanText(value, max);
  if (text === null) return null;
  const line = text
    .replace(/[\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return line.length > 0 ? line : null;
}

/** RFC 5545 TEXT value: `\\`, `\;`, `\,`, `\n`/`\N` decoded; other escapes keep the character. */
export function decodeText(value: string): string {
  if (!value.includes('\\')) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]!;
    if (char === '\\' && i + 1 < value.length) {
      const next = value[i + 1]!;
      out += next === 'n' || next === 'N' ? '\n' : next;
      i += 1;
    } else out += char;
  }
  return out;
}

// Printable ASCII only: RFC 5322 `atext` and dots in the local part, letters, digits, dots and
// dashes in the domain. No percent-decoding, no quoted local parts, no internationalized
// addresses: nothing that two readers could see differently (controls, bidi or zero-width
// characters, look-alikes) can become an organizer or attendee. Such an address is dropped,
// which leaves an organizer null and the invite unverified.
const EMAIL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/** The address of a `mailto:` CAL-ADDRESS, lowercased; null for anything else. */
export function calAddress(value: string): string | null {
  const trimmed = value.trim();
  if (!/^mailto:/i.test(trimmed)) return null;
  const address = trimmed.slice(7).trim();
  if (address.length > TEXT_LIMITS.email || !EMAIL.test(address)) return null;
  const at = address.indexOf('@');
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return null;
  if (!domain.includes('.') && domain.toLowerCase() !== 'localhost') return null;
  return address.toLowerCase();
}

function param(line: ContentLine, name: string): string | undefined {
  return line.params.get(name)?.[0];
}

function first(component: Component, name: string): ContentLine | undefined {
  return component.properties.find((p) => p.name === name);
}

function all(component: Component, name: string): ContentLine[] {
  return component.properties.filter((p) => p.name === name);
}

function person(line: ContentLine | undefined): InvitePerson | null {
  if (!line) return null;
  const email = calAddress(line.value);
  if (!email) return null;
  const cn = param(line, 'CN');
  return { email, name: cn ? cleanLine(cn, TEXT_LIMITS.name) : null };
}

const PARTSTATS: Record<string, EventResponse> = {
  'NEEDS-ACTION': 'needsAction',
  ACCEPTED: 'accepted',
  TENTATIVE: 'tentative',
  DECLINED: 'declined',
};

function attendee(line: ContentLine): InviteAttendee | null {
  const base = person(line);
  if (!base) return null;
  const cutype = (param(line, 'CUTYPE') ?? '').toUpperCase();
  return {
    ...base,
    partstat: PARTSTATS[(param(line, 'PARTSTAT') ?? '').toUpperCase()] ?? 'needsAction',
    optional: ['OPT-PARTICIPANT', 'NON-PARTICIPANT'].includes(
      (param(line, 'ROLE') ?? '').toUpperCase(),
    ),
    resource: cutype === 'ROOM' || cutype === 'RESOURCE',
  };
}

const DATE_VALUE = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME_VALUE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

type TimeValue =
  | { kind: 'date'; date: string }
  | { kind: 'instant'; instant: string; timeZone: string | null }
  | { kind: 'unknown_zone' };

function validDate(year: string, month: string, day: string): string | null {
  const value = `${year}-${month}-${day}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value
    ? null
    : value;
}

/** A DTSTART/DTEND/RECURRENCE-ID value; null when malformed. */
function timeValue(line: ContentLine | undefined, floatingZone: string | null): TimeValue | null {
  if (!line) return null;
  const value = line.value.trim();
  const dateMatch = DATE_VALUE.exec(value);
  if (dateMatch) {
    const date = validDate(dateMatch[1]!, dateMatch[2]!, dateMatch[3]!);
    return date ? { kind: 'date', date } : null;
  }
  if ((param(line, 'VALUE') ?? '').toUpperCase() === 'DATE') return null;
  const match = DATE_TIME_VALUE.exec(value);
  if (!match) return null;
  const date = validDate(match[1]!, match[2]!, match[3]!);
  if (!date) return null;
  const [hour, minute, second] = [Number(match[4]), Number(match[5]), Number(match[6])];
  if (hour > 23 || minute > 59 || second > 60) return null;
  const clock = `${match[4]}:${match[5]}:${second === 60 ? '59' : match[6]}`;
  if (match[7] === 'Z')
    return { kind: 'instant', instant: `${date}T${clock}.000Z`, timeZone: null };
  const tzid = param(line, 'TZID');
  const zone = tzid ? resolveTimeZone(tzid.slice(0, 128)) : floatingZone;
  if (tzid && !zone) return { kind: 'unknown_zone' };
  if (!zone) return { kind: 'instant', instant: `${date}T${clock}.000Z`, timeZone: null };
  try {
    const instant = zonedToInstant(parseLocal(`${date}T${clock}`), zone);
    return { kind: 'instant', instant: instant.toISOString(), timeZone: tzid ? zone : null };
  } catch {
    return null;
  }
}

/** RFC 5545 DURATION in milliseconds and whole days (for date events); null when malformed. */
function duration(value: string): { ms: number; days: number } | null {
  const trimmed = value.trim();
  if (trimmed.length > 64) return null;
  const match =
    /^\+?P(?:(\d{1,6})W|(\d{1,6})D(?:T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,6})S)?)?|T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,6})S)?)$/.exec(
      trimmed,
    );
  if (!match || trimmed.endsWith('T')) return null;
  const weeks = Number(match[1] ?? 0);
  const days = Number(match[2] ?? 0) + weeks * 7;
  const hours = Number(match[3] ?? match[6] ?? 0);
  const minutes = Number(match[4] ?? match[7] ?? 0);
  const seconds = Number(match[5] ?? match[8] ?? 0);
  const ms = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  // Up to a year: anything longer is not a meeting and would only distort the card.
  if (ms > 366 * 86_400_000) return null;
  return { ms, days };
}

function toEventTime(value: TimeValue): EventTime | null {
  if (value.kind === 'date') return { date: value.date };
  if (value.kind === 'instant') return { instant: value.instant, timeZone: value.timeZone };
  return null;
}

function eventTimes(
  event: Component,
  floatingZone: string | null,
): { start: EventTime | null; end: EventTime | null; unknownTimeZone: boolean } {
  const startValue = timeValue(first(event, 'DTSTART'), floatingZone);
  if (!startValue || startValue.kind === 'unknown_zone') {
    return { start: null, end: null, unknownTimeZone: startValue?.kind === 'unknown_zone' };
  }
  const start = toEventTime(startValue)!;
  const endValue = timeValue(first(event, 'DTEND') ?? first(event, 'DUE'), floatingZone);
  if (endValue && endValue.kind !== 'unknown_zone' && endValue.kind === startValue.kind) {
    const end = toEventTime(endValue)!;
    const after =
      'date' in start && 'date' in end
        ? end.date > start.date
        : 'instant' in start && 'instant' in end && end.instant > start.instant;
    if (after) return { start, end, unknownTimeZone: false };
  }
  const span = first(event, 'DURATION');
  const length = span ? duration(span.value) : null;
  if ('date' in start) {
    const days = length && length.days > 0 ? length.days : 1;
    return { start, end: { date: addDays(start.date, days) }, unknownTimeZone: false };
  }
  const ms = length ? length.ms : 0;
  return {
    start,
    end: {
      instant: new Date(Date.parse(start.instant) + ms).toISOString(),
      timeZone: start.timeZone,
    },
    unknownTimeZone: false,
  };
}

function recurrenceIdOf(event: Component): RecurrenceId | null | 'malformed' {
  const line = first(event, 'RECURRENCE-ID');
  if (!line) return null;
  // Zoned recurrence ids are compared as instants; an unknown zone cannot be compared.
  const value = timeValue(line, null);
  if (!value || value.kind === 'unknown_zone') return 'malformed';
  return value.kind === 'date' ? { date: value.date } : { instant: value.instant };
}

function sequenceOf(event: Component): number {
  const raw = first(event, 'SEQUENCE')?.value.trim() ?? '';
  if (!/^\d{1,9}$/.test(raw)) return 0;
  return Number(raw);
}

/**
 * DTSTAMP must be UTC (RFC 5545 3.8.7.2): a zoned one is dropped, a floating one (neither `Z`
 * nor TZID, which some senders write) is read as UTC. It is shown and stored only, never used to
 * decide anything (ordering of invites uses SEQUENCE).
 */
function dtstampOf(event: Component): string | null {
  const value = timeValue(first(event, 'DTSTAMP'), null);
  return value && value.kind === 'instant' && value.timeZone === null ? value.instant : null;
}

function statusOf(event: Component): ParsedInvite['status'] {
  const value = (first(event, 'STATUS')?.value ?? '').trim().toUpperCase();
  if (value === 'CONFIRMED') return 'confirmed';
  if (value === 'TENTATIVE') return 'tentative';
  if (value === 'CANCELLED') return 'cancelled';
  return null;
}

function recurrenceLines(event: Component): string[] {
  const out: string[] = [];
  for (const line of event.properties) {
    if (!['RRULE', 'RDATE', 'EXDATE'].includes(line.name)) continue;
    if (out.length >= TEXT_LIMITS.recurrenceLines) break;
    // Re-serialized from the parsed parts: only TZID and VALUE parameters are kept.
    const kept = ['TZID', 'VALUE']
      .map((name) => [name, param(line, name)] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
      .filter(([, value]) => /^[A-Za-z0-9/_+\-. ]{1,64}$/.test(value))
      .map(([name, value]) => `;${name}=${/[ ]/.test(value) ? `"${value}"` : value}`)
      .join('');
    const text = `${line.name}${kept}:${line.value.trim()}`;
    if (RecurrenceLine.safeParse(text).success) out.push(text);
  }
  return out;
}

function methodOf(calendar: Component): CalendarMethod | 'none' | 'unknown' {
  const line = first(calendar, 'METHOD');
  if (!line) return 'none';
  const value = line.value.trim().toUpperCase();
  return (CALENDAR_METHODS as readonly string[]).includes(value)
    ? (value as CalendarMethod)
    : 'unknown';
}

/**
 * Reads an iTIP part. Exactly one UID per part; the main VEVENT is the one without a
 * `RECURRENCE-ID` (the series or a single event), else the first (an invitation to one
 * occurrence).
 */
export function parseItip(input: string | Uint8Array, options: ParseOptions = {}): ParseResult {
  try {
    return parseUnsafe(input, options);
  } catch {
    // The layers above are written not to throw; this is the backstop for the parser contract.
    return { ok: false, reason: 'malformed' };
  }
}

function parseUnsafe(input: string | Uint8Array, options: ParseOptions): ParseResult {
  const lexed = lex(input);
  if (!lexed.ok) return lexed;
  const calendar = lexed.calendar;
  const method = methodOf(calendar);
  if (method === 'none') return { ok: false, reason: 'no_method' };
  if (method === 'unknown') return { ok: false, reason: 'unknown_method' };
  if (options.expectedMethod && options.expectedMethod !== method) {
    return { ok: false, reason: 'method_mismatch' };
  }
  const vevents = calendar.components.filter((c) => c.name === 'VEVENT');
  if (vevents.length === 0) return { ok: false, reason: 'no_event' };
  if (vevents.length > MAX_EVENTS) return { ok: false, reason: 'too_many_events' };
  let uid: string | null = null;
  for (const event of vevents) {
    const raw = first(event, 'UID')?.value ?? '';
    const value = raw.trim();
    if (value.length === 0) return { ok: false, reason: 'no_uid' };
    if (value.length > TEXT_LIMITS.uid) return { ok: false, reason: 'malformed' };
    if (uid !== null && uid !== value) return { ok: false, reason: 'mixed_uid' };
    uid = value;
    if (all(event, 'ATTENDEE').length > ICS_LIMITS.maxAttendees) {
      return { ok: false, reason: 'too_many_attendees' };
    }
  }
  const recurrenceIds = vevents.map(recurrenceIdOf);
  if (recurrenceIds.includes('malformed')) return { ok: false, reason: 'malformed' };
  const mainIndex = Math.max(
    0,
    recurrenceIds.findIndex((id) => id === null),
  );
  const main = vevents[mainIndex]!;
  const floatingZone = options.floatingZone ?? null;
  const times = eventTimes(main, floatingZone);
  const attendees: InviteAttendee[] = [];
  const seen = new Set<string>();
  for (const line of all(main, 'ATTENDEE')) {
    const parsed = attendee(line);
    if (!parsed || seen.has(parsed.email)) continue;
    seen.add(parsed.email);
    attendees.push(parsed);
  }
  const organizerLine = first(main, 'ORGANIZER');
  const organizer = person(organizerLine);
  const sentBy = organizerLine ? param(organizerLine, 'SENT-BY') : undefined;
  return {
    ok: true,
    invite: {
      method,
      uid: uid!,
      sequence: sequenceOf(main),
      dtstamp: dtstampOf(main),
      recurrenceId: recurrenceIds[mainIndex] as RecurrenceId | null,
      organizer: organizer ? { ...organizer, sentBy: sentBy ? calAddress(sentBy) : null } : null,
      summary: cleanLine(decodeText(first(main, 'SUMMARY')?.value ?? ''), TEXT_LIMITS.summary),
      location: cleanLine(decodeText(first(main, 'LOCATION')?.value ?? ''), TEXT_LIMITS.location),
      start: times.start,
      end: times.end,
      unknownTimeZone: times.unknownTimeZone,
      recurrence: recurrenceLines(main),
      status: statusOf(main),
      attendees,
      overrides: vevents.length - 1,
    },
  };
}

/** A `RECURRENCE-ID` as stored (`invites.recurrence_id`): the date or the UTC instant. */
export function recurrenceIdText(id: RecurrenceId | null): string | null {
  if (!id) return null;
  return 'date' in id ? id.date : id.instant;
}

/** The stored form back to a `RecurrenceId`; null when it is neither form. */
export function recurrenceIdFromText(value: string | null): RecurrenceId | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { date: value };
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) {
    return { instant: new Date(value).toISOString() };
  }
  return null;
}
