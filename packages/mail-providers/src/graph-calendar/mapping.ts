// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Graph calendar JSON ↔ the normalized calendar shapes.
import type { CalendarAccessRole, CalendarEventKind, EventResponse } from '@cophrase/contracts';
import { ProviderError } from '../adapter.ts';
import type {
  ProviderAttendee,
  ProviderCalendar,
  ProviderEvent,
  ProviderEventPatch,
  ProviderEventTime,
  ProviderPerson,
} from '../calendar/adapter.ts';
import type {
  GraphAttendee,
  GraphCalendar,
  GraphDateTimeTimeZone,
  GraphEvent,
  GraphRecipient,
  GraphResponseType,
} from './types.ts';
import {
  formatWall,
  instantOfWall,
  isIanaZone,
  parseWall,
  resolveGraphZone,
  wallOf,
  type GraphZoneResolver,
} from './zones.ts';

const DAY = 86_400_000;

/** Name of the single-value extended property every create carries: the `cev_` id. */
export const CLIENT_ID_PROPERTY_NAME = 'CoPhraseEventId';
/** Its full Graph id (a string property in our own property-set GUID). */
export const CLIENT_ID_PROPERTY_ID = `String {4f1e2a6c-8b3d-4c9e-a7f2-5d0b9e1c3a68} Name ${CLIENT_ID_PROPERTY_NAME}`;
/** `$expand` that returns our extended property with an event (absent when not set). */
export const CLIENT_ID_EXPAND = `singleValueExtendedProperties($filter=id eq '${CLIENT_ID_PROPERTY_ID}')`;

const CLIENT_ID_PATTERN = /^cev_[0-9a-hjkmnp-tv-z]{26}$/;

/** A `cev_` TypeID; anything else is refused before it reaches a URL or a provider. */
export function isClientId(value: string): boolean {
  return CLIENT_ID_PATTERN.test(value);
}

/** `$filter` finding our own create by its client id (only valid `cev_` ids reach it). */
export function clientIdFilter(clientId: string): string {
  if (!isClientId(clientId)) {
    throw new ProviderError('invalid_request', 'Graph calendar: client id is not a cev_ id');
  }
  return `singleValueExtendedProperties/Any(ep: ep/id eq '${CLIENT_ID_PROPERTY_ID}' and ep/value eq '${clientId}')`;
}

export interface GraphMappingContext {
  /** The account's own address (attendee `self`). */
  selfAddress: string | null;
  /** Windows zone names → IANA (the calendar module's CLDR table). */
  resolveZone?: GraphZoneResolver;
}

// ---- Calendars -----------------------------------------------------------------------------

/**
 * Whether the account owns a calendar. Only its owner may share a calendar (`canShare`), which
 * holds on personal accounts too, where `owner.address` can differ from `/me`'s address (an
 * alias or the Microsoft account's sign-in name). Without `canShare`, the calendar is taken as
 * owned when it can be edited.
 */
export function ownsCalendar(calendar: GraphCalendar): boolean {
  if (calendar.isDefaultCalendar) return true;
  if (calendar.canShare !== undefined) return calendar.canShare;
  return calendar.canEdit !== false;
}

export function toProviderCalendar(calendar: GraphCalendar): ProviderCalendar {
  const accessRole: CalendarAccessRole = ownsCalendar(calendar)
    ? 'owner'
    : calendar.canEdit
      ? 'writer'
      : 'reader';
  return {
    providerId: calendar.id,
    name: calendar.name ?? '',
    color: calendar.hexColor ? calendar.hexColor : null,
    timeZone: null,
    accessRole,
    isPrimary: calendar.isDefaultCalendar === true,
    conferenceTypes: (calendar.allowedOnlineMeetingProviders ?? []).includes('teamsForBusiness')
      ? ['teams']
      : [],
    defaultReminders: [],
  };
}

/** A calendar another user shares with us (its events may refuse access). */
export function isSharedCalendar(calendar: GraphCalendar): boolean {
  return !ownsCalendar(calendar);
}

// ---- Times ---------------------------------------------------------------------------------

/** The instant of a Graph wall clock in its stated zone (UTC when the zone is unknown). */
function instantOf(time: GraphDateTimeTimeZone, resolve: GraphZoneResolver | undefined): number {
  const wall = parseWall(time.dateTime);
  if (wall === null) throw new ProviderError('provider', 'Graph calendar: unreadable dateTime');
  if (!time.timeZone || /^(UTC|Etc\/UTC|GMT)$/i.test(time.timeZone)) return wall;
  const zone = resolveGraphZone(time.timeZone, resolve);
  return zone ? instantOfWall(wall, zone) : wall;
}

/**
 * The local date (as UTC-read midnight) of a local midnight whose zone is unknown, from its UTC
 * instant. Zone offsets run from −12 h to +14 h, so midnight falls between 10:00Z of the day
 * before (+14) and 12:00Z of the same day (−12), an ambiguous 26 hours. A UTC time of day before
 * 11:00 is read as a zone at or behind UTC by at most 10 h (same date: the Americas, Hawaii at
 * 10:00); 11:00 and later as a zone ahead of UTC (the next date: Europe through Asia, New
 * Zealand, Tonga and Samoa at +13). Kiritimati (+14, 10:00Z) and Chatham in summer (+13:45,
 * 10:15Z) read as Hawaii, and Niue/Pago Pago (−11, 11:00Z) as +13: those need the zone resolved.
 */
function unknownZoneMidnight(instant: number): number {
  const day = Math.floor(instant / DAY) * DAY;
  return instant - day >= 11 * 3_600_000 ? day + DAY : day;
}

/**
 * A Graph time as a provider time. All-day events are dates: under the UTC preference Graph may
 * send the UTC instant of the event's local midnight instead of the date (a pending live check),
 * so a non-midnight all-day time is read back in the event's own zone, or rounded to the nearest
 * UTC midnight when that zone is unknown.
 */
export function fromGraphTime(
  time: GraphDateTimeTimeZone | undefined,
  allDay: boolean,
  originalZone: string | null | undefined,
  resolve: GraphZoneResolver | undefined,
): ProviderEventTime {
  if (!time) throw new ProviderError('provider', 'Graph calendar: event without a time');
  if (allDay) {
    const wall = parseWall(time.dateTime);
    if (wall !== null && wall % DAY === 0) {
      return { date: new Date(wall).toISOString().slice(0, 10) };
    }
    const instant = instantOf(time, resolve);
    const zone = resolveGraphZone(originalZone, resolve);
    return {
      date: new Date(zone ? wallOf(instant, zone) : unknownZoneMidnight(instant))
        .toISOString()
        .slice(0, 10),
    };
  }
  return {
    instant: new Date(instantOf(time, resolve)).toISOString(),
    zone: originalZone ?? null,
  };
}

/** A provider time as Graph's wall clock and zone (IANA names, which Graph accepts). */
export function toGraphTime(
  time: ProviderEventTime,
  allDayTimeZone = 'UTC',
): GraphDateTimeTimeZone {
  // All-day events are local midnights in the zone given (the user's, so Outlook clients show
  // them on their dates); dates themselves are never shifted.
  if ('date' in time) return { dateTime: `${time.date}T00:00:00`, timeZone: allDayTimeZone };
  const ms = Date.parse(time.instant);
  if (Number.isNaN(ms)) throw new ProviderError('invalid_request', 'Graph calendar: bad instant');
  const zone = time.zone ?? 'UTC';
  if (zone === 'UTC') return { dateTime: formatWall(ms), timeZone: 'UTC' };
  if (!isIanaZone(zone)) {
    throw new ProviderError('invalid_request', 'Graph calendar: zone is not an IANA name');
  }
  return { dateTime: formatWall(wallOf(ms, zone)), timeZone: zone };
}

/**
 * The original start of a cancelled occurrence from Graph's `OID.<masterId>.<YYYY-MM-DD>`: the
 * series' local start time on that date in the series' zone (a date for an all-day series).
 */
export function cancelledOccurrenceTime(
  value: string,
  masterStart: ProviderEventTime,
  resolve: GraphZoneResolver | undefined,
  recurrenceTimeZone?: string | null,
): ProviderEventTime | null {
  const date = /\.(\d{4}-\d{2}-\d{2})$/.exec(value)?.[1];
  if (!date || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return null;
  if ('date' in masterStart) return { date };
  // The series repeats in `range.recurrenceTimeZone` when it has one, else in its start zone.
  const zone =
    resolveGraphZone(recurrenceTimeZone, resolve) ??
    resolveGraphZone(masterStart.zone, resolve) ??
    'UTC';
  const masterWall = wallOf(Date.parse(masterStart.instant), zone);
  const timeOfDay = ((masterWall % DAY) + DAY) % DAY;
  const instant = instantOfWall(Date.parse(`${date}T00:00:00Z`) + timeOfDay, zone);
  return { instant: new Date(instant).toISOString(), zone: masterStart.zone };
}

// ---- Events --------------------------------------------------------------------------------

export function responseOf(response: GraphResponseType | undefined): EventResponse {
  switch (response) {
    case 'accepted':
    case 'organizer':
      return 'accepted';
    case 'tentativelyAccepted':
      return 'tentative';
    case 'declined':
      return 'declined';
    default:
      return 'needsAction';
  }
}

function kindOf(event: GraphEvent): CalendarEventKind {
  switch (event.type) {
    case 'seriesMaster':
      return 'master';
    case 'occurrence':
      return 'occurrence';
    case 'exception':
      return 'exception';
    default:
      return 'single';
  }
}

function person(recipient: GraphRecipient, self: string | null): ProviderPerson | null {
  const email = recipient.emailAddress?.address;
  if (!email) return null;
  return {
    email,
    name: recipient.emailAddress?.name || null,
    self: self !== null && email.toLowerCase() === self.toLowerCase(),
  };
}

function attendee(
  value: GraphAttendee,
  self: string | null,
  organizer: string | null,
): ProviderAttendee | null {
  const base = person(value, self);
  if (!base) return null;
  return {
    ...base,
    response: responseOf(value.status?.response),
    optional: value.type === 'optional',
    organizer: organizer !== null && base.email.toLowerCase() === organizer,
    resource: value.type === 'resource',
    comment: null,
  };
}

/** An offset timestamp (`…Z`, `…+00:00`, any offset) as a UTC wall clock. */
function utcWall(timestamp: string): string {
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms))
    throw new ProviderError('provider', 'Graph calendar: unreadable originalStart');
  return new Date(ms).toISOString().slice(0, 23);
}

export function toProviderEvent(event: GraphEvent, context: GraphMappingContext): ProviderEvent {
  const { selfAddress, resolveZone } = context;
  const allDay = event.isAllDay === true;
  const kind = kindOf(event);
  const organizer = event.organizer ? person(event.organizer, selfAddress) : null;
  const organizerEmail = organizer?.email.toLowerCase() ?? null;
  const attendees = (event.attendees ?? [])
    .map((a) => attendee(a, selfAddress, organizerEmail))
    .filter((a): a is ProviderAttendee => a !== null);
  const isOrganizer = event.isOrganizer ?? organizer?.self ?? false;
  const joinUrl = event.onlineMeeting?.joinUrl ?? event.onlineMeetingUrl ?? null;
  const minutes = event.reminderMinutesBeforeStart;
  const description =
    event.body?.content !== undefined && event.body.content !== ''
      ? { content: event.body.content, type: event.body.contentType === 'text' ? 'text' : 'html' }
      : null;
  return {
    providerId: event.id,
    kind,
    eventType: 'default',
    icalUid: event.iCalUId ?? null,
    status: event.isCancelled ? 'cancelled' : 'confirmed',
    summary: event.subject ?? '',
    location: event.location?.displayName || null,
    description: description as ProviderEvent['description'],
    start: fromGraphTime(event.start, allDay, event.originalStartTimeZone, resolveZone),
    end: fromGraphTime(
      event.end,
      allDay,
      event.originalEndTimeZone ?? event.originalStartTimeZone,
      resolveZone,
    ),
    recurrence:
      kind === 'master' && event.recurrence ? { kind: 'graph', pattern: event.recurrence } : null,
    seriesProviderId: event.seriesMasterId ?? null,
    originalStart: event.originalStart
      ? allDay
        ? fromGraphTime(
            { dateTime: utcWall(event.originalStart), timeZone: 'UTC' },
            true,
            event.originalStartTimeZone,
            resolveZone,
          )
        : {
            instant: new Date(Date.parse(event.originalStart)).toISOString(),
            zone: event.originalStartTimeZone ?? null,
          }
      : null,
    organizer,
    attendees,
    selfResponse: isOrganizer
      ? attendees.length > 0
        ? 'accepted'
        : null
      : responseOf(event.responseStatus?.response),
    conference: event.isOnlineMeeting
      ? {
          provider: event.onlineMeetingProvider === 'teamsForBusiness' ? 'teams' : 'other',
          joinUrl,
          pending: joinUrl === null,
        }
      : null,
    reminders: {
      useDefault: false,
      overrides: event.isReminderOn && minutes !== undefined ? [{ method: 'popup', minutes }] : [],
    },
    visibility:
      event.sensitivity === 'private' || event.sensitivity === 'personal'
        ? 'private'
        : event.sensitivity === 'confidential'
          ? 'confidential'
          : 'default',
    transparency:
      event.showAs === 'free' || event.showAs === 'workingElsewhere' ? 'transparent' : 'opaque',
    guestsCanModify: false,
    providerDraft: event.isDraft === true,
    etag: event.changeKey ?? null,
    updatedAt: event.lastModifiedDateTime ?? null,
    clientId:
      event.singleValueExtendedProperties?.find(
        (p) => p.id.toLowerCase() === CLIENT_ID_PROPERTY_ID.toLowerCase(),
      )?.value ?? null,
    transactionId: event.transactionId ?? null,
  };
}

/**
 * Fields we write, in Graph's form. A recurrence outside Graph's subset is refused. All-day
 * times are written in `allDayTimeZone` (IANA; UTC by default).
 */
export function toGraphFields(
  input: ProviderEventPatch,
  { allDayTimeZone = 'UTC' }: { allDayTimeZone?: string } = {},
): Partial<GraphEvent> {
  const body: Partial<GraphEvent> = {};
  if (input.summary !== undefined) body.subject = input.summary;
  if (input.location !== undefined) body.location = { displayName: input.location ?? '' };
  if (input.description !== undefined) {
    body.body = { contentType: 'text', content: input.description ?? '' };
  }
  const startDate = input.start ? 'date' in input.start : undefined;
  const endDate = input.end ? 'date' in input.end : undefined;
  if (startDate !== undefined && endDate !== undefined && startDate !== endDate) {
    throw new ProviderError('invalid_request', 'Graph calendar: start and end kinds differ');
  }
  if (input.start) body.start = toGraphTime(input.start, allDayTimeZone);
  if (input.end) body.end = toGraphTime(input.end, allDayTimeZone);
  if (startDate !== undefined || endDate !== undefined) body.isAllDay = startDate ?? endDate;
  if (input.recurrence !== undefined) {
    if (input.recurrence === null) {
      body.recurrence = null;
    } else if (input.recurrence.graph === null) {
      throw new ProviderError('invalid_request', 'Graph calendar: recurrence outside Graph');
    } else {
      const pattern = structuredClone(input.recurrence.graph);
      const zone = input.start && !('date' in input.start) ? input.start.zone : null;
      if (!pattern.range.recurrenceTimeZone && zone && isIanaZone(zone)) {
        pattern.range.recurrenceTimeZone = zone;
      }
      body.recurrence = pattern;
    }
  }
  if (input.attendees !== undefined) {
    body.attendees = input.attendees.map((a) => ({
      emailAddress: { address: a.email, ...(a.name ? { name: a.name } : {}) },
      type: a.optional ? 'optional' : 'required',
    }));
  }
  if (input.reminders !== undefined) {
    if (input.reminders.useDefault) {
      body.isReminderOn = true;
    } else if (input.reminders.overrides.length === 0) {
      body.isReminderOn = false;
    } else {
      body.isReminderOn = true;
      // Graph keeps one reminder per event: the earliest.
      body.reminderMinutesBeforeStart = Math.max(
        ...input.reminders.overrides.map((r) => r.minutes),
      );
    }
  }
  if (input.visibility !== undefined) {
    body.sensitivity =
      input.visibility === 'private' || input.visibility === 'confidential'
        ? input.visibility
        : 'normal';
  }
  if (input.transparency !== undefined) {
    body.showAs = input.transparency === 'transparent' ? 'free' : 'busy';
  }
  return body;
}

/** The Graph RSVP action for an answer. */
export function rsvpAction(
  response: 'accepted' | 'tentative' | 'declined',
): 'accept' | 'tentativelyAccept' | 'decline' {
  return response === 'accepted'
    ? 'accept'
    : response === 'tentative'
      ? 'tentativelyAccept'
      : 'decline';
}
