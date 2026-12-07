// SPDX-License-Identifier: AGPL-3.0-only

// CalDAV calendar objects ⇄ `ProviderEvent`s.
//
// One CalDAV resource holds one event: a VEVENT (the single event or the series master) and the
// overrides of its occurrences (VEVENTs with a RECURRENCE-ID), all with the same UID. Events map
// as Google's do: the master keeps its RFC 5545 recurrence lines (EXDATEs included) and is
// expanded locally; each override is an `exception` (or a `cancelled` occurrence) of it.
//
// Provider ids: the resource's name (the last path segment of its href, decoded) for the event
// itself, `<name>#<original start key>` for an occurrence (the key as `originalStartKey`: the
// UTC instant with milliseconds, or the date). The resource ETag is every member's etag.
//
// Edits work on the parsed component tree, so properties we do not model (VTIMEZONE, X-
// properties, ATTACH, other clients' alarms) survive a round trip.
import type { EventReminder, EventResponse, RsvpResponse } from '@cophrase/contracts';
import type {
  ProviderAttendee,
  ProviderEvent,
  ProviderEventInput,
  ProviderEventPatch,
  ProviderEventTime,
  ProviderPerson,
} from '@cophrase/mail-providers/calendar';
import { lex, type Component, type ContentLine } from '../ics/lexer.ts';
import { calAddress, decodeText } from '../ics/parse.ts';
import { escapeText, foldLine, quoteParam } from '../ics/reply.ts';
import {
  addDays,
  expandSeries,
  formatDate,
  instantToZoned,
  offsetAt,
  originalStartKey,
  resolveTimeZone,
  zonedToInstant,
  type LocalDateTime,
} from '../time/index.ts';

export const PRODID = '-//CoPhrase//Calendar//EN';
/** Our client id, for linking our own create's echo (as Graph's extended property does). */
export const CLIENT_ID_PROPERTY = 'X-COPHRASE-CLIENT-ID';

const RECURRENCE_NAMES = new Set(['RRULE', 'RDATE', 'EXDATE', 'EXRULE']);

export class CalendarObjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalendarObjectError';
  }
}

// --- Reading -----------------------------------------------------------------------------------

export function parseCalendarObject(ics: string): Component {
  const result = lex(ics);
  if (!result.ok) throw new CalendarObjectError(`Unreadable calendar object: ${result.reason}`);
  return result.calendar;
}

export function veventsOf(calendar: Component): Component[] {
  return calendar.components.filter((component) => component.name === 'VEVENT');
}

function prop(component: Component, name: string): ContentLine | undefined {
  return component.properties.find((line) => line.name === name);
}

function props(component: Component, name: string): ContentLine[] {
  return component.properties.filter((line) => line.name === name);
}

function param(line: ContentLine, name: string): string | undefined {
  return line.params.get(name)?.[0];
}

function text(component: Component, name: string): string | null {
  const line = prop(component, name);
  if (!line) return null;
  const value = decodeText(line.value).trim();
  return value.length > 0 ? value : null;
}

const DATE = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

function localOf(match: RegExpExecArray): LocalDateTime {
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4] ?? 0),
    minute: Number(match[5] ?? 0),
    second: Number(match[6] ?? 0),
  };
}

/** A DATE or DATE-TIME property as a provider time. */
export function timeOf(line: ContentLine): ProviderEventTime {
  const value = line.value.trim();
  const date = DATE.exec(value);
  if (date && (param(line, 'VALUE') ?? 'DATE').toUpperCase() === 'DATE') {
    return { date: `${date[1]}-${date[2]}-${date[3]}` };
  }
  const time = DATE_TIME.exec(value);
  if (!time) throw new CalendarObjectError(`Unreadable time ${value}`);
  const local = localOf(time);
  if (time[7] === 'Z') {
    return { instant: zonedToInstant(local, 'UTC').toISOString(), zone: 'UTC' };
  }
  const tzid = param(line, 'TZID') ?? null;
  // A zone we cannot place (a custom VTIMEZONE name) reads as UTC; floating times too.
  const zone = resolveTimeZone(tzid);
  return { instant: zonedToInstant(local, zone ?? 'UTC').toISOString(), zone: tzid };
}

function plusDuration(start: ProviderEventTime, duration: string): ProviderEventTime {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    duration.trim(),
  );
  if (!match) throw new CalendarObjectError('Unreadable DURATION');
  const sign = match[1] === '-' ? -1 : 1;
  const days = Number(match[2] ?? 0) * 7 + Number(match[3] ?? 0);
  const ms =
    ((Number(match[4] ?? 0) * 60 + Number(match[5] ?? 0)) * 60 + Number(match[6] ?? 0)) * 1000;
  if ('date' in start) return { date: addDays(start.date, sign * days) };
  return {
    instant: new Date(Date.parse(start.instant) + sign * (days * 86_400_000 + ms)).toISOString(),
    zone: start.zone,
  };
}

function endOf(vevent: Component, start: ProviderEventTime): ProviderEventTime {
  const end = prop(vevent, 'DTEND');
  if (end) return timeOf(end);
  const duration = prop(vevent, 'DURATION');
  if (duration) return plusDuration(start, duration.value);
  // RFC 5545: a date start lasts the day, a date-time start has no duration.
  return 'date' in start ? { date: addDays(start.date, 1) } : start;
}

const PARTSTAT: Record<string, EventResponse> = {
  'NEEDS-ACTION': 'needsAction',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  TENTATIVE: 'tentative',
  DELEGATED: 'declined',
};

function personOf(line: ContentLine, self: (email: string) => boolean): ProviderPerson | null {
  const email = calAddress(line.value);
  if (!email) return null;
  const name = param(line, 'CN')?.trim() || null;
  return { email, name, self: self(email) };
}

/** Minutes before the start of a relative, negative (or zero) TRIGGER. */
function triggerMinutes(alarm: Component): number | null {
  const trigger = prop(alarm, 'TRIGGER');
  if (!trigger || (param(trigger, 'VALUE') ?? '').toUpperCase() === 'DATE-TIME') return null;
  if ((param(trigger, 'RELATED') ?? 'START').toUpperCase() !== 'START') return null;
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    trigger.value.trim(),
  );
  if (!match) return null;
  const minutes =
    (Number(match[2] ?? 0) * 7 + Number(match[3] ?? 0)) * 1440 +
    Number(match[4] ?? 0) * 60 +
    Number(match[5] ?? 0) +
    Math.floor(Number(match[6] ?? 0) / 60);
  if (match[1] !== '-' && minutes !== 0) return null;
  return minutes <= 4 * 7 * 1440 ? minutes : null;
}

function remindersOf(vevent: Component): EventReminder[] {
  const out: EventReminder[] = [];
  for (const alarm of vevent.components) {
    if (alarm.name !== 'VALARM') continue;
    const action = prop(alarm, 'ACTION')?.value.trim().toUpperCase();
    if (action !== 'DISPLAY' && action !== 'AUDIO' && action !== 'EMAIL') continue;
    // Apple's "acknowledged" alarms and its default location alarms stay out of the list.
    if (prop(alarm, 'X-APPLE-DEFAULT-ALARM')?.value.trim().toUpperCase() === 'TRUE') continue;
    const minutes = triggerMinutes(alarm);
    if (minutes === null) continue;
    out.push({ method: action === 'EMAIL' ? 'email' : 'popup', minutes });
    if (out.length === 5) break;
  }
  return out;
}

function visibilityOf(vevent: Component): ProviderEvent['visibility'] {
  const value = prop(vevent, 'CLASS')?.value.trim().toUpperCase();
  if (value === 'PUBLIC') return 'public';
  if (value === 'PRIVATE') return 'private';
  if (value === 'CONFIDENTIAL') return 'confidential';
  return 'default';
}

function stamp(line: ContentLine | undefined): string | null {
  if (!line) return null;
  const time = DATE_TIME.exec(line.value.trim());
  return time?.[7] === 'Z' ? zonedToInstant(localOf(time), 'UTC').toISOString() : null;
}

export interface ReadContext {
  /** The resource name (provider id of the event itself). */
  name: string;
  etag: string | null;
  /** Whether an address is the account's own. */
  self: (email: string) => boolean;
}

export function memberId(name: string, originalStart: ProviderEventTime): string {
  return `${name}#${originalStartKey(eventTimeLike(originalStart))}`;
}

/** Splits a provider id into the resource name and an occurrence key. */
export function splitProviderId(providerId: string): { name: string; key: string | null } {
  const hash = providerId.lastIndexOf('#');
  return hash === -1
    ? { name: providerId, key: null }
    : { name: providerId.slice(0, hash), key: providerId.slice(hash + 1) };
}

function eventTimeLike(time: ProviderEventTime) {
  return 'date' in time ? { date: time.date } : { instant: time.instant };
}

export function keyOf(time: ProviderEventTime): string {
  return originalStartKey(eventTimeLike(time));
}

function isMaster(vevent: Component): boolean {
  return vevent.properties.some((line) => line.name === 'RRULE' || line.name === 'RDATE');
}

/** The master (or single event) of a resource and its overrides. */
export function partsOf(calendar: Component): { master: Component | null; overrides: Component[] } {
  const vevents = veventsOf(calendar);
  return {
    master: vevents.find((vevent) => !prop(vevent, 'RECURRENCE-ID')) ?? null,
    overrides: vevents.filter((vevent) => prop(vevent, 'RECURRENCE-ID')),
  };
}

export function recurrenceLines(vevent: Component): string[] {
  return vevent.properties.filter((line) => RECURRENCE_NAMES.has(line.name)).map(contentLine);
}

/** One VEVENT as a provider event. */
export function eventOf(
  vevent: Component,
  context: ReadContext,
  series: { masterName: string } | null,
): ProviderEvent {
  const startLine = prop(vevent, 'DTSTART');
  if (!startLine) throw new CalendarObjectError('VEVENT without DTSTART');
  const start = timeOf(startLine);
  const end = endOf(vevent, start);
  const recurrenceId = prop(vevent, 'RECURRENCE-ID');
  const originalStart = recurrenceId ? timeOf(recurrenceId) : null;
  const status = prop(vevent, 'STATUS')?.value.trim().toUpperCase();
  const organizerLine = prop(vevent, 'ORGANIZER');
  const organizer = organizerLine ? personOf(organizerLine, context.self) : null;
  const attendees: ProviderAttendee[] = [];
  for (const line of props(vevent, 'ATTENDEE')) {
    const person = personOf(line, context.self);
    if (!person) continue;
    const cutype = param(line, 'CUTYPE')?.toUpperCase();
    attendees.push({
      ...person,
      response: PARTSTAT[param(line, 'PARTSTAT')?.toUpperCase() ?? 'NEEDS-ACTION'] ?? 'needsAction',
      optional: param(line, 'ROLE')?.toUpperCase() === 'OPT-PARTICIPANT',
      organizer: organizer !== null && organizer.email === person.email,
      resource: cutype === 'RESOURCE' || cutype === 'ROOM',
      comment: null,
    });
  }
  const selfAttendee = attendees.find((attendee) => attendee.self);
  const master = !recurrenceId && isMaster(vevent);
  const description = text(vevent, 'DESCRIPTION');
  const kind: ProviderEvent['kind'] = master
    ? 'master'
    : recurrenceId && series
      ? status === 'CANCELLED'
        ? 'cancelled'
        : 'exception'
      : 'single';
  return {
    providerId: recurrenceId ? memberId(context.name, originalStart!) : context.name,
    kind,
    eventType: 'default',
    icalUid: text(vevent, 'UID'),
    status:
      status === 'CANCELLED' ? 'cancelled' : status === 'TENTATIVE' ? 'tentative' : 'confirmed',
    summary: text(vevent, 'SUMMARY') ?? '',
    location: text(vevent, 'LOCATION'),
    description: description ? { content: description, type: 'text' } : null,
    start,
    end,
    recurrence: master ? { kind: 'rfc5545', lines: recurrenceLines(vevent) } : null,
    seriesProviderId: recurrenceId && series ? series.masterName : null,
    originalStart: recurrenceId && series ? originalStart : null,
    organizer,
    attendees,
    selfResponse: selfAttendee?.response ?? null,
    conference: null,
    reminders: { useDefault: false, overrides: remindersOf(vevent) },
    visibility: visibilityOf(vevent),
    transparency:
      prop(vevent, 'TRANSP')?.value.trim().toUpperCase() === 'TRANSPARENT'
        ? 'transparent'
        : 'opaque',
    guestsCanModify: false,
    providerDraft: false,
    etag: context.etag,
    updatedAt: stamp(prop(vevent, 'LAST-MODIFIED')) ?? stamp(prop(vevent, 'DTSTAMP')),
    clientId: text(vevent, CLIENT_ID_PROPERTY),
    transactionId: null,
  };
}

/** Every event of a resource: the master or single event first, then its overrides. */
export function eventsOf(calendar: Component, context: ReadContext): ProviderEvent[] {
  const { master, overrides } = partsOf(calendar);
  const out: ProviderEvent[] = [];
  const series = master && isMaster(master) ? { masterName: context.name } : null;
  if (master) out.push(eventOf(master, context, null));
  for (const override of overrides) out.push(eventOf(override, context, series));
  return out;
}

/** The series' occurrence start keys in a range (overrides not applied), or null if unexpandable. */
export function occurrencesOf(
  master: ProviderEvent,
  from: Date,
  to: Date,
): Array<{ key: string; start: ProviderEventTime; end: ProviderEventTime }> | null {
  if (master.recurrence?.kind !== 'rfc5545') return null;
  const zone = 'date' in master.start ? null : (resolveTimeZone(master.start.zone) ?? 'UTC');
  const result = expandSeries(
    {
      start:
        'date' in master.start
          ? { date: master.start.date }
          : { instant: master.start.instant, timeZone: zone },
      end:
        'date' in master.end
          ? { date: master.end.date }
          : { instant: master.end.instant, timeZone: zone },
      recurrence: master.recurrence.lines,
    },
    { from, to },
  );
  if (!result.ok) return null;
  return result.occurrences.map((occurrence) =>
    occurrence.kind === 'timed'
      ? {
          key: occurrence.key,
          start: {
            instant: occurrence.start.toISOString(),
            zone: 'date' in master.start ? null : master.start.zone,
          },
          end: {
            instant: occurrence.end.toISOString(),
            zone: 'date' in master.end ? null : master.end.zone,
          },
        }
      : { key: occurrence.key, start: { date: occurrence.start }, end: { date: occurrence.end } },
  );
}

// --- Writing -----------------------------------------------------------------------------------

function paramText(values: string[]): string {
  return values
    .map((value) => (/[";:,]/.test(value) || value.length === 0 ? quoteParam(value) : value))
    .join(',');
}

export function contentLine(line: ContentLine): string {
  let out = line.name;
  for (const [key, values] of line.params) out += `;${key}=${paramText(values)}`;
  return `${out}:${line.value}`;
}

export function serializeComponent(component: Component): string {
  const lines: string[] = [`BEGIN:${component.name}`];
  for (const line of component.properties) lines.push(foldLine(contentLine(line)));
  for (const nested of component.components) lines.push(serializeComponent(nested));
  lines.push(`END:${component.name}`);
  return lines.join('\r\n');
}

export function serializeCalendar(calendar: Component): string {
  return `${serializeComponent(calendar)}\r\n`;
}

function line(name: string, value: string, params: Record<string, string> = {}): ContentLine {
  return { name, params: new Map(Object.entries(params).map(([k, v]) => [k, [v]])), value };
}

function compactUtc(instant: string | Date): string {
  return new Date(instant)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

function compactLocal(local: LocalDateTime): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(local.year, 4)}${pad(local.month)}${pad(local.day)}T${pad(local.hour)}${pad(local.minute)}${pad(local.second)}`;
}

/** A DATE or DATE-TIME property for a provider time; zones are IANA names. */
export function timeLine(name: string, time: ProviderEventTime): ContentLine {
  if ('date' in time) return line(name, time.date.replace(/-/g, ''), { VALUE: 'DATE' });
  const zone = resolveTimeZone(time.zone);
  if (!zone || zone === 'UTC' || zone === 'Etc/UTC') return line(name, compactUtc(time.instant));
  return line(name, compactLocal(instantToZoned(new Date(time.instant), zone)), { TZID: zone });
}

/** A RECURRENCE-ID or EXDATE in the same form (date, zone) as the series' DTSTART. */
function likeStart(name: string, master: Component, key: string): ContentLine {
  const start = prop(master, 'DTSTART');
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) return line(name, key.replace(/-/g, ''), { VALUE: 'DATE' });
  const tzid = start ? param(start, 'TZID') : undefined;
  const zone = resolveTimeZone(tzid);
  if (tzid && zone && start && !start.value.trim().endsWith('Z')) {
    return line(name, compactLocal(instantToZoned(new Date(key), zone)), { TZID: tzid });
  }
  return line(name, compactUtc(key));
}

// VTIMEZONE: built from the runtime's zone data for the years around the event, as RFC 5545
// asks a TZID to have one. Rules are written per year (DTSTART of each observance), so no
// assumption about how a zone's transitions recur is needed.
function offsetText(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  const minutes = Math.round(Math.abs(ms) / 60_000);
  return `${sign}${String(Math.floor(minutes / 60)).padStart(2, '0')}${String(minutes % 60).padStart(2, '0')}`;
}

function transitions(
  zone: string,
  year: number,
): Array<{ at: number; before: number; after: number }> {
  const out: Array<{ at: number; before: number; after: number }> = [];
  const startMs = Date.UTC(year, 0, 1);
  const endMs = Date.UTC(year + 1, 0, 1);
  const step = 86_400_000;
  let previous = offsetAt(startMs, zone);
  for (let t = startMs + step; t <= endMs; t += step) {
    const current = offsetAt(t, zone);
    if (current === previous) continue;
    let low = t - step;
    let high = t;
    while (high - low > 60_000) {
      const mid = Math.floor((low + high) / 2);
      if (offsetAt(mid, zone) === previous) low = mid;
      else high = mid;
    }
    out.push({ at: high, before: previous, after: current });
    previous = current;
  }
  return out;
}

export function vtimezone(zone: string, years: readonly number[]): Component {
  const observances: Component[] = [];
  for (const year of [...new Set(years)].sort()) {
    for (const change of transitions(zone, year)) {
      const local = instantToZoned(new Date(change.at), zone);
      // The observance's DTSTART is the local time before the change.
      const before = new Date(
        Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) -
          change.after +
          change.before,
      );
      const wall = {
        year: before.getUTCFullYear(),
        month: before.getUTCMonth() + 1,
        day: before.getUTCDate(),
        hour: before.getUTCHours(),
        minute: before.getUTCMinutes(),
        second: before.getUTCSeconds(),
      };
      observances.push({
        name: change.after > change.before ? 'DAYLIGHT' : 'STANDARD',
        properties: [
          line('DTSTART', compactLocal(wall)),
          line('TZOFFSETFROM', offsetText(change.before)),
          line('TZOFFSETTO', offsetText(change.after)),
        ],
        components: [],
      });
    }
  }
  if (observances.length === 0) {
    const offset = offsetAt(Date.UTC(years[0] ?? 2000, 0, 1), zone);
    observances.push({
      name: 'STANDARD',
      properties: [
        line('DTSTART', '19700101T000000'),
        line('TZOFFSETFROM', offsetText(offset)),
        line('TZOFFSETTO', offsetText(offset)),
      ],
      components: [],
    });
  }
  return { name: 'VTIMEZONE', properties: [line('TZID', zone)], components: observances };
}

/** Adds the VTIMEZONEs the calendar's TZIDs need (those it does not carry yet). */
function ensureTimezones(calendar: Component): void {
  const have = new Set(
    calendar.components
      .filter((c) => c.name === 'VTIMEZONE')
      .map((c) => prop(c, 'TZID')?.value.trim())
      .filter((tzid): tzid is string => !!tzid),
  );
  const need = new Map<string, number[]>();
  for (const vevent of veventsOf(calendar)) {
    for (const entry of vevent.properties) {
      const tzid = param(entry, 'TZID');
      if (!tzid || have.has(tzid) || !resolveTimeZone(tzid)) continue;
      const year = Number(entry.value.slice(0, 4));
      const years = need.get(tzid) ?? [];
      if (Number.isFinite(year)) years.push(year - 1, year, year + 1, year + 2);
      need.set(tzid, years);
    }
  }
  const zones = [...need].map(([tzid, years]) => vtimezone(resolveTimeZone(tzid)!, years));
  calendar.components.unshift(...zones);
}

function setProp(component: Component, entry: ContentLine | null, name = entry?.name): void {
  if (!name) return;
  const index = component.properties.findIndex((existing) => existing.name === name);
  const rest = component.properties.filter((existing) => existing.name !== name);
  if (!entry) {
    component.properties = rest;
    return;
  }
  rest.splice(index === -1 ? rest.length : index, 0, entry);
  component.properties = rest;
}

function textProp(component: Component, name: string, value: string | null | undefined): void {
  setProp(component, value ? line(name, escapeText(value)) : null, name);
}

function attendeeLine(
  attendee: { email: string; name?: string | null; optional?: boolean },
  partstat: string,
  extra: Record<string, string> = {},
): ContentLine {
  return line(`ATTENDEE`, `mailto:${attendee.email}`, {
    ...(attendee.name ? { CN: attendee.name } : {}),
    ROLE: attendee.optional ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT',
    PARTSTAT: partstat,
    ...extra,
  });
}

/**
 * CalDAV has no calendar default alerts (Apple keeps them per device), so an event made in
 * CoPhrase that uses its calendar's defaults gets these, written as VALARMs: the server then
 * holds them, every device alerts, and a sync reads them back (a CalDAV event's own alarms are
 * all it has, so none written would mean no reminder at all).
 */
export const CALDAV_DEFAULT_REMINDERS: readonly EventReminder[] = [
  { method: 'popup', minutes: 10 },
];

function alarms(reminders: readonly EventReminder[]): Component[] {
  return reminders.map((reminder) => ({
    name: 'VALARM',
    properties: [
      line('ACTION', reminder.method === 'email' ? 'EMAIL' : 'DISPLAY'),
      line('TRIGGER', `-PT${reminder.minutes}M`),
      line('DESCRIPTION', 'Reminder'),
    ],
    components: [],
  }));
}

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export interface WriteContext {
  /** The organizer address of events we create with attendees. */
  address: string;
  now: () => Date;
}

/** Applies the given fields to a VEVENT (only those present in `patch`). */
export function applyPatch(
  vevent: Component,
  patch: ProviderEventPatch,
  context: WriteContext,
): void {
  if (patch.summary !== undefined) textProp(vevent, 'SUMMARY', patch.summary);
  if (patch.location !== undefined) textProp(vevent, 'LOCATION', patch.location);
  if (patch.description !== undefined) textProp(vevent, 'DESCRIPTION', patch.description);
  let rescheduled = false;
  if (patch.start !== undefined) {
    setProp(vevent, timeLine('DTSTART', patch.start));
    rescheduled = true;
  }
  if (patch.end !== undefined) {
    setProp(vevent, null, 'DURATION');
    setProp(vevent, timeLine('DTEND', patch.end));
    rescheduled = true;
  }
  if (patch.recurrence !== undefined) {
    vevent.properties = vevent.properties.filter((entry) => !RECURRENCE_NAMES.has(entry.name));
    for (const text of patch.recurrence?.lines ?? []) {
      const parsed = lex(`BEGIN:VCALENDAR\r\n${text}\r\nEND:VCALENDAR\r\n`);
      const entry = parsed.ok ? parsed.calendar.properties[0] : undefined;
      if (!entry || !RECURRENCE_NAMES.has(entry.name)) {
        throw new CalendarObjectError('Unreadable recurrence line');
      }
      vevent.properties.push(entry);
    }
    rescheduled = true;
  }
  if (patch.attendees !== undefined) {
    const before = new Map(
      props(vevent, 'ATTENDEE').map((entry) => [calAddress(entry.value) ?? entry.value, entry]),
    );
    vevent.properties = vevent.properties.filter((entry) => entry.name !== 'ATTENDEE');
    for (const attendee of patch.attendees) {
      const kept = before.get(attendee.email.toLowerCase());
      vevent.properties.push(
        kept
          ? {
              ...kept,
              params: new Map([
                ...kept.params,
                ['ROLE', [attendee.optional ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT']],
              ]),
            }
          : attendeeLine(attendee, 'NEEDS-ACTION', { RSVP: 'TRUE' }),
      );
    }
    if (patch.attendees.length > 0 && !prop(vevent, 'ORGANIZER')) {
      setProp(vevent, line('ORGANIZER', `mailto:${context.address}`));
    }
    if (patch.attendees.length === 0) setProp(vevent, null, 'ORGANIZER');
  }
  if (patch.reminders !== undefined) {
    vevent.components = [
      ...vevent.components.filter((c) => c.name !== 'VALARM'),
      ...alarms(patch.reminders.useDefault ? CALDAV_DEFAULT_REMINDERS : patch.reminders.overrides),
    ];
  }
  if (patch.visibility !== undefined) {
    setProp(
      vevent,
      patch.visibility === 'default' ? null : line('CLASS', patch.visibility.toUpperCase()),
      'CLASS',
    );
  }
  if (patch.transparency !== undefined) {
    setProp(
      vevent,
      line('TRANSP', patch.transparency === 'transparent' ? 'TRANSPARENT' : 'OPAQUE'),
    );
  }
  touch(vevent, context, rescheduled);
}

function touch(vevent: Component, context: WriteContext, bumpSequence: boolean): void {
  const now = compactUtc(context.now());
  setProp(vevent, line('DTSTAMP', now));
  setProp(vevent, line('LAST-MODIFIED', now));
  if (bumpSequence) {
    const sequence = Number(prop(vevent, 'SEQUENCE')?.value ?? '0');
    setProp(vevent, line('SEQUENCE', String(Number.isFinite(sequence) ? sequence + 1 : 1)));
  }
}

/** A new calendar object for a create. */
export function newCalendarObject(
  uid: string,
  input: ProviderEventInput,
  clientId: string,
  context: WriteContext,
): Component {
  const now = compactUtc(context.now());
  const vevent: Component = {
    name: 'VEVENT',
    properties: [
      line('UID', uid),
      line('DTSTAMP', now),
      line('CREATED', now),
      line(CLIENT_ID_PROPERTY, escapeText(clientId)),
      line('SEQUENCE', '0'),
    ],
    components: [],
  };
  applyPatch(
    vevent,
    { reminders: input.reminders ?? { useDefault: true, overrides: [] }, ...input },
    { ...context },
  );
  // A create is SEQUENCE 0.
  setProp(vevent, line('SEQUENCE', '0'));
  const calendar: Component = {
    name: 'VCALENDAR',
    properties: [line('VERSION', '2.0'), line('PRODID', PRODID), line('CALSCALE', 'GREGORIAN')],
    components: [vevent],
  };
  ensureTimezones(calendar);
  return calendar;
}

export function finish(calendar: Component): string {
  ensureTimezones(calendar);
  return serializeCalendar(calendar);
}

const MASTER_ONLY = new Set([
  ...RECURRENCE_NAMES,
  'DTSTART',
  'DTEND',
  'DURATION',
  'RECURRENCE-ID',
  'DTSTAMP',
  'LAST-MODIFIED',
  'CREATED',
]);

/**
 * The override VEVENT of an occurrence, created from the master when there is none yet. Its
 * times are the occurrence's.
 */
export function overrideFor(
  calendar: Component,
  key: string,
  occurrence: { start: ProviderEventTime; end: ProviderEventTime },
  context: WriteContext,
): Component {
  const { master, overrides } = partsOf(calendar);
  const existing = overrides.find(
    (vevent) => keyOf(timeOf(prop(vevent, 'RECURRENCE-ID')!)) === key,
  );
  if (existing) return existing;
  if (!master) throw new CalendarObjectError('No series master');
  const vevent: Component = {
    name: 'VEVENT',
    properties: [
      ...master.properties.filter((entry) => !MASTER_ONLY.has(entry.name)),
      likeStart('RECURRENCE-ID', master, key),
      timeLine('DTSTART', occurrence.start),
      timeLine('DTEND', occurrence.end),
    ],
    components: master.components.map((c) => structuredClone(c)),
  };
  touch(vevent, context, false);
  calendar.components.push(vevent);
  return vevent;
}

/** Removes one occurrence: an EXDATE on the master, its override (if any) dropped. */
export function excludeOccurrence(
  calendar: Component,
  key: string,
  context: WriteContext,
): boolean {
  const { master, overrides } = partsOf(calendar);
  if (!master) return false;
  calendar.components = calendar.components.filter(
    (component) =>
      !overrides.includes(component) || keyOf(timeOf(prop(component, 'RECURRENCE-ID')!)) !== key,
  );
  master.properties.push(likeStart('EXDATE', master, key));
  touch(master, context, true);
  return true;
}

/**
 * Keeps only the overrides whose occurrence the series still has (a recurrence change, such as
 * the truncation of a split, drops the later ones).
 */
export function dropStrayOverrides(calendar: Component, master: ProviderEvent): void {
  const { overrides } = partsOf(calendar);
  if (overrides.length === 0) return;
  const keys = overrides.map((vevent) => timeOf(prop(vevent, 'RECURRENCE-ID')!));
  const at = (time: ProviderEventTime) =>
    'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
  const from = new Date(Math.min(...keys.map(at)) - 2 * 86_400_000);
  const to = new Date(Math.max(...keys.map(at)) + 2 * 86_400_000);
  const live = new Set((occurrencesOf(master, from, to) ?? []).map((o) => o.key));
  calendar.components = calendar.components.filter(
    (component) =>
      !overrides.includes(component) || live.has(keyOf(timeOf(prop(component, 'RECURRENCE-ID')!))),
  );
}

const RSVP_PARTSTAT: Record<RsvpResponse, string> = {
  accepted: 'ACCEPTED',
  tentative: 'TENTATIVE',
  declined: 'DECLINED',
};

/** Sets the account's own PARTSTAT in the given VEVENTs. False when it is not invited. */
export function setOwnResponse(
  vevents: Component[],
  self: (email: string) => boolean,
  response: RsvpResponse,
  context: WriteContext,
): boolean {
  let found = false;
  for (const vevent of vevents) {
    for (const entry of vevent.properties) {
      if (entry.name !== 'ATTENDEE') continue;
      const email = calAddress(entry.value);
      if (!email || !self(email)) continue;
      const params = new Map(entry.params);
      params.set('PARTSTAT', [RSVP_PARTSTAT[response]]);
      params.delete('RSVP');
      entry.params = params;
      found = true;
    }
    touch(vevent, context, false);
  }
  return found;
}

export { sameAddress, formatDate };
