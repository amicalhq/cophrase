// SPDX-License-Identifier: AGPL-3.0-only

// The provider calendar adapter contract (Google Calendar, Microsoft Graph, CalDAV). Adapters normalize
// provider events into `ProviderEvent`; recurrence expansion, zone resolution and write-back
// policy live in the calendar module.
//
// Failures are `ProviderError`s as for mail: `rate_limited` (with `retryAfterMs` and the refusal)
// for throttling, `auth_expired`/`auth_revoked`, `not_found`, `cursor_expired` (Google 410, an
// expired Graph delta link), `invalid_request` for permanent refusals (403
// `forbiddenForNonOrganizer` and other non-throttling reasons, 400 invalid recurrence; the refusal
// carries status and reason), `network` and `provider` for transient ones. Outcomes the write-back
// job decides on (a stale etag, an already deleted event) are results, not errors.
import type {
  CalendarAccessRole,
  CalendarEventKind,
  CalendarEventType,
  ConferenceProvider,
  EventReminder,
  EventResponse,
  RsvpResponse,
  SendUpdates,
} from '@cophrase/contracts';
import type { CredentialSource } from '../adapter.ts';

export type CalendarProvider = 'google' | 'microsoft' | 'caldav';

/** A calendar as the provider lists it (Google `calendarList`, Graph `/me/calendars`). */
export interface ProviderCalendar {
  providerId: string;
  name: string;
  /** As given: Google `backgroundColor`, Graph `hexColor` (null for `auto`). */
  color: string | null;
  /** IANA (Google); Graph calendars carry none. */
  timeZone: string | null;
  accessRole: CalendarAccessRole;
  isPrimary: boolean;
  /** Conference types new events here can get (Google `allowedConferenceSolutionTypes`, Graph `allowedOnlineMeetingProviders`). */
  conferenceTypes: ConferenceProvider[];
  defaultReminders: EventReminder[];
  /**
   * Graph: a shared calendar whose events refuse access (403). Listed, shown as unavailable,
   * never synced.
   */
  unavailable?: boolean;
}

/**
 * A provider time. Timed events carry the UTC instant and the provider's zone name exactly as
 * sent (IANA, a Windows name, `tzone://Microsoft/Custom`, or null); the calendar module resolves
 * it (IANA first, then the CLDR Windows table). All-day events are dates with an exclusive end.
 */
export type ProviderEventTime = { instant: string; zone: string | null } | { date: string };

/** Graph `patternedRecurrence`, as Graph sends it (converted to RRULE by the calendar module). */
export interface GraphPatternedRecurrence {
  pattern: {
    type:
      | 'daily'
      | 'weekly'
      | 'absoluteMonthly'
      | 'relativeMonthly'
      | 'absoluteYearly'
      | 'relativeYearly';
    interval: number;
    month?: number;
    dayOfMonth?: number;
    daysOfWeek?: Array<
      'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday'
    >;
    firstDayOfWeek?:
      'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday';
    index?: 'first' | 'second' | 'third' | 'fourth' | 'last';
  };
  range: {
    type: 'endDate' | 'noEnd' | 'numbered';
    startDate: string;
    endDate?: string;
    numberOfOccurrences?: number;
    recurrenceTimeZone?: string;
  };
}

/** A series' recurrence in the provider's own form. */
export type ProviderRecurrence =
  { kind: 'rfc5545'; lines: string[] } | { kind: 'graph'; pattern: GraphPatternedRecurrence };

export interface ProviderPerson {
  email: string;
  name: string | null;
  /** The account's own address. */
  self: boolean;
}

export interface ProviderAttendee extends ProviderPerson {
  response: EventResponse;
  optional: boolean;
  organizer: boolean;
  resource: boolean;
  comment: string | null;
}

/** A provider event, normalized. Field names follow the `calendar_event` contract. */
export interface ProviderEvent {
  /** Google event id, Graph immutable id. */
  providerId: string;
  kind: CalendarEventKind;
  eventType: CalendarEventType;
  /** Google `iCalUID`; Graph `iCalUId` (which differs per occurrence). */
  icalUid: string | null;
  status: 'confirmed' | 'tentative' | 'cancelled';
  summary: string;
  location: string | null;
  /** Untrusted: Graph `body` (HTML or text), Google `description` (may hold HTML). */
  description: { content: string; type: 'html' | 'text' } | null;
  start: ProviderEventTime;
  end: ProviderEventTime;
  /** Masters only. */
  recurrence: ProviderRecurrence | null;
  /** The series master's provider id (Google `recurringEventId`, Graph `seriesMasterId`). */
  seriesProviderId: string | null;
  /** The occurrence's start in the unchanged series (Google `originalStartTime`, Graph `originalStart`). */
  originalStart: ProviderEventTime | null;
  organizer: ProviderPerson | null;
  attendees: ProviderAttendee[];
  selfResponse: EventResponse | null;
  conference: {
    provider: 'meet' | 'teams' | 'other';
    joinUrl: string | null;
    pending: boolean;
  } | null;
  reminders: { useDefault: boolean; overrides: EventReminder[] };
  visibility: 'default' | 'public' | 'private' | 'confidential';
  transparency: 'opaque' | 'transparent';
  /** Google `guestsCanModify`; false on Graph. */
  guestsCanModify: boolean;
  /** Graph `isDraft`. */
  providerDraft: boolean;
  /** Google `etag`, Graph `changeKey`: the version a conditional write sends. */
  etag: string | null;
  /** Provider `updated`/`lastModifiedDateTime`, when known. */
  updatedAt: string | null;
  /**
   * The client id we stamped on create (Google: our chosen event id is the `providerId` itself;
   * Graph: the `CoPhraseEventId` extended property), for linking our own echo.
   */
  clientId: string | null;
  /** Graph `transactionId`, the second echo key. */
  transactionId: string | null;
}

/** A series master with what the provider says changed in it. */
export interface ProviderSeries {
  master: ProviderEvent;
  /** Graph `exceptionOccurrences`; Google exceptions are synced rows (empty here). */
  exceptions: ProviderEvent[];
  /** Original starts of cancelled occurrences (Graph `cancelledOccurrences`). */
  cancelledOccurrences: ProviderEventTime[];
}

export interface ProviderEventDelete {
  providerId: string;
  /**
   * `deleted`: gone at the provider (Google `status: cancelled` of a non-occurrence, Graph
   * `@removed` reason `deleted`); `removed`: Graph `@removed` for a row that left the window or
   * otherwise stopped matching (reason `changed`).
   */
  reason: 'deleted' | 'removed';
}

/** Graph's stored window (calendarView delta); Google ignores it (all-time listing). */
export interface SyncWindow {
  start: Date;
  end: Date;
}

export interface CalendarSyncResult {
  upserts: ProviderEvent[];
  deletes: ProviderEventDelete[];
  /**
   * With `more`, the next page (Google page token, Graph next link); without it, the cursor for
   * the next incremental round (Google sync token, Graph delta link).
   */
  cursor: string;
  more: boolean;
}

export interface ProviderEventRef {
  calendarProviderId: string;
  providerId: string;
}

export interface ProviderAttendeeInput {
  email: string;
  name?: string;
  optional?: boolean;
}

/** Fields we write. Zones are IANA names (the calendar module resolved them). */
export interface ProviderEventInput {
  summary: string;
  location?: string | null;
  /** Plain text. */
  description?: string | null;
  start: ProviderEventTime;
  end: ProviderEventTime;
  /**
   * Both forms, from the calendar module: RFC 5545 lines for Google, the Graph pattern for Graph
   * (null when the rule is outside Graph's subset; the Graph adapter then refuses).
   */
  recurrence?: { lines: string[]; graph: GraphPatternedRecurrence | null } | null;
  attendees?: ProviderAttendeeInput[];
  reminders?: { useDefault: boolean; overrides: EventReminder[] };
  visibility?: 'default' | 'public' | 'private' | 'confidential';
  transparency?: 'opaque' | 'transparent';
}

export type ProviderEventPatch = Partial<ProviderEventInput>;

export interface InsertOptions {
  /** The `cev_` id: Graph extended property and `transactionId`. */
  clientId: string;
  /** Google: our chosen event id (base32hex of the `cev_` UUID). Ignored by Graph. */
  providerEventId?: string;
  /** Google `sendUpdates`; Graph always emails attendees. */
  sendUpdates: SendUpdates;
  conference?: ConferenceProvider;
  /** Google `conferenceData.createRequest.requestId` (the op id). */
  conferenceRequestId?: string;
}

export interface InsertResult {
  event: ProviderEvent;
  /**
   * False when the provider already had it (Google 409 → read; Graph found by the client id),
   * so a retried create never makes a second event.
   */
  created: boolean;
}

export type PatchResult =
  | { status: 'ok'; event: ProviderEvent }
  /** The etag (`If-Match`) or `changeKey` no longer matches: re-read and merge. */
  | { status: 'precondition_failed' }
  | { status: 'gone' };

export type DeleteResult = { status: 'deleted' } | { status: 'gone' };

/** What a calendar (and its provider) allows. */
export interface CalendarProviderCapabilities {
  /** The conference new events on this calendar can get. */
  conference: ConferenceProvider | null;
  /** Google asks per change whether attendees are emailed; Graph always emails them. */
  sendUpdatesChoice: boolean;
  /** Conditional writes by etag (`If-Match`); otherwise a `changeKey` read precedes the write. */
  ifMatch: boolean;
  /** Graph stores a window of occurrences; Google lists all time and expands locally. */
  windowed: boolean;
  /** `importIcs` exists (Google `events.import`). */
  importIcs: boolean;
}

export interface CalendarAdapterContext {
  credentials: CredentialSource;
  /** Injected for tests (fake servers); defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface CalendarAdapter {
  readonly provider: CalendarProvider;

  listCalendars(): Promise<ProviderCalendar[]>;
  /**
   * One page of changes. `cursor` null starts a full listing (Google: all time with
   * `singleEvents=false&showDeleted=true`; Graph: calendarView delta over `window`).
   * `cursor_expired` means start again with null (into a new sync round).
   */
  sync(
    calendar: ProviderCalendar,
    cursor: string | null,
    window?: SyncWindow,
  ): Promise<CalendarSyncResult>;
  /** Null when the event no longer exists. */
  getEvent(ref: ProviderEventRef): Promise<ProviderEvent | null>;
  /** A series master with its exceptions and cancelled occurrences; null when gone. */
  getSeries(ref: ProviderEventRef): Promise<ProviderSeries | null>;
  /**
   * The provider's instance of a series at an original start (Google `events.instances` with
   * `originalStart`; Graph the stored occurrence or an instances read). Null when there is none.
   */
  resolveInstance(
    master: ProviderEventRef,
    originalStart: ProviderEventTime,
  ): Promise<ProviderEvent | null>;
  /** Our own create, found by the client id (Graph extended property; Google by event id). */
  findByClientId(calendarProviderId: string, clientId: string): Promise<ProviderEvent | null>;
  /** Idempotent by `clientId`/`providerEventId`: a repeat returns the existing event. */
  insert(
    calendarProviderId: string,
    event: ProviderEventInput,
    options: InsertOptions,
  ): Promise<InsertResult>;
  /** Changes only the given fields. */
  patch(
    ref: ProviderEventRef,
    patch: ProviderEventPatch,
    options: { ifMatch?: string; sendUpdates: SendUpdates },
  ): Promise<PatchResult>;
  /** 404/410 answer `gone`, so deleting twice is safe. */
  delete(
    ref: ProviderEventRef,
    options: { sendUpdates: SendUpdates; comment?: string },
  ): Promise<DeleteResult>;
  /** Graph: organizer cancels a meeting with a message to attendees. */
  cancel?(ref: ProviderEventRef, comment?: string): Promise<DeleteResult>;
  /** The user's own response; Google re-reads and sends the full attendee list with only `self` changed. */
  respond(
    ref: ProviderEventRef,
    response: RsvpResponse,
    options: { comment?: string; sendResponse: boolean },
  ): Promise<ProviderEvent>;
  /** Google `events.import` ("Add to calendar" from an invitation). */
  importIcs?(calendarProviderId: string, ics: string): Promise<ProviderEvent>;
  /** Read-through outside the stored window (not stored). */
  instancesInRange(calendar: ProviderCalendar, from: Date, to: Date): Promise<ProviderEvent[]>;
  /** Graph: the event an `eventMessage` refers to. */
  eventForMessage?(providerMessageId: string): Promise<ProviderEventRef | null>;
  capabilities(calendar: ProviderCalendar): CalendarProviderCapabilities;
  /**
   * Optional (Google, Graph; `capabilities.calendarManage`): creates a calendar the user owns and
   * returns its provider id. Not idempotent: a retry after a lost response may make a second one.
   */
  createCalendar?(name: string): Promise<{ providerId: string }>;
  /** Optional, with `createCalendar`: renames a calendar the user owns. `not_found` when gone. */
  renameCalendar?(providerId: string, name: string): Promise<void>;
  /**
   * Optional, with `createCalendar`: deletes a secondary calendar the user owns with its events.
   * 404/410 answer `gone`, so deleting twice is safe. The provider refuses the primary calendar
   * (`invalid_request`).
   */
  deleteCalendar?(providerId: string): Promise<DeleteResult>;
  close(): Promise<void>;
}

export type CalendarAdapterFactory = (context: CalendarAdapterContext) => CalendarAdapter;

/** Adapter methods, for per-method cost and instrumentation (the calendar `instrument()` variant). */
export const CALENDAR_ADAPTER_METHODS = [
  'listCalendars',
  'sync',
  'getEvent',
  'getSeries',
  'resolveInstance',
  'findByClientId',
  'insert',
  'patch',
  'delete',
  'cancel',
  'respond',
  'importIcs',
  'instancesInRange',
  'eventForMessage',
  'createCalendar',
  'renameCalendar',
  'deleteCalendar',
] as const satisfies ReadonlyArray<keyof CalendarAdapter>;
export type CalendarAdapterMethod = (typeof CALENDAR_ADAPTER_METHODS)[number];
