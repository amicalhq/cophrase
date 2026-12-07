// SPDX-License-Identifier: AGPL-3.0-only

// A minimal iCalendar reader for `events.import`, which takes an Event resource (not raw ICS).
// It reads the series' VEVENT (the first without RECURRENCE-ID) of untrusted input within fixed
// limits and keeps text fields only; nothing in it is fetched. Full iTIP parsing lives in the
// calendar module; this covers "Add to calendar" from an invitation.
import { ProviderError } from '../adapter.ts';
import type { GoogleAttendee, GoogleEvent, GoogleEventTime } from './types.ts';

export const ICS_MAX_BYTES = 256 * 1024;
export const ICS_MAX_COMPONENTS = 50;
export const ICS_MAX_ATTENDEES = 500;
const MAX_TEXT = 8192;

interface Property {
  name: string;
  params: Map<string, string>;
  value: string;
  /** The unfolded line, for recurrence lines passed through as written. */
  raw: string;
}

function refuse(why: string): never {
  throw new ProviderError('invalid_request', `Google Calendar events.import: ${why}`);
}

// The content-line grammar (RFC 5545 3.1), the same the calendar module's invitation reader
// applies, so the two never read one part differently: names of letters, digits and dashes;
// every parameter `name=value`; quoted values without quotes or control characters inside; no
// control character in the value. A line breaking any rule is skipped as a whole (a repeated
// parameter: the first wins; a repeated property: callers take the first).
const NAME = /^[A-Za-z0-9-]{1,128}$/;
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

function parseLine(line: string): Property | null {
  let i = 0;
  while (i < line.length && /[A-Za-z0-9-]/.test(line[i]!)) i += 1;
  const name = line.slice(0, i);
  if (!NAME.test(name)) return null;
  const params = new Map<string, string>();
  while (line[i] === ';') {
    i += 1;
    const start = i;
    while (i < line.length && /[A-Za-z0-9-]/.test(line[i]!)) i += 1;
    const paramName = line.slice(start, i);
    if (!NAME.test(paramName) || line[i] !== '=') return null;
    i += 1;
    const values: string[] = [];
    for (;;) {
      if (line[i] === '"') {
        const close = line.indexOf('"', i + 1);
        if (close < 0) return null;
        const quoted = line.slice(i + 1, close);
        if (CONTROL.test(quoted)) return null;
        values.push(quoted);
        i = close + 1;
      } else {
        const begin = i;
        while (i < line.length && !/[;:,"]/.test(line[i]!)) i += 1;
        const plain = line.slice(begin, i);
        if (CONTROL.test(plain)) return null;
        values.push(plain);
      }
      if (line[i] === ',') {
        i += 1;
        continue;
      }
      break;
    }
    const key = paramName.toUpperCase();
    if (!params.has(key)) params.set(key, values[0] ?? '');
  }
  if (line[i] !== ':') return null;
  const value = line.slice(i + 1);
  if (CONTROL.test(value)) return null;
  return { name: name.toUpperCase(), params, value, raw: line };
}

function text(value: string): string {
  return value
    .replace(/\\([\\;,nN])/g, (_, char: string) => (char === 'n' || char === 'N' ? '\n' : char))
    .slice(0, MAX_TEXT);
}

/**
 * A `mailto:` CAL-ADDRESS: the scheme required (`b:mailto:x` is not one), one printable-ASCII
 * address (RFC 5322 atext and dots, a dotted domain), no percent-decoding. As the calendar
 * module's reader, so both name the same organizer.
 */
function mailto(value: string): string | null {
  const trimmed = value.trim();
  if (!/^mailto:/i.test(trimmed)) return null;
  const address = trimmed.slice(7).trim();
  if (address.length > 320) return null;
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@[A-Za-z0-9.-]{1,253}$/.test(address)) return null;
  const [local = '', domain = ''] = address.split('@');
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return null;
  if (!domain.includes('.') && domain.toLowerCase() !== 'localhost') return null;
  return address;
}

/** Maps a TZID (IANA, or a Windows name through the calendar module's CLDR table) to IANA. */
export type ZoneResolver = (tzid: string) => string | null;

function isIanaZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The IANA zone for a TZID, or a refusal (Google would reject an unknown zone anyway). */
function zoneOf(tzid: string, resolve: ZoneResolver | undefined): string {
  const name = tzid.trim();
  const zone = resolve ? resolve(name) : isIanaZone(name) ? name : null;
  if (!zone) refuse('unknown time zone');
  return zone;
}

function toTime(
  property: Property | undefined,
  resolve: ZoneResolver | undefined,
): GoogleEventTime | null {
  if (!property) return null;
  const value = property.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (date || property.params.get('VALUE') === 'DATE') {
    if (!date) return null;
    return { date: `${date[1]}-${date[2]}-${date[3]}` };
  }
  const time = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!time) return null;
  const local = `${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${time[6]}`;
  if (time[7] === 'Z') return { dateTime: `${local}Z` };
  // A zoned local time: Google takes the wall-clock time with the zone name. A floating time
  // (no zone) is read as UTC.
  const tzid = property.params.get('TZID');
  return { dateTime: local, timeZone: tzid ? zoneOf(tzid, resolve) : 'UTC' };
}

const DAY_MS = 86_400_000;

/** RFC 5545 DURATION (`P1D`, `PT1H30M`, `P2W`) in milliseconds; null when malformed or negative. */
export function parseDuration(value: string): { ms: number; days: number; exactMs: number } | null {
  const match = /^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(
    value.trim(),
  );
  if (!match || value.trim() === 'P' || /T$/.test(value.trim())) return null;
  const days = Number(match[1] ?? 0) * 7 + Number(match[2] ?? 0);
  const exactMs =
    (Number(match[3] ?? 0) * 3600 + Number(match[4] ?? 0) * 60 + Number(match[5] ?? 0)) * 1000;
  return { ms: days * DAY_MS + exactMs, days, exactMs };
}

/**
 * The end from DTSTART and DURATION. Days and weeks are nominal (wall-clock days), hours and
 * smaller are added to the wall-clock time too, which can be off by the DST change on the day
 * of a transition (Google then reads the end in the event's zone).
 */
function endFromDuration(start: GoogleEventTime, duration: string): GoogleEventTime {
  const parsed = parseDuration(duration);
  if (!parsed) refuse('invalid duration');
  if (start.date) {
    if (parsed.exactMs !== 0 || parsed.days === 0) refuse('invalid duration');
    return { date: plusDays(start.date, parsed.days) };
  }
  const zoned = !start.dateTime!.endsWith('Z');
  const base = Date.parse(zoned ? `${start.dateTime}Z` : start.dateTime!);
  const end = new Date(base + parsed.ms).toISOString().replace('.000Z', 'Z');
  return zoned
    ? { dateTime: end.slice(0, 19), timeZone: start.timeZone ?? null }
    : { dateTime: end };
}

function plusDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

const PARTSTAT: Record<string, string> = {
  'NEEDS-ACTION': 'needsAction',
  ACCEPTED: 'accepted',
  TENTATIVE: 'tentative',
  DECLINED: 'declined',
};

export interface IcsReadOptions {
  /** TZID → IANA; without it only IANA names are accepted. */
  resolveZone?: ZoneResolver;
}

/**
 * The Event resource `events.import` takes for the ICS's series (or only) VEVENT. A series is
 * imported without its overrides (VEVENTs with RECURRENCE-ID), and an invite for one occurrence
 * only is refused. `STATUS:CANCELLED` is refused: import only adds.
 */
export function icsToGoogleEvent(ics: string, options: IcsReadOptions = {}): Partial<GoogleEvent> {
  if (new TextEncoder().encode(ics).byteLength > ICS_MAX_BYTES) refuse('too large');
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events: Property[][] = [];
  const stack: string[] = [];
  let components = 0;
  let current: Property[] | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const property = parseLine(line);
    if (!property) continue;
    if (property.name === 'BEGIN') {
      components += 1;
      if (components > ICS_MAX_COMPONENTS) refuse('too many components');
      const component = property.value.trim().toUpperCase();
      stack.push(component);
      if (component === 'VEVENT' && stack.length === 2) current = [];
      continue;
    }
    if (property.name === 'END') {
      const component = stack.pop();
      if (component === 'VEVENT' && current) {
        events.push(current);
        current = null;
      }
      continue;
    }
    // Properties of the VEVENT itself, not of a nested VALARM.
    if (current && stack.length === 2) current.push(property);
  }
  if (events.length === 0) refuse('no event');
  const chosen = events.find((props) => !props.some((p) => p.name === 'RECURRENCE-ID'));
  // Only overrides: an invitation to a single occurrence of a series we would import whole.
  if (!chosen) refuse('single occurrence');
  const one = (name: string) => chosen.find((p) => p.name === name);
  const { resolveZone } = options;

  const uid = one('UID')?.value.trim();
  if (!uid) refuse('no UID');
  const status = one('STATUS')?.value.trim().toUpperCase();
  if (status === 'CANCELLED') refuse('cancelled');
  const start = toTime(one('DTSTART'), resolveZone);
  if (!start) refuse('no start');
  const duration = one('DURATION')?.value;
  const end =
    toTime(one('DTEND'), resolveZone) ??
    (duration !== undefined
      ? endFromDuration(start, duration)
      : start.date
        ? { date: plusDays(start.date, 1) }
        : { ...start });

  const attendees: GoogleAttendee[] = [];
  for (const property of chosen.filter((p) => p.name === 'ATTENDEE')) {
    if (attendees.length >= ICS_MAX_ATTENDEES) refuse('too many attendees');
    const email = mailto(property.value);
    if (!email) continue;
    const cn = property.params.get('CN');
    const cutype = property.params.get('CUTYPE')?.toUpperCase();
    attendees.push({
      email,
      ...(cn ? { displayName: text(cn) } : {}),
      responseStatus:
        PARTSTAT[property.params.get('PARTSTAT')?.toUpperCase() ?? ''] ?? 'needsAction',
      ...(property.params.get('ROLE')?.toUpperCase() === 'OPT-PARTICIPANT'
        ? { optional: true }
        : {}),
      ...(cutype === 'RESOURCE' || cutype === 'ROOM' ? { resource: true } : {}),
    });
  }
  const organizerProperty = one('ORGANIZER');
  const organizerEmail = organizerProperty ? mailto(organizerProperty.value) : null;
  const organizerName = organizerProperty?.params.get('CN');
  const recurrence = chosen
    .filter((p) => p.name === 'RRULE' || p.name === 'RDATE' || p.name === 'EXDATE')
    // A TZID parameter on these lines goes through the same zone mapping as DTSTART's.
    .map((p) =>
      p.raw.replace(
        /;TZID=("[^"]*"|[^;:]*)/i,
        (_, tzid: string) => `;TZID=${zoneOf(tzid.replace(/^"|"$/g, ''), resolveZone)}`,
      ),
    );
  const transparency = one('TRANSP')?.value.trim().toUpperCase();
  const klass = one('CLASS')?.value.trim().toUpperCase();
  const sequence = Number.parseInt(one('SEQUENCE')?.value ?? '', 10);
  const summary = one('SUMMARY');
  const description = one('DESCRIPTION');
  const location = one('LOCATION');

  return {
    iCalUID: uid.slice(0, 1024),
    start,
    end,
    ...(summary ? { summary: text(summary.value) } : {}),
    ...(description ? { description: text(description.value) } : {}),
    ...(location ? { location: text(location.value) } : {}),
    ...(recurrence.length ? { recurrence } : {}),
    ...(organizerEmail
      ? {
          organizer: {
            email: organizerEmail,
            ...(organizerName ? { displayName: text(organizerName) } : {}),
          },
        }
      : {}),
    ...(attendees.length ? { attendees } : {}),
    ...(Number.isInteger(sequence) && sequence >= 0 ? { sequence } : {}),
    ...(status === 'TENTATIVE' ? { status: 'tentative' } : {}),
    ...(transparency === 'TRANSPARENT' ? { transparency: 'transparent' } : {}),
    ...(klass === 'PRIVATE' || klass === 'PUBLIC' || klass === 'CONFIDENTIAL'
      ? { visibility: klass.toLowerCase() }
      : {}),
  };
}
