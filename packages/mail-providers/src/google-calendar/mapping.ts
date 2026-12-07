// SPDX-License-Identifier: AGPL-3.0-only

// Google Calendar JSON ↔ the normalized calendar shapes, the client-chosen event id, and the
// per-`eventType` write rules.
import type {
  CalendarAccessRole,
  CalendarEventKind,
  CalendarEventType,
  ConferenceProvider,
  EventReminder,
  EventResponse,
} from '@cophrase/contracts';
import type {
  ProviderAttendee,
  ProviderCalendar,
  ProviderEvent,
  ProviderEventInput,
  ProviderEventPatch,
  ProviderEventTime,
  ProviderPerson,
} from '../calendar/adapter.ts';
import type {
  GoogleAttendee,
  GoogleCalendarListEntry,
  GoogleEvent,
  GoogleEventTime,
  GooglePerson,
  GoogleReminder,
} from './types.ts';

/** The private extended property every create carries: the `cev_` id, for `findByClientId`. */
export const CLIENT_ID_PROPERTY = 'cophraseEventId';

const EVENT_TYPES: ReadonlySet<string> = new Set<CalendarEventType>([
  'default',
  'focusTime',
  'outOfOffice',
  'workingLocation',
  'birthday',
  'fromGmail',
]);
const ACCESS_ROLES: ReadonlySet<string> = new Set<CalendarAccessRole>([
  'owner',
  'writer',
  'reader',
  'freeBusyReader',
]);
const RESPONSES: ReadonlySet<string> = new Set<EventResponse>([
  'needsAction',
  'accepted',
  'tentative',
  'declined',
]);

// ---- Client-chosen event ids ---------------------------------------------------------------

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
const BASE32HEX = '0123456789abcdefghijklmnopqrstuv';

/**
 * The Google event id we choose for a create: the 16 bytes of the `cev_` TypeID's UUID in
 * lowercase base32hex without padding (26 characters, inside Google's `[a-v0-9]{5,1024}`). Null
 * when `clientId` is not a TypeID.
 */
export function googleEventIdForClientId(clientId: string): string | null {
  const suffix = /^cev_([0-9a-hjkmnp-tv-z]{26})$/.exec(clientId)?.[1];
  if (!suffix) return null;
  let value = 0n;
  for (const char of suffix) value = value * 32n + BigInt(CROCKFORD.indexOf(char));
  if (value >> 128n !== 0n) return null;
  // 128 bits as 26 base32hex digits: shift left by 2 so the last digit is zero-padded.
  let bits = value << 2n;
  let out = '';
  for (let i = 0; i < 26; i += 1) {
    out = BASE32HEX[Number(bits & 31n)]! + out;
    bits >>= 5n;
  }
  return out;
}

/** Google's rule for client-chosen ids. */
export function isValidGoogleEventId(id: string): boolean {
  return /^[a-v0-9]{5,1024}$/.test(id);
}

// ---- Google → normalized -------------------------------------------------------------------

function toTime(time: GoogleEventTime | undefined): ProviderEventTime | null {
  if (!time) return null;
  if (time.date) return { date: time.date };
  if (time.dateTime) {
    const ms = Date.parse(time.dateTime);
    if (Number.isNaN(ms)) return null;
    return { instant: new Date(ms).toISOString(), zone: time.timeZone ?? null };
  }
  return null;
}

function toPerson(person: GooglePerson | undefined): ProviderPerson | null {
  if (!person?.email) return null;
  return { email: person.email, name: person.displayName ?? null, self: person.self === true };
}

function toResponse(value: string | undefined): EventResponse {
  return value && RESPONSES.has(value) ? (value as EventResponse) : 'needsAction';
}

function toAttendee(attendee: GoogleAttendee): ProviderAttendee | null {
  if (!attendee.email) return null;
  return {
    email: attendee.email,
    name: attendee.displayName ?? null,
    self: attendee.self === true,
    response: toResponse(attendee.responseStatus),
    optional: attendee.optional === true,
    organizer: attendee.organizer === true,
    resource: attendee.resource === true,
    comment: attendee.comment ?? null,
  };
}

function toReminder(reminder: GoogleReminder): EventReminder | null {
  if (reminder.method !== 'popup' && reminder.method !== 'email') return null;
  if (!Number.isInteger(reminder.minutes) || reminder.minutes < 0) return null;
  return { method: reminder.method, minutes: reminder.minutes };
}

export function toReminders(reminders: GoogleReminder[] | undefined): EventReminder[] {
  return (reminders ?? []).map(toReminder).filter((r): r is EventReminder => r !== null);
}

function toConference(data: GoogleEvent['conferenceData']): ProviderEvent['conference'] {
  if (!data) return null;
  // A failed creation leaves no conference (the event stays without a link).
  if (data.createRequest?.status?.statusCode === 'failure' && !data.entryPoints?.length) {
    return null;
  }
  const type =
    data.conferenceSolution?.key?.type ?? data.createRequest?.conferenceSolutionKey?.type;
  const video = data.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri;
  return {
    provider: type === 'hangoutsMeet' ? 'meet' : 'other',
    joinUrl: video && /^https:\/\//i.test(video) ? video : null,
    pending: data.createRequest?.status?.statusCode === 'pending',
  };
}

function looksLikeHtml(text: string): boolean {
  return /<\/?[a-z][a-z0-9]*(\s[^>]*)?\/?>/i.test(text);
}

export interface MapContext {
  /** From an expanded listing (`singleEvents=true`, `events.instances`): instances are occurrences. */
  expanded?: boolean;
}

export function eventKind(event: GoogleEvent, context: MapContext = {}): CalendarEventKind {
  if (event.recurringEventId) {
    if (event.status === 'cancelled') return 'cancelled';
    return context.expanded ? 'occurrence' : 'exception';
  }
  return event.recurrence?.length ? 'master' : 'single';
}

/** A cancelled event that is not an occurrence: gone at the provider. */
export function isDeleted(event: GoogleEvent): boolean {
  return event.status === 'cancelled' && !event.recurringEventId;
}

export function toProviderEvent(event: GoogleEvent, context: MapContext = {}): ProviderEvent {
  const originalStart = toTime(event.originalStartTime);
  // A cancelled occurrence may carry only its original start.
  const start = toTime(event.start) ?? originalStart ?? { date: '1970-01-01' };
  const end = toTime(event.end) ?? start;
  const attendees = (event.attendees ?? [])
    .map(toAttendee)
    .filter((a): a is ProviderAttendee => a !== null);
  const status =
    event.status === 'tentative' || event.status === 'cancelled' ? event.status : 'confirmed';
  const visibility = event.visibility;
  return {
    providerId: event.id,
    kind: eventKind(event, context),
    eventType:
      event.eventType && EVENT_TYPES.has(event.eventType)
        ? (event.eventType as CalendarEventType)
        : 'default',
    icalUid: event.iCalUID ?? null,
    status,
    summary: event.summary ?? '',
    location: event.location || null,
    description: event.description
      ? { content: event.description, type: looksLikeHtml(event.description) ? 'html' : 'text' }
      : null,
    start,
    end,
    recurrence: event.recurrence?.length ? { kind: 'rfc5545', lines: [...event.recurrence] } : null,
    seriesProviderId: event.recurringEventId ?? null,
    originalStart,
    organizer: toPerson(event.organizer),
    attendees,
    selfResponse: attendees.find((a) => a.self)?.response ?? null,
    conference: toConference(event.conferenceData),
    reminders: {
      useDefault: event.reminders?.useDefault ?? true,
      overrides: toReminders(event.reminders?.overrides),
    },
    visibility:
      visibility === 'public' || visibility === 'private' || visibility === 'confidential'
        ? visibility
        : 'default',
    transparency: event.transparency === 'transparent' ? 'transparent' : 'opaque',
    guestsCanModify: event.guestsCanModify === true,
    providerDraft: false,
    etag: event.etag ?? null,
    updatedAt: event.updated ?? null,
    clientId: event.extendedProperties?.private?.[CLIENT_ID_PROPERTY] ?? null,
    transactionId: null,
  };
}

export function toProviderCalendar(entry: GoogleCalendarListEntry): ProviderCalendar {
  const types = entry.conferenceProperties?.allowedConferenceSolutionTypes ?? [];
  const conferenceTypes: ConferenceProvider[] = types.includes('hangoutsMeet') ? ['meet'] : [];
  return {
    providerId: entry.id,
    name: entry.summaryOverride ?? entry.summary ?? entry.id,
    color: entry.backgroundColor ?? null,
    timeZone: entry.timeZone ?? null,
    accessRole:
      entry.accessRole && ACCESS_ROLES.has(entry.accessRole)
        ? (entry.accessRole as CalendarAccessRole)
        : 'reader',
    isPrimary: entry.primary === true,
    conferenceTypes,
    defaultReminders: toReminders(entry.defaultReminders),
  };
}

// ---- normalized → Google -------------------------------------------------------------------

/**
 * A time for a write. `forPatch` sets the other form to null, so switching between all-day and
 * timed clears the old one (PATCH merges nested objects). A recurring timed event needs a zone
 * (Google refuses a series without one): `defaultZone` fills a missing one.
 */
export function fromTime(
  time: ProviderEventTime,
  { forPatch = false, defaultZone }: { forPatch?: boolean; defaultZone?: string } = {},
): GoogleEventTime {
  if ('date' in time) {
    return forPatch ? { date: time.date, dateTime: null, timeZone: null } : { date: time.date };
  }
  const zone = time.zone ?? defaultZone ?? null;
  return {
    dateTime: time.instant,
    ...(zone ? { timeZone: zone } : forPatch ? { timeZone: null } : {}),
    ...(forPatch ? { date: null } : {}),
  };
}

/** The event body for an insert or a patch: only the fields present in `input`. */
export function fromEventFields(
  input: ProviderEventPatch,
  { forPatch = false }: { forPatch?: boolean } = {},
): Partial<GoogleEvent> {
  const body: Partial<GoogleEvent> = {};
  const recurring = (input.recurrence?.lines.length ?? 0) > 0;
  const zoneOptions = { forPatch, ...(recurring ? { defaultZone: 'UTC' } : {}) };
  if (input.summary !== undefined) body.summary = input.summary;
  if (input.location !== undefined) body.location = input.location ?? (forPatch ? '' : undefined);
  if (input.description !== undefined) {
    body.description = input.description ?? (forPatch ? '' : undefined);
  }
  if (input.start !== undefined) body.start = fromTime(input.start, zoneOptions);
  if (input.end !== undefined) body.end = fromTime(input.end, zoneOptions);
  if (input.recurrence !== undefined) body.recurrence = input.recurrence?.lines ?? [];
  if (input.attendees !== undefined) {
    body.attendees = input.attendees.map((a) => ({
      email: a.email,
      ...(a.name ? { displayName: a.name } : {}),
      ...(a.optional ? { optional: true } : {}),
    }));
  }
  if (input.reminders !== undefined) {
    body.reminders = {
      useDefault: input.reminders.useDefault,
      overrides: input.reminders.overrides.map((r) => ({ method: r.method, minutes: r.minutes })),
    };
  }
  if (input.visibility !== undefined) body.visibility = input.visibility;
  if (input.transparency !== undefined) body.transparency = input.transparency;
  for (const key of Object.keys(body) as Array<keyof GoogleEvent>) {
    if (body[key] === undefined) delete body[key];
  }
  return body;
}

export function fromEventInput(input: ProviderEventInput): Partial<GoogleEvent> {
  return fromEventFields(input);
}

/** `originalStart` for `events.instances`: an RFC 3339 instant, or the date of an all-day series. */
export function originalStartParam(time: ProviderEventTime): string {
  return 'date' in time ? time.date : time.instant;
}

// ---- eventType rules -----------------------------------------------------------------------

export type PatchField = keyof ProviderEventInput;

/**
 * Fields Google lets a client change per `eventType`, from the Calendar API's event-type guide;
 * `all` for the rest (not checked against a live account): `birthday` and `fromGmail`
 * accept only cosmetic fields, `workingLocation` takes no summary, attendees or location, and
 * `focusTime`/`outOfOffice` have no attendees or location.
 */
export const GOOGLE_PATCHABLE_FIELDS: Readonly<
  Record<CalendarEventType, 'all' | ReadonlySet<PatchField>>
> = {
  default: 'all',
  focusTime: new Set<PatchField>([
    'summary',
    'description',
    'start',
    'end',
    'recurrence',
    'reminders',
    'visibility',
    'transparency',
  ]),
  outOfOffice: new Set<PatchField>([
    'summary',
    'description',
    'start',
    'end',
    'recurrence',
    'reminders',
    'visibility',
    'transparency',
  ]),
  workingLocation: new Set<PatchField>(['start', 'end', 'recurrence', 'visibility']),
  birthday: new Set<PatchField>(['reminders']),
  fromGmail: new Set<PatchField>(['reminders', 'visibility', 'transparency']),
};

/** The fields of `patch` that Google refuses for this `eventType` (empty when it is allowed). */
export function googlePatchRefusal(
  eventType: CalendarEventType,
  patch: ProviderEventPatch,
): PatchField[] {
  const allowed = GOOGLE_PATCHABLE_FIELDS[eventType];
  if (allowed === 'all') return [];
  return (Object.keys(patch) as PatchField[]).filter(
    (field) => patch[field] !== undefined && !allowed.has(field),
  );
}

/**
 * Whether the user may edit the event here (`canEdit`): the calendar's role is `owner` or
 * `writer`, this copy's organizer is the calendar (Google's `organizer.self` is relative to the
 * calendar the copy is on) or guests may modify it, and its `eventType` is editable beyond
 * cosmetic fields. Otherwise only respond, reminders and remove.
 */
export function googleCanEdit(event: ProviderEvent, calendar: ProviderCalendar): boolean {
  if (calendar.accessRole !== 'owner' && calendar.accessRole !== 'writer') return false;
  if (event.eventType === 'birthday' || event.eventType === 'fromGmail') return false;
  return event.organizer === null || event.organizer.self || event.guestsCanModify;
}
