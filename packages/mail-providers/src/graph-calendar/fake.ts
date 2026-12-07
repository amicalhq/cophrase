// SPDX-License-Identifier: AGPL-3.0-only

// An in-process, strict fake of the Microsoft Graph v1.0 calendar subset the adapter uses. Pass
// `fake.fetch` as the adapter's `fetch` (or `fake.fetchWith(mailFake.fetch)` to serve mail and
// calendar from one host with their requests counted together); routing ignores the host.
//
// Served (below the version root): GET /me; GET /me/calendars, /me/calendars/{id};
// GET /me/calendarView/delta and /me/calendars/{id}/calendarView/delta (initial
// `startDateTime`/`endDateTime`, then the issued `$skiptoken`/`$deltatoken` links);
// GET /me/calendars/{id}/calendarView; GET and POST /me/calendars/{id}/events (the
// extended-property `$filter`, `$top`, `$select`); GET, PATCH and DELETE /me/events/{id} (also
// occurrence ids); GET /me/events/{id}/instances; GET /me/events/{id}/calendar;
// POST /me/events/{id}/accept|tentativelyAccept|decline|cancel; GET /me/messages/{id} with
// `$expand=microsoft.graph.eventMessage/event` for registered event messages.
//
// Rules it enforces, as Graph does (or as the client assumes where Graph's documentation is silent):
// - Every request must carry `Prefer: IdType="ImmutableId"` (else 400). Times are served as UTC
//   wall clocks only under `Prefer: outlook.timezone="UTC"`, otherwise in the event's own zone.
//   `odata.maxpagesize` pages listings (capped by `pageSize`).
// - calendarView delta takes only `startDateTime`/`endDateTime` on its first request (no
//   `$select`, `$filter`, `$expand`, `$top`, `$orderby`); next and delta links must be followed
//   as issued (an added parameter is 400). An expired delta link (`expireDeltaTokens`) is 410
//   `SyncStateNotFound`. Rows that left the view come back under `@removed`: reason `deleted`
//   when the event or occurrence no longer exists, `changed` when it moved out of the window.
//   With `perCalendarDelta: false`, the per-calendar delta path is 400 (the primary's
//   `/me/calendarView/delta` still works).
// - calendarView lists singles, occurrences and exceptions overlapping the window, never series
//   masters or cancelled occurrences. Occurrence ids are `<masterId>_<YYYYMMDD>` (opaque to the
//   adapter) and stable across rounds.
// - POST: a repeated `transactionId` is 409 `ErrorDuplicateTransactionId` (a fake-chosen code);
//   unknown zones are 400; Teams (`isOnlineMeeting` with `teamsForBusiness`) only where the
//   calendar allows it (else 400), with the join URL set at once.
// - `If-Match` is honoured (412 on a stale change key) only with `ifMatch: 'honour'`; by default
//   it is ignored, as Outlook may do (a pending live check).
// - Editing an occurrence makes it an exception; deleting one cancels it. Changing a master's
//   recurrence drops exceptions and cancellations that no longer match an occurrence; deleting a
//   master deletes its instances.
// - An attendee's copy takes only reminder, `showAs` and `sensitivity` changes (else 403
//   `ErrorAccessDenied`, a fake-chosen answer); the organizer cannot respond and an attendee
//   cannot cancel (400).
// - All-day events under the UTC preference come back as dates (`allDayUnderUtc: 'dates'`) or as
//   the UTC instant of their local midnight (`'shifted'`; which one Outlook does is a pending
//   live check).
// - A calendar added with `refuseEvents` answers 403 on its events (a shared calendar).
// - Throttling: `throttleNext` (429 with Retry-After), `injectFault`, and an optional
//   `GraphConcurrencyMeter` (4 in flight per mailbox, mail and calendar together) answering 429
//   "MailboxConcurrency" when exceeded; `latencyMs` keeps requests in flight long enough to count.
import type { EventResponse } from '@cophrase/contracts';
import { FAKE_GRAPH_BASE_URL } from '../graph/fake.ts';
import { GraphSubscriptionsFake } from '../push/fakes.ts';
import { dayNumber, dayString, patternDays, validPattern } from './fake-recurrence.ts';
import type {
  GraphAttendee,
  GraphCalendar,
  GraphDateTimeTimeZone,
  GraphEvent,
  GraphResponseType,
  GraphSingleValueExtendedProperty,
} from './types.ts';
import {
  GRAPH_CUSTOM_ZONE,
  formatWall,
  instantOfWall,
  isIanaZone,
  parseWall,
  wallOf,
} from './zones.ts';

export const FAKE_GRAPH_CALENDAR_TOKEN = 'fake-graph-calendar-access-token';
export const FAKE_GRAPH_CALENDAR_BASE_URL = FAKE_GRAPH_BASE_URL;

const DAY = 86_400_000;

/** The few Windows zone names the fake knows (the adapter resolves them through its resolver). */
export const FAKE_WINDOWS_ZONES: Readonly<Record<string, string>> = {
  UTC: 'UTC',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Eastern Standard Time': 'America/New_York',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'India Standard Time': 'Asia/Kolkata',
  'Tokyo Standard Time': 'Asia/Tokyo',
};

/** Requests in flight per mailbox, counted across the mail and calendar fakes. */
export class GraphConcurrencyMeter {
  readonly limit: number;
  inFlight = 0;
  max = 0;
  refusals = 0;

  constructor(limit = 4) {
    this.limit = limit;
  }

  /** False (and counted as a refusal) when the request would exceed the limit. */
  enter(): boolean {
    if (this.inFlight >= this.limit) {
      this.refusals += 1;
      return false;
    }
    this.inFlight += 1;
    this.max = Math.max(this.max, this.inFlight);
    return true;
  }

  leave(): void {
    this.inFlight -= 1;
  }
}

export interface GraphCalendarFakeOptions {
  /** The account's address. */
  address?: string;
  /** The bearer token the fake accepts; `null` accepts any. */
  accessToken?: string | null;
  /** Largest page served, whatever `odata.maxpagesize` asks. */
  pageSize?: number;
  /** Serve per-calendar calendarView delta for secondary calendars. Default true. */
  perCalendarDelta?: boolean;
  /** Honour `If-Match` on PATCH. Default `ignore`. */
  ifMatch?: 'honour' | 'ignore';
  /** All-day times under the UTC preference. Default `dates`. */
  allDayUnderUtc?: 'dates' | 'shifted';
  /**
   * A decline removes the meeting (or the occurrence) from the attendee's calendar, as Outlook
   * usually does; the organizer's view (`organizerView`) keeps the answer. Default false.
   */
  declineRemoves?: boolean;
  /**
   * `owner.address` of the account's own calendars. Personal accounts may show an address other
   * than `/me`'s (a pending live check). Default the account address.
   */
  ownerAddress?: string;
  /** Day 29–31 in a shorter month: last day (true, default) or skipped. */
  monthEndClamp?: boolean;
  /** Teams allowed on the primary calendar. Default false (personal accounts). */
  primaryTeams?: boolean;
  concurrency?: GraphConcurrencyMeter;
  /** Milliseconds each request stays in flight (real timers). Default 0. */
  latencyMs?: number;
  now?: () => number;
}

export interface GraphCalendarFakeRequest {
  method: string;
  /** Below the version root, ids decoded. */
  path: string;
  query: URLSearchParams;
  prefer: string;
  ifMatch: string | null;
  body?: unknown;
}

export interface GraphCalendarFaultSpec {
  /** HTTP status; 0 rejects the fetch like a network failure. */
  status: number;
  times?: number;
  code?: string;
  message?: string;
  retryAfterSeconds?: number;
  /** Which requests: a substring of `METHOD path`, or a predicate. All when omitted. */
  match?: string | ((request: GraphCalendarFakeRequest) => boolean);
  /** The request takes effect and only the response is lost. */
  after?: boolean;
}

export interface GraphRsvpRecord {
  eventId: string;
  action: 'accept' | 'tentativelyAccept' | 'decline';
  sendResponse: boolean;
  comment: string | null;
}

interface Override {
  /** Changed fields of the exception (stored form). */
  patch: Partial<GraphEvent>;
  version: number;
}

interface StoredEvent {
  id: string;
  calendarId: string;
  /** Stored form: times as wall clocks in their own zone. */
  data: GraphEvent;
  version: number;
  /** Exceptions by the occurrence's local day number. */
  overrides: Map<number, Override>;
  /** Cancelled occurrences by local day number. */
  cancelled: Set<number>;
}

interface StoredCalendar {
  data: GraphCalendar;
  events: Map<string, StoredEvent>;
  refuseEvents: boolean;
}

interface Fault extends GraphCalendarFaultSpec {
  remaining: number;
}

interface DeltaState {
  calendarId: string;
  start: number;
  end: number;
  seen: Map<string, string>;
  epoch: number;
}

interface Round {
  items: GraphEvent[];
  offset: number;
  pageSize: number;
  /** The delta token issued at the end (delta rounds) or none (plain listings). */
  delta: DeltaState | null;
  basePath: string;
  epoch: number;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function graphError(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return json({ error: { code, message } }, status, headers);
}

function empty(status: number): Response {
  return new Response(null, { status });
}

/** Properties only the eventMessage subtype has (selectable on a message only via the cast). */
const EVENT_MESSAGE_ONLY = new Set(['meetingMessageType', 'event', 'startDateTime', 'endDateTime']);

/**
 * calendarView delta serves series instances incomplete, as Graph does: an unmodified occurrence
 * sparse (only its id, type, series master id and times; the series fields live on the master),
 * an exception complete but without `originalStart`.
 */
function deltaForm(event: GraphEvent): GraphEvent {
  if (event.type === 'exception') {
    const { originalStart: _originalStart, ...rest } = event;
    return rest;
  }
  if (event.type !== 'occurrence') return event;
  const sparse: GraphEvent = { id: event.id, type: event.type, start: event.start, end: event.end };
  if (event.seriesMasterId !== undefined) sparse.seriesMasterId = event.seriesMasterId;
  if (event['@odata.etag'] !== undefined) sparse['@odata.etag'] = event['@odata.etag'];
  return sparse;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

const yyyymmdd = (day: number) => dayString(day).replace(/-/g, '');

export class GraphCalendarFake {
  readonly address: string;
  readonly #ownerAddress: string;
  readonly baseUrl = FAKE_GRAPH_CALENDAR_BASE_URL;
  readonly accessToken: string | null;
  readonly #options: GraphCalendarFakeOptions;
  readonly #now: () => number;
  #calendars = new Map<string, StoredCalendar>();
  #primaryId = '';
  #counter = 0;
  #epoch = 0;
  #deltaTokens = new Map<string, DeltaState>();
  #rounds = new Map<string, Round>();
  #transactionIds = new Set<string>();
  #eventMessages = new Map<string, string | null>();
  #faults: Fault[] = [];
  #loseNext = false;
  /** Every request, in order. */
  requests: GraphCalendarFakeRequest[] = [];
  /** Per write that emails attendees: Graph always does (`all`); an RSVP without `sendResponse` is `none`. */
  sentUpdates: Array<'all' | 'none'> = [];
  responses: GraphRsvpRecord[] = [];
  cancellations: Array<{ eventId: string; comment: string }> = [];
  perCalendarDelta: boolean;
  ifMatch: 'honour' | 'ignore';
  allDayUnderUtc: 'dates' | 'shifted';
  monthEndClamp: boolean;
  declineRemoves: boolean;
  /** What the organizer sees of meetings a decline removed from this calendar. */
  #declined = new Map<string, GraphEvent>();

  constructor(options: GraphCalendarFakeOptions = {}) {
    this.#options = options;
    this.address = options.address ?? 'user@cophrase.test';
    this.#ownerAddress = options.ownerAddress ?? this.address;
    this.accessToken =
      options.accessToken === undefined ? FAKE_GRAPH_CALENDAR_TOKEN : options.accessToken;
    this.#now = options.now ?? Date.now;
    this.perCalendarDelta = options.perCalendarDelta ?? true;
    this.ifMatch = options.ifMatch ?? 'ignore';
    this.allDayUnderUtc = options.allDayUnderUtc ?? 'dates';
    this.monthEndClamp = options.monthEndClamp ?? true;
    this.declineRemoves = options.declineRemoves ?? false;
    this.reset();
  }

  // ---- Scenario controls -------------------------------------------------------------------

  reset(): void {
    this.#calendars.clear();
    this.#deltaTokens.clear();
    this.#rounds.clear();
    this.#transactionIds.clear();
    this.#eventMessages.clear();
    this.#declined.clear();
    this.#faults = [];
    this.#loseNext = false;
    this.requests = [];
    this.sentUpdates = [];
    this.responses = [];
    this.cancellations = [];
    this.#primaryId = this.#newId('cal');
    this.#calendars.set(this.#primaryId, {
      data: {
        id: this.#primaryId,
        name: 'Calendar',
        hexColor: '',
        isDefaultCalendar: true,
        canEdit: true,
        canShare: true,
        isRemovable: false,
        owner: { name: 'User', address: this.#ownerAddress },
        allowedOnlineMeetingProviders: this.#options.primaryTeams ? ['teamsForBusiness'] : [],
        defaultOnlineMeetingProvider: this.#options.primaryTeams ? 'teamsForBusiness' : 'unknown',
      },
      events: new Map(),
      refuseEvents: false,
    });
  }

  /** The calendar's name as stored, or null when it does not exist (tests). */
  calendarName(id: string): string | null {
    return this.#calendars.get(id)?.data.name ?? null;
  }

  get primaryCalendarId(): string {
    return this.#primaryId;
  }

  addCalendar(input: {
    name: string;
    canEdit?: boolean;
    owner?: string;
    teams?: boolean;
    refuseEvents?: boolean;
    hexColor?: string;
  }): string {
    const id = this.#newId('cal');
    this.#calendars.set(id, {
      data: {
        id,
        name: input.name,
        hexColor: input.hexColor ?? '',
        isDefaultCalendar: false,
        canEdit: input.canEdit ?? true,
        // Only the owner may share (or remove from the store) a calendar of their own.
        canShare: input.owner === undefined,
        isRemovable: true,
        owner: { name: input.owner ?? 'User', address: input.owner ?? this.#ownerAddress },
        allowedOnlineMeetingProviders: input.teams ? ['teamsForBusiness'] : [],
      },
      events: new Map(),
      refuseEvents: input.refuseEvents ?? false,
    });
    return id;
  }

  /**
   * Stores an event as another client made it (`body` in Graph's write form). With an
   * `organizer` other than the account, it is the account's attendee copy.
   */
  addEvent(
    calendarId: string,
    body: Partial<GraphEvent>,
    copy?: { organizer: string; selfResponse?: EventResponse },
  ): string {
    const calendar = this.#calendar(calendarId);
    const problem = this.#validate(body, true);
    if (problem) throw new Error(`fake addEvent: ${problem}`);
    const stored = this.#store(calendar, body);
    if (copy && copy.organizer.toLowerCase() !== this.address.toLowerCase()) {
      stored.data.isOrganizer = false;
      stored.data.organizer = { emailAddress: { address: copy.organizer, name: copy.organizer } };
      stored.data.responseStatus = {
        response: toGraphResponse(copy.selfResponse ?? 'needsAction'),
      };
    }
    return stored.id;
  }

  updateEvent(calendarId: string, eventId: string, patch: Partial<GraphEvent>): void {
    const stored = this.#calendar(calendarId).events.get(eventId);
    if (!stored) throw new Error('fake updateEvent: unknown event');
    this.#applyMasterPatch(stored, patch);
  }

  deleteEvent(calendarId: string, eventId: string): void {
    const calendar = this.#calendar(calendarId);
    if (!calendar.events.delete(eventId)) throw new Error('fake deleteEvent: unknown event');
  }

  editOccurrence(
    calendarId: string,
    masterId: string,
    originalStartMs: number,
    patch: Partial<GraphEvent>,
  ): string {
    const stored = this.#calendar(calendarId).events.get(masterId);
    const day = stored ? this.#dayOfOriginal(stored, originalStartMs) : null;
    if (!stored || day === null) throw new Error('fake editOccurrence: no such occurrence');
    this.#override(stored, day, patch);
    return `${masterId}_${yyyymmdd(day)}`;
  }

  cancelOccurrence(calendarId: string, masterId: string, originalStartMs: number): void {
    const stored = this.#calendar(calendarId).events.get(masterId);
    const day = stored ? this.#dayOfOriginal(stored, originalStartMs) : null;
    if (!stored || day === null) throw new Error('fake cancelOccurrence: no such occurrence');
    stored.cancelled.add(day);
    stored.overrides.delete(day);
    stored.version = this.#tick();
  }

  /** Registers a received message; `eventId` makes it an `eventMessage` for that event. */
  addEventMessage(messageId: string, eventId: string | null): void {
    this.#eventMessages.set(messageId, eventId);
  }

  expireDeltaTokens(): void {
    this.#epoch += 1;
  }

  throttleNext(count: number, retryAfterMs: number, kind: 'rate' | 'concurrency' = 'rate'): void {
    this.injectFault({
      status: 429,
      times: count,
      code: 'ApplicationThrottled',
      message:
        kind === 'concurrency'
          ? 'Application is over its MailboxConcurrency limit.'
          : 'Application is over its request limit.',
      retryAfterSeconds: retryAfterMs / 1000,
    });
  }

  injectFault(spec: GraphCalendarFaultSpec): void {
    this.#faults.push({ ...spec, remaining: spec.times ?? 1 });
  }

  /** The next write is applied but its response is lost (the fetch rejects). */
  loseNextResponse(): void {
    this.#loseNext = true;
  }

  /**
   * The organizer's view of an event: the attendee's copy, or, after a decline removed it, the
   * meeting as it stood with the decline recorded. Null when gone.
   */
  organizerView(eventId: string): GraphEvent | null {
    return this.event(eventId) ?? structuredClone(this.#declined.get(eventId) ?? null);
  }

  /** An event or instance as served under the UTC preference; null when gone. */
  event(eventId: string): GraphEvent | null {
    const found = this.#lookup(eventId);
    if (!found) return null;
    return found.day === null
      ? this.#serve(found.stored, null, true)
      : this.#serve(found.stored, found.day, true);
  }

  // ---- HTTP --------------------------------------------------------------------------------

  readonly fetch: typeof globalThis.fetch = (input, init) => this.#fetch(input, init, null);

  /**
   * Change-notification subscriptions when this fake serves alone; behind `fetchWith`, the
   * `/subscriptions` endpoint is the mail fake's (Graph has one for both).
   */
  readonly subscriptions = new GraphSubscriptionsFake({
    baseUrl: FAKE_GRAPH_CALENDAR_BASE_URL,
    accessToken: () => this.accessToken,
    now: () => this.#now(),
  });

  /** Serves calendar routes and sends everything else to `fallback` (the Graph mail fake). */
  fetchWith(fallback: typeof globalThis.fetch): typeof globalThis.fetch {
    return (input, init) => this.#fetch(input, init, fallback);
  }

  async #fetch(
    input: Parameters<typeof globalThis.fetch>[0],
    init: Parameters<typeof globalThis.fetch>[1],
    fallback: typeof globalThis.fetch | null,
  ): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (fallback === null && this.subscriptions.handles(url.href)) {
      return this.subscriptions.handle(new Request(input, init));
    }
    const root = url.pathname.indexOf('/v1.0');
    const path = decodeURIComponent(root >= 0 ? url.pathname.slice(root + 5) : url.pathname);
    const ours =
      fallback === null ||
      /^\/me(\/calendars|\/calendarView|\/events)/.test(path) ||
      path === '/me' ||
      (/^\/me\/messages\//.test(path) &&
        (url.searchParams.get('$expand') ?? '').includes('eventMessage'));
    const meter = this.#options.concurrency;
    if (meter && !meter.enter()) {
      return graphError(
        429,
        'ApplicationThrottled',
        'Application is over its MailboxConcurrency limit.',
        {
          'retry-after': '1',
        },
      );
    }
    try {
      if (this.#options.latencyMs) {
        await new Promise((resolve) => setTimeout(resolve, this.#options.latencyMs));
      }
      if (!ours) return await fallback(input, init);
      return this.#handle(url, path, init);
    } finally {
      meter?.leave();
    }
  }

  #handle(url: URL, path: string, init: Parameters<typeof globalThis.fetch>[1]): Response {
    const headers = new Headers(init?.headers);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string' && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        return graphError(400, 'BadRequest', 'Invalid JSON');
      }
    }
    const request: GraphCalendarFakeRequest = {
      method,
      path,
      query: url.searchParams,
      prefer: headers.get('prefer') ?? '',
      ifMatch: headers.get('if-match'),
      ...(body !== undefined ? { body } : {}),
    };
    this.requests.push(request);

    if (this.accessToken !== null) {
      if (headers.get('authorization') !== `Bearer ${this.accessToken}`) {
        return graphError(401, 'InvalidAuthenticationToken', 'Access token is invalid');
      }
    }
    const fault = this.#takeFault(request);
    if (fault && !fault.after) {
      if (fault.status === 0) throw new TypeError('fetch failed');
      return graphError(
        fault.status,
        fault.code ?? 'ErrorInternalServerError',
        fault.message ?? 'fault',
        {
          ...(fault.retryAfterSeconds !== undefined
            ? { 'retry-after': String(fault.retryAfterSeconds) }
            : {}),
        },
      );
    }
    if (!request.prefer.includes('IdType="ImmutableId"')) {
      return graphError(400, 'ErrorInvalidRequest', 'fake: immutable ids required');
    }
    const write = method !== 'GET';
    const response = this.#route(request, url);
    if ((fault?.after || (write && this.#loseNext)) && response.status < 400) {
      if (write) this.#loseNext = false;
      throw new TypeError('fetch failed');
    }
    return response;
  }

  #route(request: GraphCalendarFakeRequest, url: URL): Response {
    const { method, path, query } = request;
    const utc = request.prefer.includes('outlook.timezone="UTC"');
    const page = Math.max(
      1,
      Math.min(
        this.#options.pageSize ?? 1000,
        Number(/odata\.maxpagesize=(\d+)/.exec(request.prefer)?.[1] ?? 10),
      ),
    );
    let m: RegExpExecArray | null;

    if (path === '/me' && method === 'GET') {
      return json({ id: 'me', mail: this.address, userPrincipalName: this.address });
    }
    if (path === '/me/calendars' && method === 'GET') {
      return json({ value: [...this.#calendars.values()].map((c) => clone(c.data)) });
    }
    if (path === '/me/calendars' && method === 'POST') {
      const name = (request.body as { name?: unknown } | undefined)?.name;
      if (typeof name !== 'string' || name.trim() === '') {
        return graphError(400, 'ErrorInvalidProperty', 'A name is required.');
      }
      const id = this.addCalendar({ name });
      return json(clone(this.#calendars.get(id)!.data), 201);
    }
    if ((m = /^\/me\/calendars\/([^/]+)$/.exec(path))) {
      const calendar = this.#calendars.get(m[1]!);
      if (!calendar) return graphError(404, 'ErrorItemNotFound', 'not found');
      if (method === 'GET') return json(clone(calendar.data));
      const own = calendar.data.canShare === true;
      if (method === 'PATCH') {
        if (!own) return graphError(403, 'ErrorAccessDenied', 'Access is denied.');
        const name = (request.body as { name?: unknown } | undefined)?.name;
        if (typeof name === 'string') {
          if (name.trim() === '') return graphError(400, 'ErrorInvalidProperty', 'Empty name.');
          calendar.data.name = name;
        }
        return json(clone(calendar.data));
      }
      if (method === 'DELETE') {
        if (calendar.data.isDefaultCalendar) {
          return graphError(
            400,
            'ErrorCannotDeleteObject',
            'The default calendar cannot be deleted.',
          );
        }
        if (!own) return graphError(403, 'ErrorAccessDenied', 'Access is denied.');
        this.#calendars.delete(m[1]!);
        return new Response(null, { status: 204 });
      }
    }
    if (path === '/me/calendarView/delta' && method === 'GET') {
      return this.#delta(this.#primaryId, request, url, page, utc);
    }
    if ((m = /^\/me\/calendars\/([^/]+)\/(calendarView(?:\/delta)?|events)$/.exec(path))) {
      const calendar = this.#calendars.get(m[1]!);
      if (!calendar) return graphError(404, 'ErrorItemNotFound', 'calendar not found');
      if (calendar.refuseEvents) return graphError(403, 'ErrorAccessDenied', 'Access is denied.');
      if (m[2] === 'calendarView/delta' && method === 'GET') {
        if (m[1] !== this.#primaryId && !this.perCalendarDelta) {
          // A fake-chosen code from the adapter's "not supported" set (a pending live check).
          return graphError(400, 'UnsupportedQuery', 'fake: per-calendar delta not supported');
        }
        return this.#delta(m[1]!, request, url, page, utc);
      }
      if (m[2] === 'calendarView' && method === 'GET') {
        return this.#calendarView(calendar, request, url, page, utc);
      }
      if (m[2] === 'events' && method === 'GET') return this.#listEvents(calendar, query, utc);
      if (m[2] === 'events' && method === 'POST') return this.#create(calendar, request.body);
    }
    if ((m = /^\/me\/events\/([^/]+)$/.exec(path))) {
      if (method === 'GET') return this.#getEvent(m[1]!, query, utc);
      if (method === 'PATCH') return this.#patch(m[1]!, request, utc);
      if (method === 'DELETE') return this.#delete(m[1]!);
    }
    if ((m = /^\/me\/events\/([^/]+)\/instances$/.exec(path)) && method === 'GET') {
      return this.#instances(m[1]!, request, url, page, utc);
    }
    if ((m = /^\/me\/events\/([^/]+)\/calendar$/.exec(path)) && method === 'GET') {
      const found = this.#lookup(m[1]!);
      return found
        ? json({ id: found.stored.calendarId })
        : graphError(404, 'ErrorItemNotFound', 'not found');
    }
    if (
      (m = /^\/me\/events\/([^/]+)\/(accept|tentativelyAccept|decline)$/.exec(path)) &&
      method === 'POST'
    ) {
      return this.#respond(m[1]!, m[2] as GraphRsvpRecord['action'], request.body);
    }
    if ((m = /^\/me\/events\/([^/]+)\/cancel$/.exec(path)) && method === 'POST') {
      return this.#cancel(m[1]!, request.body);
    }
    if ((m = /^\/me\/messages\/([^/]+)$/.exec(path)) && method === 'GET') {
      // eventMessage-only properties must be selected through the type cast, as Graph requires.
      const selected = (url.searchParams.get('$select') ?? '').split(',');
      if (selected.some((field) => EVENT_MESSAGE_ONLY.has(field.trim()))) {
        return graphError(400, 'RequestBroker--ParseUri', 'fake: property not on message');
      }
      if (!this.#eventMessages.has(m[1]!)) return graphError(404, 'ErrorItemNotFound', 'not found');
      const eventId = this.#eventMessages.get(m[1]!) ?? null;
      return eventId
        ? json({
            id: m[1],
            '@odata.type': '#microsoft.graph.eventMessageRequest',
            meetingMessageType: 'meetingRequest',
            event: this.#lookup(eventId) ? { id: eventId } : null,
          })
        : json({ id: m[1], '@odata.type': '#microsoft.graph.message' });
    }
    return graphError(400, 'BadRequest', `fake: unsupported ${method} ${path}`);
  }

  // ---- Listings ----------------------------------------------------------------------------

  #window(query: URLSearchParams): { start: number; end: number } | null {
    const start = Date.parse(query.get('startDateTime') ?? '');
    const end = Date.parse(query.get('endDateTime') ?? '');
    return Number.isNaN(start) || Number.isNaN(end) || end <= start ? null : { start, end };
  }

  /** Every instance overlapping a window, served (singles, occurrences, exceptions). */
  #view(calendar: StoredCalendar, start: number, end: number, utc: boolean): GraphEvent[] {
    const out: GraphEvent[] = [];
    for (const stored of calendar.events.values()) {
      if (stored.data.recurrence) {
        for (const day of this.#days(stored, end)) {
          const served = this.#serve(stored, day, utc);
          if (this.#overlaps(stored, day, start, end)) out.push(served);
        }
      } else if (this.#overlaps(stored, null, start, end)) {
        out.push(this.#serve(stored, null, utc));
      }
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  #page(round: Round, token: string, utc: boolean): Response {
    void utc;
    const slice = round.items.slice(round.offset, round.offset + round.pageSize);
    round.offset += slice.length;
    if (round.offset < round.items.length) {
      const next = this.#newId('skip');
      this.#rounds.set(next, round);
      this.#rounds.delete(token);
      return json({
        value: slice,
        '@odata.nextLink': `${this.baseUrl}${round.basePath}?$skiptoken=${next}`,
      });
    }
    this.#rounds.delete(token);
    if (!round.delta) return json({ value: slice });
    const deltaToken = this.#newId('delta');
    this.#deltaTokens.set(deltaToken, round.delta);
    return json({
      value: slice,
      '@odata.deltaLink': `${this.baseUrl}${round.basePath}?$deltatoken=${deltaToken}`,
    });
  }

  #delta(
    calendarId: string,
    request: GraphCalendarFakeRequest,
    url: URL,
    page: number,
    utc: boolean,
  ): Response {
    const calendar = this.#calendar(calendarId);
    const params = [...url.searchParams.keys()];
    const basePath = request.path;
    const skip = url.searchParams.get('$skiptoken');
    const deltaToken = url.searchParams.get('$deltatoken');
    if (skip !== null || deltaToken !== null) {
      if (params.length !== 1)
        return graphError(400, 'ErrorInvalidUrlQuery', 'fake: links are followed as issued');
    }
    if (skip !== null) {
      const round = this.#rounds.get(skip);
      if (!round || round.epoch !== this.#epoch) {
        return graphError(410, 'SyncStateNotFound', 'The sync state is not found.');
      }
      return this.#page(round, skip, utc);
    }
    let previous: DeltaState | null = null;
    let window: { start: number; end: number } | null;
    if (deltaToken !== null) {
      previous = this.#deltaTokens.get(deltaToken) ?? null;
      if (!previous || previous.epoch !== this.#epoch || previous.calendarId !== calendarId) {
        return graphError(410, 'SyncStateNotFound', 'The sync state is not found.');
      }
      window = { start: previous.start, end: previous.end };
    } else {
      const refused = params.filter((p) => p !== 'startDateTime' && p !== 'endDateTime');
      if (refused.length > 0) {
        return graphError(400, 'ErrorInvalidUrlQueryOption', 'fake: delta takes only the window');
      }
      window = this.#window(url.searchParams);
      if (!window)
        return graphError(400, 'ErrorInvalidParameter', 'startDateTime and endDateTime required');
    }
    const current = this.#view(calendar, window.start, window.end, utc);
    const seen = new Map(current.map((e) => [e.id, e.changeKey ?? '']));
    const items: GraphEvent[] = [];
    if (!previous) {
      items.push(...current.map(deltaForm));
    } else {
      for (const event of current) {
        if (previous.seen.get(event.id) !== event.changeKey) items.push(deltaForm(event));
      }
      for (const id of previous.seen.keys()) {
        if (seen.has(id)) continue;
        items.push({ id, '@removed': { reason: this.#lookup(id) ? 'changed' : 'deleted' } });
      }
    }
    const token = this.#newId('skip');
    const round: Round = {
      items,
      offset: 0,
      pageSize: page,
      delta: { calendarId, start: window.start, end: window.end, seen, epoch: this.#epoch },
      basePath,
      epoch: this.#epoch,
    };
    this.#rounds.set(token, round);
    return this.#page(round, token, utc);
  }

  #calendarView(
    calendar: StoredCalendar,
    request: GraphCalendarFakeRequest,
    url: URL,
    page: number,
    utc: boolean,
  ): Response {
    const skip = url.searchParams.get('$skiptoken');
    if (skip !== null) {
      const round = this.#rounds.get(skip);
      if (!round) return graphError(400, 'ErrorInvalidUrlQuery', 'fake: unknown skip token');
      return this.#page(round, skip, utc);
    }
    const window = this.#window(url.searchParams);
    if (!window)
      return graphError(400, 'ErrorInvalidParameter', 'startDateTime and endDateTime required');
    const expand = url.searchParams.get('$expand');
    const items = this.#view(calendar, window.start, window.end, utc).map((e) =>
      this.#withProperties(e, expand),
    );
    const token = this.#newId('skip');
    const round: Round = {
      items,
      offset: 0,
      pageSize: page,
      delta: null,
      basePath: request.path,
      epoch: this.#epoch,
    };
    this.#rounds.set(token, round);
    return this.#page(round, token, utc);
  }

  #instances(
    masterId: string,
    request: GraphCalendarFakeRequest,
    url: URL,
    page: number,
    utc: boolean,
  ): Response {
    const skip = url.searchParams.get('$skiptoken');
    if (skip !== null) {
      const round = this.#rounds.get(skip);
      if (!round) return graphError(400, 'ErrorInvalidUrlQuery', 'fake: unknown skip token');
      return this.#page(round, skip, utc);
    }
    const found = this.#lookup(masterId);
    if (!found) return graphError(404, 'ErrorItemNotFound', 'not found');
    if (found.day !== null || !found.stored.data.recurrence) {
      return graphError(400, 'ErrorInvalidRequest', 'fake: instances of a series master only');
    }
    const window = this.#window(url.searchParams);
    if (!window)
      return graphError(400, 'ErrorInvalidParameter', 'startDateTime and endDateTime required');
    const stored = found.stored;
    const expand = url.searchParams.get('$expand');
    const items = this.#days(stored, window.end)
      .filter((day) => this.#overlaps(stored, day, window.start, window.end))
      .map((day) => this.#withProperties(this.#serve(stored, day, utc), expand));
    const token = this.#newId('skip');
    const round: Round = {
      items,
      offset: 0,
      pageSize: page,
      delta: null,
      basePath: request.path,
      epoch: this.#epoch,
    };
    this.#rounds.set(token, round);
    return this.#page(round, token, utc);
  }

  #listEvents(calendar: StoredCalendar, query: URLSearchParams, utc: boolean): Response {
    const filter = query.get('$filter');
    let items = [...calendar.events.values()];
    if (filter !== null) {
      const match =
        /^singleValueExtendedProperties\/Any\(ep: ep\/id eq '([^']+)' and ep\/value eq '([^']+)'\)$/.exec(
          filter,
        );
      if (!match) return graphError(400, 'ErrorInvalidUrlQueryFilter', 'fake: unsupported filter');
      items = items.filter((stored) =>
        (stored.data.singleValueExtendedProperties ?? []).some(
          (p) => p.id.toLowerCase() === match[1]!.toLowerCase() && p.value === match[2],
        ),
      );
    }
    const top = Number(query.get('$top') ?? 10);
    const expand = query.get('$expand');
    const select = query.get('$select');
    return json({
      value: items
        .slice(0, top)
        .map((stored) =>
          this.#selected(this.#withProperties(this.#serve(stored, null, utc), expand), select),
        ),
    });
  }

  // ---- Single events -----------------------------------------------------------------------

  #getEvent(id: string, query: URLSearchParams, utc: boolean): Response {
    const found = this.#lookup(id);
    if (!found)
      return graphError(
        404,
        'ErrorItemNotFound',
        'The specified object was not found in the store.',
      );
    const expand = query.get('$expand') ?? '';
    let event = this.#serve(found.stored, found.day, utc);
    if (found.day === null && found.stored.data.recurrence) {
      if (/\bexceptionOccurrences\b/.test(expand)) {
        event.exceptionOccurrences = [...found.stored.overrides.keys()]
          .filter((day) => this.#days(found.stored, day).includes(day))
          .map((day) => this.#serve(found.stored, day, utc));
      }
      const select = query.get('$select') ?? '';
      if (select.split(',').includes('cancelledOccurrences')) {
        event.cancelledOccurrences = [...found.stored.cancelled]
          .sort((a, b) => a - b)
          .map((day) => `OID.${found.stored.id}.${dayString(day)}`);
      }
    }
    event = this.#withProperties(event, expand);
    return json(this.#selected(event, query.get('$select')));
  }

  #create(calendar: StoredCalendar, body: unknown): Response {
    const input = (body ?? {}) as Partial<GraphEvent>;
    const problem = this.#validate(input, true);
    if (problem) return graphError(400, 'ErrorInvalidRequest', problem);
    if (input.transactionId && this.#transactionIds.has(input.transactionId)) {
      return graphError(409, 'ErrorDuplicateTransactionId', 'The transactionId was already used.');
    }
    if (
      input.isOnlineMeeting &&
      !(calendar.data.allowedOnlineMeetingProviders ?? []).includes(
        input.onlineMeetingProvider ?? 'unknown',
      )
    ) {
      return graphError(400, 'ErrorInvalidRequest', 'Online meeting provider not allowed.');
    }
    if (calendar.data.canEdit === false)
      return graphError(403, 'ErrorAccessDenied', 'Access is denied.');
    const stored = this.#store(calendar, input);
    if (input.transactionId) this.#transactionIds.add(input.transactionId);
    this.sentUpdates.push('all');
    return json(this.#serve(stored, null, true), 201);
  }

  #patch(id: string, request: GraphCalendarFakeRequest, utc: boolean): Response {
    const found = this.#lookup(id);
    if (!found) return graphError(404, 'ErrorItemNotFound', 'not found');
    const current = this.#serve(found.stored, found.day, true);
    if (this.ifMatch === 'honour' && request.ifMatch !== null) {
      if (request.ifMatch !== `W/"${current.changeKey}"`) {
        return graphError(412, 'ErrorIrresolvableConflict', 'The change key does not match.');
      }
    }
    const patch = (request.body ?? {}) as Partial<GraphEvent>;
    const problem = this.#validate(patch, false);
    if (problem) return graphError(400, 'ErrorInvalidRequest', problem);
    if (found.stored.data.isOrganizer === false) {
      const allowed = new Set([
        'isReminderOn',
        'reminderMinutesBeforeStart',
        'showAs',
        'sensitivity',
      ]);
      if (Object.keys(patch).some((key) => !allowed.has(key))) {
        return graphError(403, 'ErrorAccessDenied', 'Only the organizer can change this meeting.');
      }
    }
    if (found.day === null) {
      if (
        patch.recurrence !== undefined &&
        found.stored.data.type !== 'seriesMaster' &&
        patch.recurrence
      ) {
        found.stored.data.type = 'seriesMaster';
      }
      this.#applyMasterPatch(found.stored, patch);
    } else {
      if (patch.recurrence !== undefined) {
        return graphError(400, 'ErrorInvalidRequest', 'An occurrence has no recurrence.');
      }
      this.#override(found.stored, found.day, patch);
    }
    if ((found.stored.data.attendees ?? []).length > 0) this.sentUpdates.push('all');
    const after = this.#lookup(id);
    return json(after ? this.#serve(after.stored, after.day, utc) : current);
  }

  #delete(id: string): Response {
    const found = this.#lookup(id);
    if (!found) return graphError(404, 'ErrorItemNotFound', 'not found');
    const calendar = this.#calendar(found.stored.calendarId);
    if (calendar.data.canEdit === false)
      return graphError(403, 'ErrorAccessDenied', 'Access is denied.');
    if (found.day === null) calendar.events.delete(found.stored.id);
    else {
      found.stored.cancelled.add(found.day);
      found.stored.overrides.delete(found.day);
      found.stored.version = this.#tick();
    }
    if ((found.stored.data.attendees ?? []).length > 0 && found.stored.data.isOrganizer !== false) {
      this.sentUpdates.push('all');
    }
    return empty(204);
  }

  #respond(id: string, action: GraphRsvpRecord['action'], body: unknown): Response {
    const found = this.#lookup(id);
    if (!found) return graphError(404, 'ErrorItemNotFound', 'not found');
    if (found.stored.data.isOrganizer !== false) {
      return graphError(
        400,
        'ErrorInvalidRequest',
        "You can't respond to a meeting you organized.",
      );
    }
    const input = (body ?? {}) as { sendResponse?: unknown; comment?: unknown };
    if (input.sendResponse !== undefined && typeof input.sendResponse !== 'boolean') {
      return graphError(400, 'ErrorInvalidRequest', 'sendResponse must be a boolean');
    }
    const sendResponse = input.sendResponse !== false;
    const response: GraphResponseType =
      action === 'accept' ? 'accepted' : action === 'decline' ? 'declined' : 'tentativelyAccepted';
    const attendees =
      (found.day === null
        ? found.stored.data.attendees
        : (found.stored.overrides.get(found.day)?.patch.attendees ??
          found.stored.data.attendees)) ?? [];
    const updated = attendees.map((a) =>
      a.emailAddress?.address?.toLowerCase() === this.address.toLowerCase()
        ? { ...a, status: { response } }
        : a,
    );
    const patch: Partial<GraphEvent> = { responseStatus: { response }, attendees: updated };
    if (found.day === null) {
      Object.assign(found.stored.data, patch);
      found.stored.version = this.#tick();
    } else {
      this.#override(found.stored, found.day, patch);
    }
    this.responses.push({
      eventId: id,
      action,
      sendResponse,
      comment: typeof input.comment === 'string' ? input.comment : null,
    });
    this.sentUpdates.push(sendResponse ? 'all' : 'none');
    if (action === 'decline' && this.declineRemoves) {
      this.#declined.set(id, this.#selected(this.#serve(found.stored, found.day, true), null));
      if (found.day === null)
        this.#calendar(found.stored.calendarId).events.delete(found.stored.id);
      else {
        found.stored.cancelled.add(found.day);
        found.stored.overrides.delete(found.day);
        found.stored.version = this.#tick();
      }
    }
    return empty(202);
  }

  #cancel(id: string, body: unknown): Response {
    const found = this.#lookup(id);
    if (!found) return graphError(404, 'ErrorItemNotFound', 'not found');
    if (found.stored.data.isOrganizer === false) {
      return graphError(400, 'ErrorInvalidRequest', 'Only the organizer can cancel a meeting.');
    }
    const comment = (body as { Comment?: unknown } | undefined)?.Comment;
    if (found.day === null) this.#calendar(found.stored.calendarId).events.delete(found.stored.id);
    else {
      found.stored.cancelled.add(found.day);
      found.stored.overrides.delete(found.day);
      found.stored.version = this.#tick();
    }
    this.cancellations.push({ eventId: id, comment: typeof comment === 'string' ? comment : '' });
    this.sentUpdates.push('all');
    return empty(202);
  }

  // ---- Storage -----------------------------------------------------------------------------

  #newId(prefix: string): string {
    this.#counter += 1;
    return `${prefix}-${this.#counter.toString(36).padStart(4, '0')}`;
  }

  #tick(): number {
    this.#counter += 1;
    return this.#counter;
  }

  #calendar(id: string): StoredCalendar {
    const calendar = this.#calendars.get(id);
    if (!calendar) throw new Error('fake: unknown calendar');
    return calendar;
  }

  /** A Graph zone name as IANA (custom zones as UTC); null when unknown. */
  #zone(name: string | undefined): string | null {
    if (!name) return null;
    if (name === GRAPH_CUSTOM_ZONE) return 'UTC';
    if (isIanaZone(name)) return name;
    return FAKE_WINDOWS_ZONES[name] ?? null;
  }

  #instant(time: GraphDateTimeTimeZone): number | null {
    const wall = parseWall(time.dateTime);
    const zone = this.#zone(time.timeZone);
    if (wall === null || zone === null) return null;
    return zone === 'UTC' ? wall : instantOfWall(wall, zone);
  }

  #validate(input: Partial<GraphEvent>, create: boolean): string | null {
    for (const key of ['start', 'end'] as const) {
      const time = input[key];
      if (time === undefined) {
        if (create) return `${key} required`;
        continue;
      }
      if (parseWall(time.dateTime) === null) return `invalid ${key}.dateTime`;
      if (this.#zone(time.timeZone) === null) return `unknown time zone ${key}.timeZone`;
    }
    if (input.start && input.end) {
      const start = this.#instant(input.start)!;
      const end = this.#instant(input.end)!;
      if (end < start) return 'end before start';
      if (input.isAllDay) {
        const midnight = (t: GraphDateTimeTimeZone) => (parseWall(t.dateTime) ?? 1) % DAY === 0;
        if (!midnight(input.start) || !midnight(input.end) || end === start) {
          return 'all-day times must be midnights';
        }
      }
    }
    if (input.recurrence && !validPattern(input.recurrence)) return 'invalid recurrence';
    if (
      input.recurrence?.range.recurrenceTimeZone &&
      this.#zone(input.recurrence.range.recurrenceTimeZone) === null
    ) {
      return 'unknown recurrenceTimeZone';
    }
    return null;
  }

  #store(calendar: StoredCalendar, input: Partial<GraphEvent>): StoredEvent {
    const id = this.#newId('ev');
    const data: GraphEvent = {
      subject: '',
      body: { contentType: 'html', content: '' },
      location: { displayName: '' },
      isAllDay: false,
      isCancelled: false,
      isDraft: false,
      isOrganizer: true,
      isReminderOn: true,
      reminderMinutesBeforeStart: 15,
      sensitivity: 'normal',
      showAs: 'busy',
      responseStatus: { response: 'organizer' },
      organizer: { emailAddress: { address: this.address, name: 'User' } },
      attendees: [],
      isOnlineMeeting: false,
      onlineMeetingProvider: 'unknown',
      ...clone(input),
      id,
      type: input.recurrence ? 'seriesMaster' : 'singleInstance',
      iCalUId: `uid-${id}@fake.test`,
      originalStartTimeZone: input.start?.timeZone ?? 'UTC',
      originalEndTimeZone: input.end?.timeZone ?? 'UTC',
    };
    data.attendees = (data.attendees ?? []).map((a) => ({
      ...a,
      type: a.type ?? 'required',
      status: a.status ?? { response: 'none' },
    }));
    if (data.isOnlineMeeting && data.onlineMeetingProvider === 'teamsForBusiness') {
      data.onlineMeeting = { joinUrl: `https://teams.fake.test/l/meetup-join/${id}` };
    }
    const stored: StoredEvent = {
      id,
      calendarId: calendar.data.id,
      data,
      version: this.#tick(),
      overrides: new Map(),
      cancelled: new Set(),
    };
    calendar.events.set(id, stored);
    return stored;
  }

  #applyMasterPatch(stored: StoredEvent, patch: Partial<GraphEvent>): void {
    const next = clone(patch);
    if (next.start) stored.data.originalStartTimeZone = next.start.timeZone;
    if (next.end) stored.data.originalEndTimeZone = next.end.timeZone;
    if (next.attendees) {
      next.attendees = next.attendees.map((a) => {
        const before = (stored.data.attendees ?? []).find(
          (b) => b.emailAddress?.address?.toLowerCase() === a.emailAddress?.address?.toLowerCase(),
        );
        return {
          ...a,
          type: a.type ?? 'required',
          status: a.status ?? before?.status ?? { response: 'none' },
        };
      });
    }
    Object.assign(stored.data, next);
    if (patch.recurrence === null) {
      stored.data.type = 'singleInstance';
      stored.data.recurrence = null;
      stored.overrides.clear();
      stored.cancelled.clear();
    } else if (patch.recurrence || patch.start) {
      // Exceptions and cancellations that no longer match an occurrence are dropped.
      const last = Math.max(0, ...stored.overrides.keys(), ...stored.cancelled);
      const days = new Set(this.#days(stored, last));
      for (const day of [...stored.overrides.keys()])
        if (!days.has(day)) stored.overrides.delete(day);
      for (const day of [...stored.cancelled]) if (!days.has(day)) stored.cancelled.delete(day);
    }
    stored.data.lastModifiedDateTime = new Date(this.#now()).toISOString();
    stored.version = this.#tick();
  }

  #override(stored: StoredEvent, day: number, patch: Partial<GraphEvent>): void {
    const existing = stored.overrides.get(day);
    stored.overrides.set(day, {
      patch: { ...(existing?.patch ?? {}), ...clone(patch) },
      version: this.#tick(),
    });
  }

  /** The series' zone (IANA) and local start wall clock. */
  #seriesClock(stored: StoredEvent): { zone: string; startWall: number; duration: number } {
    const data = stored.data;
    const zone =
      this.#zone(data.recurrence?.range.recurrenceTimeZone ?? undefined) ??
      this.#zone(data.start?.timeZone) ??
      'UTC';
    const startInstant = this.#instant(data.start!)!;
    const endInstant = this.#instant(data.end!)!;
    return { zone, startWall: wallOf(startInstant, zone), duration: endInstant - startInstant };
  }

  /** Local days of a series up to `untilDay` (inclusive) or until the instant `untilMs`. */
  #days(stored: StoredEvent, until: number): number[] {
    const recurrence = stored.data.recurrence;
    if (!recurrence) return [];
    const untilDay = until > 100_000 ? Math.floor(until / DAY) + 1 : until;
    return patternDays(recurrence, untilDay, { monthEndClamp: this.monthEndClamp }).filter(
      (day) => !stored.cancelled.has(day),
    );
  }

  /** Original start instant of a series' occurrence on a local day. */
  #originalStart(stored: StoredEvent, day: number): number {
    const { zone, startWall } = this.#seriesClock(stored);
    const wall = day * DAY + (((startWall % DAY) + DAY) % DAY);
    return instantOfWall(wall, zone);
  }

  #dayOfOriginal(stored: StoredEvent, originalStartMs: number): number | null {
    const { zone } = this.#seriesClock(stored);
    const day = Math.floor(wallOf(originalStartMs, zone) / DAY);
    return this.#days(stored, day).includes(day) ? day : null;
  }

  /** Start and end instants of an instance (or of a single/master with `day` null). */
  #span(stored: StoredEvent, day: number | null): { start: number; end: number } {
    if (day === null) {
      return { start: this.#instant(stored.data.start!)!, end: this.#instant(stored.data.end!)! };
    }
    const override = stored.overrides.get(day)?.patch;
    const { duration } = this.#seriesClock(stored);
    const start = override?.start
      ? this.#instant(override.start)!
      : this.#originalStart(stored, day);
    const end = override?.end ? this.#instant(override.end)! : start + duration;
    return { start, end };
  }

  #overlaps(stored: StoredEvent, day: number | null, start: number, end: number): boolean {
    const span = this.#span(stored, day);
    return span.start < end && Math.max(span.end, span.start + 1) > start;
  }

  #lookup(id: string): { stored: StoredEvent; day: number | null } | null {
    for (const calendar of this.#calendars.values()) {
      const direct = calendar.events.get(id);
      if (direct) return { stored: direct, day: null };
    }
    const match = /^(.+)_(\d{8})$/.exec(id);
    if (!match) return null;
    for (const calendar of this.#calendars.values()) {
      const stored = calendar.events.get(match[1]!);
      if (!stored?.data.recurrence) continue;
      const day = dayNumber(
        `${match[2]!.slice(0, 4)}-${match[2]!.slice(4, 6)}-${match[2]!.slice(6)}`,
      );
      return this.#days(stored, day).includes(day) ? { stored, day } : null;
    }
    return null;
  }

  /** A time served under the UTC preference (or in its own zone without it). */
  #serveTime(
    instant: number,
    zoneName: string,
    allDay: boolean,
    utc: boolean,
  ): GraphDateTimeTimeZone {
    const seven = (wall: number) => `${formatWall(wall)}.0000000`;
    if (allDay) {
      // Stored all-day walls are local midnights; `instant` here is that wall read as UTC.
      if (!utc || this.allDayUnderUtc === 'dates') {
        return { dateTime: seven(instant), timeZone: utc ? 'UTC' : zoneName };
      }
      const zone = this.#zone(zoneName) ?? 'UTC';
      return {
        dateTime: seven(zone === 'UTC' ? instant : instantOfWall(instant, zone)),
        timeZone: 'UTC',
      };
    }
    if (utc) return { dateTime: seven(instant), timeZone: 'UTC' };
    const zone = this.#zone(zoneName) ?? 'UTC';
    return {
      dateTime: seven(zone === 'UTC' ? instant : wallOf(instant, zone)),
      timeZone: zoneName,
    };
  }

  #serve(stored: StoredEvent, day: number | null, utc: boolean): GraphEvent {
    const data = stored.data;
    const override = day === null ? undefined : stored.overrides.get(day);
    const allDay = data.isAllDay === true;
    const startZone = data.originalStartTimeZone ?? 'UTC';
    const endZone = data.originalEndTimeZone ?? startZone;
    const span = this.#span(stored, day);
    const toWallMs = (instant: number, zone: string) => {
      const iana = this.#zone(zone) ?? 'UTC';
      return iana === 'UTC' ? instant : wallOf(instant, iana);
    };
    const changeKey =
      day === null ? `ck${stored.version}` : `ck${stored.version}.${override?.version ?? 0}`;
    const event: GraphEvent = {
      ...clone(data),
      ...(override ? clone(override.patch) : {}),
      id: day === null ? stored.id : `${stored.id}_${yyyymmdd(day)}`,
      changeKey,
      '@odata.etag': `W/"${changeKey}"`,
      start: this.#serveTime(
        allDay ? toWallMs(span.start, startZone) : span.start,
        startZone,
        allDay,
        utc,
      ),
      end: this.#serveTime(allDay ? toWallMs(span.end, endZone) : span.end, endZone, allDay, utc),
    };
    delete event.singleValueExtendedProperties;
    delete event.cancelledOccurrences;
    delete event.exceptionOccurrences;
    if (day !== null) {
      event.type = override ? 'exception' : 'occurrence';
      event.seriesMasterId = stored.id;
      event.recurrence = null;
      const original = this.#originalStart(stored, day);
      event.originalStart = allDay
        ? `${dayString(day)}T00:00:00Z`
        : new Date(original).toISOString().replace('.000Z', 'Z');
      event.iCalUId = `${data.iCalUId}-${yyyymmdd(day)}`;
    } else {
      event.seriesMasterId = null;
      event.originalStart = null;
    }
    // Keep the stored properties for `$expand` (stripped above, re-added on request).
    (event as { __properties?: GraphSingleValueExtendedProperty[] }).__properties =
      data.singleValueExtendedProperties ?? [];
    return event;
  }

  #withProperties(event: GraphEvent, expand: string | null): GraphEvent {
    const carrier = event as GraphEvent & { __properties?: GraphSingleValueExtendedProperty[] };
    const properties = carrier.__properties ?? [];
    delete carrier.__properties;
    const match = /singleValueExtendedProperties\(\$filter=id eq '([^']+)'\)/.exec(expand ?? '');
    if (match) {
      const wanted = properties.filter((p) => p.id.toLowerCase() === match[1]!.toLowerCase());
      if (wanted.length > 0) event.singleValueExtendedProperties = clone(wanted);
    }
    return event;
  }

  #selected(event: GraphEvent, select: string | null): GraphEvent {
    const carrier = event as GraphEvent & { __properties?: unknown };
    delete carrier.__properties;
    if (!select) return event;
    const keep = new Set([
      'id',
      '@odata.etag',
      'singleValueExtendedProperties',
      'exceptionOccurrences',
      ...select.split(','),
    ]);
    return Object.fromEntries(Object.entries(event).filter(([key]) => keep.has(key))) as GraphEvent;
  }

  #takeFault(request: GraphCalendarFakeRequest): Fault | null {
    const label = `${request.method} ${request.path}`;
    const fault = this.#faults.find(
      (f) =>
        f.remaining > 0 &&
        (f.match === undefined ||
          (typeof f.match === 'string' ? label.includes(f.match) : f.match(request))),
    );
    if (!fault) return null;
    fault.remaining -= 1;
    return fault;
  }
}

function toGraphResponse(response: EventResponse): GraphResponseType {
  switch (response) {
    case 'accepted':
      return 'accepted';
    case 'tentative':
      return 'tentativelyAccepted';
    case 'declined':
      return 'declined';
    default:
      return 'none';
  }
}

/** Graph attendees with responses, for scenario events. */
export function graphAttendees(
  invitees: Array<{ email: string; response?: EventResponse }>,
): GraphAttendee[] {
  return invitees.map((invitee) => ({
    emailAddress: { address: invitee.email, name: invitee.email },
    type: 'required',
    status: { response: toGraphResponse(invitee.response ?? 'needsAction') },
  }));
}
