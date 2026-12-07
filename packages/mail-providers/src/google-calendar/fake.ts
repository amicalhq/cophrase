// SPDX-License-Identifier: AGPL-3.0-only

// An in-process, strict fake of the Google Calendar API v3 subset the adapter uses. Pass
// `fake.fetch` as the adapter's `fetch`; routing ignores the host.
//
// Served: GET users/me/calendarList; GET calendars/:id/events (full listing, `pageToken`,
// `syncToken`, `singleEvents`, `showDeleted`, `timeMin`/`timeMax`, `iCalUID`,
// `privateExtendedProperty`, `maxResults`); POST calendars/:id/events (insert, client-chosen
// `id`, `sendUpdates`, `conferenceDataVersion`); POST calendars/:id/events/import; GET, PATCH and
// DELETE calendars/:id/events/:eventId (also instance ids `<masterId>_<stamp>` of unmodified
// occurrences); GET calendars/:id/events/:eventId/instances (`originalStart`, `showDeleted`).
//
// Rules it enforces, as Google does:
// - Sync tokens: every page and sync-token request repeats the round's parameters (else 400);
//   `timeMin`, `timeMax`, `iCalUID`, `privateExtendedProperty` and `showDeleted=false` are
//   refused with a sync token; an expired token (`expireSyncTokens`) is 410 `fullSyncRequired`.
//   Rounds page by key, so an event changed mid-round shows up in the next incremental round.
//   Pages of an incremental round must repeat its sync token beside the page token (as Google's
//   incremental-sync sample does; a pending live check), and a full round's pages must not.
// - Deleted events stay as `status: cancelled` tombstones (listed with `showDeleted`, returned by
//   `events.get`); deleting again is 410 `deleted`, an unknown id 404.
// - Inserting an existing id (also a deleted one) is 409 `duplicate`; ids must match `[a-v0-9]{5,1024}`.
// - `If-Match` with a stale etag is 412 `conditionNotMet`.
// - A `freeBusyReader` calendar lists and gets events with times, status and transparency only
//   (busy blocks); writes on it or a `reader` calendar are 403 `requiredAccessLevel`. A non-organizer
//   copy without `guestsCanModify` takes only reminders and the attendee list with nothing but
//   the self entry's response and comment changed; anything else is 403
//   `forbiddenForNonOrganizer`. `attendees` in a PATCH replaces the whole array (a short list
//   removes attendees), unless `attendeesOmitted: true`, which merges the given entries by address
//   and leaves the rest. A response does not raise `sequence`.
// - Fields outside `GOOGLE_PATCHABLE_FIELDS` for the event's `eventType` are 400
//   `eventTypeRestriction` (a fake-chosen reason; the live reason is recorded in PROGRESS).
// - Editing an unmodified occurrence creates its exception; deleting one creates a cancelled
//   exception. Changing a master's recurrence or start cancels exceptions that no longer match
//   an occurrence; deleting a master cancels its exceptions.
// - A recurring timed event needs a `timeZone`; unknown recurrence lines are 400.
// - Meet: with `conferenceDataVersion=1`, a `createRequest` on a calendar whose
//   `allowedConferenceSolutionTypes` lack the type is 400; otherwise it is stored `pending` until
//   `completeConferences()` (or `conferenceReadsToSuccess` reads of the event).
// - Every write's `sendUpdates` is recorded (`sentUpdates`), defaulting to `none`.
// - `events.import` updates the event with the same `iCalUID` or duplicates it
//   (`setImportBehaviour`; which one Google does is a pending live check).
// - Throttling: `throttleNext` (429 with Retry-After), `injectFault` (any status and reason,
//   e.g. 403 `quotaExceeded`), and an optional per-minute quota answering 403
//   `rateLimitExceeded`.
import { GOOGLE_PATCHABLE_FIELDS, isValidGoogleEventId, type PatchField } from './mapping.ts';
import { expandSeries, validRecurrence } from './fake-recurrence.ts';
import { THROTTLE_REASONS } from './http.ts';
import { GoogleChannelsFake } from '../push/fakes.ts';
import type {
  GoogleAttendee,
  GoogleCalendarListEntry,
  GoogleEvent,
  GoogleEventTime,
} from './types.ts';
import type { CalendarAccessRole, CalendarEventType } from '@cophrase/contracts';

export const FAKE_CALENDAR_ACCESS_TOKEN = 'fake-google-calendar-access-token';

export interface GoogleCalendarFakeOptions {
  /** The account's address, also the primary calendar's id. */
  address?: string;
  /** The bearer token the fake accepts; `null` accepts any. */
  accessToken?: string | null;
  /** Largest page served, whatever `maxResults` asks (Google's own cap is 2500). */
  pageSize?: number;
  /** Requests per minute per user; over it, 403 `rateLimitExceeded` (domain `usageLimits`). */
  quota?: { perMinute: number };
  /** Pending Meet conferences succeed after this many reads of the event; off by default. */
  conferenceReadsToSuccess?: number;
  now?: () => number;
}

export interface CalendarFakeRequest {
  method: string;
  /** Below `/calendar/v3/`, ids decoded. */
  path: string;
  query: URLSearchParams;
  ifMatch: string | null;
  body?: unknown;
}

export interface CalendarFaultSpec {
  /** HTTP status; 0 rejects the fetch like a network failure. */
  status: number;
  times?: number;
  reason?: string;
  retryAfterSeconds?: number;
  /** Which requests: a substring of `METHOD path`, or a predicate. All when omitted. */
  match?: string | ((request: CalendarFakeRequest) => boolean);
  /** The request takes effect and only the response is lost. */
  after?: boolean;
}

export interface SentUpdate {
  endpoint: 'insert' | 'patch' | 'delete' | 'import';
  eventId: string;
  value: 'all' | 'externalOnly' | 'none';
  /** For a patch that changed only the self attendee's response (an RSVP). */
  rsvp?: boolean;
}

interface StoredCalendar {
  entry: GoogleCalendarListEntry;
  events: Map<string, StoredEvent>;
}

interface StoredEvent {
  data: GoogleEvent;
  seq: number;
  /** A deleted single or master (a cancelled exception keeps `deleted` false). */
  deleted: boolean;
  conferenceReads: number;
}

interface Fault extends CalendarFaultSpec {
  remaining: number;
}

interface ListState {
  calendarId: string;
  /** -1 for a full listing; else the sync token's sequence. */
  since: number;
  /** Events changed after this belong to the next round. */
  snapshot: number;
  /** Key paging: the last id served. */
  after: string;
  epoch: number;
  params: string;
}

const DAY = 86_400_000;
const PATCH_KEYS: Record<string, PatchField> = {
  summary: 'summary',
  location: 'location',
  description: 'description',
  start: 'start',
  end: 'end',
  recurrence: 'recurrence',
  attendees: 'attendees',
  reminders: 'reminders',
  visibility: 'visibility',
  transparency: 'transparency',
};
/** Parameters a sync token or page token must repeat. */
const ROUND_PARAMS = ['singleEvents', 'showDeleted', 'maxResults', 'timeMin', 'timeMax', 'iCalUID'];
const SYNC_FORBIDDEN = [
  'timeMin',
  'timeMax',
  'iCalUID',
  'privateExtendedProperty',
  'q',
  'orderBy',
  'updatedMin',
];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function googleError(
  status: number,
  reason: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  const domain = THROTTLE_REASONS.has(reason) ? 'usageLimits' : 'global';
  return new Response(
    JSON.stringify({ error: { code: status, message, errors: [{ domain, reason, message }] } }),
    { status, headers: { 'content-type': 'application/json', ...headers } },
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Start/end ms of a Google time; a zone-less local dateTime is read as UTC. */
export function timeMs(time: GoogleEventTime | undefined | null): number | null {
  if (!time) return null;
  if (time.date) return Date.parse(`${time.date}T00:00:00Z`);
  if (time.dateTime) {
    const hasOffset = /([zZ]|[+-]\d{2}:?\d{2})$/.test(time.dateTime);
    const ms = Date.parse(hasOffset ? time.dateTime : `${time.dateTime}Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function stampOf(ms: number, isDate: boolean): string {
  const iso = new Date(ms).toISOString();
  const date = iso.slice(0, 10).replace(/-/g, '');
  return isDate ? date : `${date}T${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

function timeAt(ms: number, like: GoogleEventTime): GoogleEventTime {
  if (like.date) return { date: new Date(ms).toISOString().slice(0, 10) };
  return {
    dateTime: new Date(ms).toISOString().replace('.000Z', 'Z'),
    ...(like.timeZone ? { timeZone: like.timeZone } : {}),
  };
}

function encodeToken(state: ListState): string {
  return Buffer.from(JSON.stringify(state)).toString('base64url');
}

function decodeToken(token: string): ListState | null {
  try {
    const state = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as ListState;
    return typeof state.calendarId === 'string' && typeof state.since === 'number' ? state : null;
  } catch {
    return null;
  }
}

export class GoogleCalendarFake {
  readonly address: string;
  readonly requests: CalendarFakeRequest[] = [];
  readonly fetch: typeof globalThis.fetch;
  /**
   * `events.watch` channels and `channels.stop`. Set `push.deliver` to receive notifications;
   * `push.emit(calendarId)` announces a change.
   */
  readonly push: GoogleChannelsFake;
  /** Every write's `sendUpdates`, in order. */
  readonly sentUpdates: SentUpdate[] = [];
  /** Requests answered 429/403 for throttling. */
  throttled = 0;

  readonly #options: GoogleCalendarFakeOptions;
  #accessToken: string | null;
  #calendars = new Map<string, StoredCalendar>();
  #seq = 1;
  #epoch = 1;
  #nextId = 0;
  #nextCalendar = 0;
  #faults: Fault[] = [];
  #quotaLog: number[] = [];
  #importBehaviour: 'update' | 'duplicate' = 'update';

  constructor(options: GoogleCalendarFakeOptions = {}) {
    this.#options = options;
    this.address = options.address ?? 'user@cophrase.test';
    this.#accessToken =
      options.accessToken === undefined ? FAKE_CALENDAR_ACCESS_TOKEN : options.accessToken;
    this.fetch = (input, init) => this.handle(new Request(input, init));
    this.push = new GoogleChannelsFake({
      accessToken: () => this.#accessToken,
      hasCalendar: (calendarId) => this.#calendars.has(calendarId),
      ...(options.now ? { now: options.now } : {}),
    });
    this.reset();
  }

  // ---- Scenario controls (behind the adapter's back) -------------------------------------

  /** Leaves only an empty primary calendar; clears faults, logs and expired tokens. */
  reset(): void {
    this.#calendars.clear();
    this.#calendars.set(this.address, {
      entry: {
        id: this.address,
        summary: this.address,
        backgroundColor: '#9fe1e7',
        timeZone: 'UTC',
        accessRole: 'owner',
        primary: true,
        conferenceProperties: { allowedConferenceSolutionTypes: ['hangoutsMeet'] },
        defaultReminders: [{ method: 'popup', minutes: 10 }],
      },
      events: new Map(),
    });
    this.#faults = [];
    this.#quotaLog = [];
    this.requests.length = 0;
    this.sentUpdates.length = 0;
    this.throttled = 0;
    this.#importBehaviour = 'update';
    this.#epoch += 1;
  }

  setAccessToken(token: string | null): void {
    this.#accessToken = token;
  }

  addCalendar(input: {
    name: string;
    accessRole?: CalendarAccessRole;
    timeZone?: string;
    /** Default `['hangoutsMeet']`; `[]` for a calendar without Meet. */
    conferenceSolutionTypes?: string[];
    hidden?: boolean;
  }): string {
    this.#nextCalendar += 1;
    const id = `c${String(this.#nextCalendar).padStart(4, '0')}@group.calendar.google.com`;
    this.#calendars.set(id, {
      entry: {
        id,
        summary: input.name,
        backgroundColor: '#7bd148',
        timeZone: input.timeZone ?? 'UTC',
        accessRole: input.accessRole ?? 'owner',
        conferenceProperties: {
          allowedConferenceSolutionTypes: input.conferenceSolutionTypes ?? ['hangoutsMeet'],
        },
        defaultReminders: [],
        ...(input.hidden ? { hidden: true } : {}),
      },
      events: new Map(),
    });
    return id;
  }

  /** Adds an event as another client would (no access checks); returns its id. */
  addEvent(calendarId: string, body: Partial<GoogleEvent>): string {
    const calendar = this.#calendar(calendarId);
    if (!calendar) throw new Error(`No calendar ${calendarId}`);
    const created = this.#create(calendar, body, { conference: true });
    if (created instanceof Response) throw new Error(`Invalid event (${created.status})`);
    return created.data.id;
  }

  /** Changes an event as another client would (PATCH semantics, no checks). */
  updateEvent(calendarId: string, eventId: string, patch: Partial<GoogleEvent>): void {
    const calendar = this.#require(calendarId);
    const stored = this.#resolve(calendar, eventId, { materialize: true });
    if (!stored || this.#gone(stored)) throw new Error(`No event ${eventId}`);
    const result = this.#applyPatch(calendar, stored, patch);
    if (result) throw new Error(`Invalid patch (${result.status})`);
  }

  deleteEvent(calendarId: string, eventId: string): void {
    const calendar = this.#require(calendarId);
    const stored = this.#resolve(calendar, eventId, { materialize: true });
    if (!stored || this.#gone(stored)) throw new Error(`No event ${eventId}`);
    this.#delete(calendar, stored);
  }

  /** Edits one occurrence (creating its exception); returns the exception's id. */
  editOccurrence(
    calendarId: string,
    masterId: string,
    originalStartMs: number,
    patch: Partial<GoogleEvent>,
  ): string {
    const id = this.#instanceId(calendarId, masterId, originalStartMs);
    this.updateEvent(calendarId, id, patch);
    return id;
  }

  cancelOccurrence(calendarId: string, masterId: string, originalStartMs: number): void {
    this.deleteEvent(calendarId, this.#instanceId(calendarId, masterId, originalStartMs));
  }

  /** Every outstanding sync and page token answers 410 `fullSyncRequired`. */
  expireSyncTokens(): void {
    this.#epoch += 1;
  }

  injectFault(spec: CalendarFaultSpec): void {
    this.#faults.push({ ...spec, remaining: spec.times ?? 1 });
  }

  /** The next `count` requests answer 429 with this Retry-After. */
  throttleNext(count: number, retryAfterMs: number): void {
    this.injectFault({
      status: 429,
      reason: 'rateLimitExceeded',
      times: count,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    });
  }

  /** The next write takes effect, but its response is lost (the fetch rejects). */
  loseNextResponse(): void {
    this.injectFault({ status: 0, after: true, match: (request) => request.method !== 'GET' });
  }

  /** Pending Meet conferences get their link. */
  completeConferences(): void {
    for (const calendar of this.#calendars.values()) {
      for (const stored of calendar.events.values()) {
        if (stored.data.conferenceData?.createRequest?.status?.statusCode === 'pending') {
          this.#succeedConference(stored);
        }
      }
    }
  }

  setImportBehaviour(behaviour: 'update' | 'duplicate'): void {
    this.#importBehaviour = behaviour;
  }

  /** Sets an event's `eventType` and `guestsCanModify` as Google would have created it. */
  setEventProperties(
    calendarId: string,
    eventId: string,
    properties: { eventType?: CalendarEventType; guestsCanModify?: boolean },
  ): void {
    const stored = this.#require(calendarId).events.get(eventId);
    if (!stored) throw new Error(`No event ${eventId}`);
    Object.assign(stored.data, properties);
    this.#touch(stored);
  }

  /** The provider's view of a live event (null when deleted or cancelled). */
  event(calendarId: string, eventId: string): GoogleEvent | null {
    const calendar = this.#calendar(calendarId);
    if (!calendar) return null;
    const stored = this.#resolve(calendar, eventId, { materialize: false });
    return stored && !this.#gone(stored) ? clone(stored.data) : null;
  }

  /** Live events of a calendar, stored rows only (masters, singles, exceptions). */
  events(calendarId: string): GoogleEvent[] {
    return [...this.#require(calendarId).events.values()]
      .filter((stored) => !this.#gone(stored))
      .map((stored) => clone(stored.data));
  }

  // ---- HTTP ------------------------------------------------------------------------------

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = /\/calendar\/v3\/(.*)$/.exec(url.pathname);
    const rawPath = match?.[1] ?? url.pathname.replace(/^\//, '');
    const segments = rawPath.split('/').map((segment) => decodeURIComponent(segment));
    const text = request.method === 'GET' ? '' : await request.text();
    let body: unknown;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return googleError(400, 'parseError', 'Parse Error');
      }
    }
    const entry: CalendarFakeRequest = {
      method: request.method,
      path: segments.join('/'),
      query: url.searchParams,
      ifMatch: request.headers.get('if-match'),
      ...(body !== undefined ? { body } : {}),
    };
    this.requests.push(entry);
    if (this.requests.length > 5000) this.requests.shift();
    if (this.push.handles(request.method, segments)) {
      return this.push.handle(segments, body, request.headers.get('authorization'));
    }

    const auth = request.headers.get('authorization');
    if (this.#accessToken !== null && auth !== `Bearer ${this.#accessToken}`) {
      return googleError(401, 'authError', 'Invalid Credentials');
    }

    const fault = this.#takeFault(entry);
    if (fault?.after) {
      this.#route(entry, segments);
      throw new TypeError('fetch failed');
    }
    if (fault) {
      if (fault.status === 0) throw new TypeError('fetch failed');
      if (fault.status === 429 || fault.status === 403) this.throttled += 1;
      return googleError(
        fault.status,
        fault.reason ?? 'backendError',
        'Injected fault',
        fault.retryAfterSeconds !== undefined
          ? { 'retry-after': String(fault.retryAfterSeconds) }
          : {},
      );
    }
    if (this.#options.quota) {
      const now = this.#now();
      this.#quotaLog = this.#quotaLog.filter((at) => at > now - 60_000);
      if (this.#quotaLog.length >= this.#options.quota.perMinute) {
        this.throttled += 1;
        return googleError(403, 'rateLimitExceeded', 'Rate Limit Exceeded');
      }
      this.#quotaLog.push(now);
    }
    return this.#route(entry, segments);
  }

  #route(request: CalendarFakeRequest, segments: string[]): Response {
    const { method } = request;
    if (segments[0] === 'users' && segments[1] === 'me' && segments[2] === 'calendarList') {
      if (method === 'GET' && segments.length === 3) return this.#calendarList(request.query);
      return googleError(404, 'notFound', 'Not Found');
    }
    if (segments[0] === 'calendars' && segments.length <= 2) {
      return this.#calendarResource(request, segments[1]);
    }
    if (segments[0] !== 'calendars' || segments[2] !== 'events' || !segments[1]) {
      return googleError(404, 'notFound', 'Not Found');
    }
    const calendar = this.#calendar(segments[1]);
    if (!calendar) return googleError(404, 'notFound', 'Not Found');
    const eventId = segments[3];
    if (eventId === undefined) {
      if (method === 'GET') return this.#list(calendar, request.query);
      if (method === 'POST') return this.#insert(calendar, request);
      return googleError(405, 'methodNotAllowed', 'Method Not Allowed');
    }
    if (eventId === 'import' && segments.length === 4 && method === 'POST') {
      return this.#import(calendar, request);
    }
    if (segments[4] === 'instances' && method === 'GET') {
      return this.#instances(calendar, eventId, request.query);
    }
    if (segments.length !== 4) return googleError(404, 'notFound', 'Not Found');
    if (method === 'GET') return this.#get(calendar, eventId);
    if (method === 'PATCH') return this.#patch(calendar, eventId, request);
    if (method === 'DELETE') return this.#deleteRequest(calendar, eventId, request);
    return googleError(405, 'methodNotAllowed', 'Method Not Allowed');
  }

  /** `calendars.insert`, `calendars.get`, `calendars.patch` and `calendars.delete`. */
  #calendarResource(request: CalendarFakeRequest, id: string | undefined): Response {
    const body = (request.body ?? {}) as { summary?: unknown };
    if (id === undefined) {
      if (request.method !== 'POST') return googleError(405, 'methodNotAllowed', 'Not allowed');
      if (typeof body.summary !== 'string' || body.summary.trim() === '') {
        return googleError(400, 'required', 'Missing title.');
      }
      const created = this.addCalendar({ name: body.summary, conferenceSolutionTypes: [] });
      return json(this.#calendarJson(this.#calendars.get(created)!));
    }
    const calendar = this.#calendar(id);
    if (!calendar) return googleError(404, 'notFound', 'Not Found');
    if (request.method === 'GET') return json(this.#calendarJson(calendar));
    if (calendar.entry.accessRole !== 'owner') {
      return googleError(403, 'forbidden', 'Forbidden');
    }
    if (request.method === 'PATCH') {
      if (typeof body.summary === 'string') {
        if (body.summary.trim() === '') return googleError(400, 'required', 'Missing title.');
        calendar.entry.summary = body.summary;
      }
      return json(this.#calendarJson(calendar));
    }
    if (request.method === 'DELETE') {
      // The primary calendar can only be cleared (`calendars.clear`), never deleted.
      if (calendar.entry.primary) return googleError(400, 'cannotDeletePrimaryCalendar', 'Bad');
      this.#calendars.delete(calendar.entry.id);
      return new Response(null, { status: 204 });
    }
    return googleError(405, 'methodNotAllowed', 'Not allowed');
  }

  #calendarJson(calendar: StoredCalendar): unknown {
    return {
      kind: 'calendar#calendar',
      id: calendar.entry.id,
      summary: calendar.entry.summary,
      timeZone: calendar.entry.timeZone,
    };
  }

  /** The calendar's name as stored, or null when it does not exist (tests). */
  calendarName(id: string): string | null {
    return this.#calendars.get(id)?.entry.summary ?? null;
  }

  #calendarList(query: URLSearchParams): Response {
    const showHidden = query.get('showHidden') === 'true';
    const items = [...this.#calendars.values()]
      .map((calendar) => calendar.entry)
      .filter((entry) => showHidden || !entry.hidden)
      .map((entry) => clone(entry));
    const max = Math.min(250, Number(query.get('maxResults') ?? 100) || 100);
    const offset = Number(query.get('pageToken') ?? 0) || 0;
    const page = items.slice(offset, offset + max);
    return json({
      kind: 'calendar#calendarList',
      items: page,
      ...(offset + max < items.length ? { nextPageToken: String(offset + max) } : {}),
    });
  }

  #roundParams(query: URLSearchParams): string {
    return ROUND_PARAMS.map((key) => `${key}=${query.get(key) ?? ''}`).join('&');
  }

  /** A `freeBusyReader` sees when, not what (the live answer is a pending check). */
  #visible(calendar: StoredCalendar, event: GoogleEvent): GoogleEvent {
    if (calendar.entry.accessRole !== 'freeBusyReader') return event;
    const busy: GoogleEvent = { id: event.id };
    for (const key of [
      'etag',
      'status',
      'start',
      'end',
      'transparency',
      'recurrence',
      'recurringEventId',
      'originalStartTime',
    ] as const) {
      if (event[key] !== undefined) (busy as unknown as Record<string, unknown>)[key] = event[key];
    }
    return busy;
  }

  #list(calendar: StoredCalendar, query: URLSearchParams): Response {
    const pageToken = query.get('pageToken');
    const syncToken = query.get('syncToken');
    const params = this.#roundParams(query);
    let state: ListState;
    if (pageToken) {
      const decoded = decodeToken(pageToken);
      if (!decoded || decoded.calendarId !== calendar.entry.id) {
        return googleError(400, 'invalid', 'Invalid page token');
      }
      if (decoded.epoch !== this.#epoch)
        return googleError(410, 'fullSyncRequired', 'Sync token is no longer valid');
      if (decoded.params !== params)
        return googleError(400, 'invalid', 'Parameters differ from the first page');
      // Pages of an incremental round repeat its sync token; a full round's pages have none.
      if (decoded.since >= 0 !== (syncToken !== null)) {
        return googleError(400, 'invalid', 'Page token and sync token do not belong together');
      }
      if (syncToken !== null && decodeToken(syncToken)?.since !== decoded.since) {
        return googleError(400, 'invalid', 'Page token belongs to another sync token');
      }
      state = decoded;
    } else if (syncToken) {
      if (SYNC_FORBIDDEN.some((key) => query.has(key))) {
        return googleError(400, 'invalid', 'Parameter not allowed with a sync token');
      }
      if (query.get('showDeleted') === 'false') {
        return googleError(400, 'invalid', 'showDeleted cannot be false with a sync token');
      }
      const decoded = decodeToken(syncToken);
      if (!decoded || decoded.calendarId !== calendar.entry.id) {
        return googleError(400, 'invalid', 'Invalid sync token');
      }
      if (decoded.epoch !== this.#epoch)
        return googleError(410, 'fullSyncRequired', 'Sync token is no longer valid');
      if (decoded.params !== params)
        return googleError(400, 'invalid', 'Parameters differ from the full listing');
      state = { ...decoded, snapshot: this.#seq, after: '' };
    } else {
      state = {
        calendarId: calendar.entry.id,
        since: -1,
        snapshot: this.#seq,
        after: '',
        epoch: this.#epoch,
        params,
      };
    }
    const singleEvents = query.get('singleEvents') === 'true';
    const showDeleted = query.get('showDeleted') === 'true' || state.since >= 0;
    const max = Math.min(
      2500,
      this.#options.pageSize ?? 2500,
      Number(query.get('maxResults') ?? 250) || 250,
    );
    const timeMin = query.has('timeMin') ? Date.parse(query.get('timeMin')!) : null;
    const timeMax = query.has('timeMax') ? Date.parse(query.get('timeMax')!) : null;
    const iCalUID = query.get('iCalUID');
    const properties = query.getAll('privateExtendedProperty').map((pair) => {
      const eq = pair.indexOf('=');
      return [pair.slice(0, eq), pair.slice(eq + 1)] as const;
    });

    // `source` is the stored event, so filters also match minimal tombstones.
    let rows: Array<{ key: string; event: GoogleEvent; source: GoogleEvent }>;
    if (singleEvents) {
      if (state.since >= 0)
        return googleError(400, 'invalid', 'The fake lists expanded events in full only');
      rows = this.#expanded(calendar, timeMin, timeMax, showDeleted).map((event) => ({
        key: `${String(timeMs(event.start) ?? 0).padStart(16, '0')}|${event.id}`,
        event,
        source: event,
      }));
    } else {
      rows = [...calendar.events.values()]
        .filter((stored) => stored.seq > state.since && stored.seq <= state.snapshot)
        .filter((stored) => showDeleted || !this.#gone(stored))
        .filter((stored) => {
          if (timeMin === null && timeMax === null) return true;
          const start = timeMs(stored.data.start) ?? 0;
          const end = timeMs(stored.data.end) ?? start;
          const lastEnd = stored.data.recurrence?.length ? Number.POSITIVE_INFINITY : end;
          return (timeMin === null || lastEnd > timeMin) && (timeMax === null || start < timeMax);
        })
        .map((stored) => ({
          key: stored.data.id,
          event: this.#output(stored),
          source: stored.data,
        }));
    }
    rows = rows
      .filter(({ source }) => !iCalUID || source.iCalUID === iCalUID)
      .filter(({ source }) =>
        properties.every(([key, value]) => source.extendedProperties?.private?.[key] === value),
      )
      .filter(({ key }) => key > state.after)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const page = rows.slice(0, max);
    const more = rows.length > max;
    const filtered =
      timeMin !== null || timeMax !== null || iCalUID !== null || properties.length > 0;
    const last = page.at(-1)?.key ?? state.after;
    return json({
      kind: 'calendar#events',
      timeZone: calendar.entry.timeZone,
      items: page.map((row) => this.#visible(calendar, row.event)),
      ...(more ? { nextPageToken: encodeToken({ ...state, after: last }) } : {}),
      ...(!more && !filtered && !singleEvents
        ? { nextSyncToken: encodeToken({ ...state, since: state.snapshot, after: '' }) }
        : {}),
    });
  }

  /** Instances (`singleEvents=true`) overlapping a range. */
  #expanded(
    calendar: StoredCalendar,
    timeMin: number | null,
    timeMax: number | null,
    showDeleted: boolean,
  ): GoogleEvent[] {
    const overlaps = (event: GoogleEvent) => {
      const start = timeMs(event.start) ?? timeMs(event.originalStartTime) ?? 0;
      const end = timeMs(event.end) ?? start;
      return (timeMin === null || end > timeMin) && (timeMax === null || start < timeMax);
    };
    const out: GoogleEvent[] = [];
    for (const stored of calendar.events.values()) {
      const { data } = stored;
      if (stored.deleted) {
        if (showDeleted) out.push(this.#output(stored));
        continue;
      }
      if (data.recurrence?.length) {
        const limit = timeMax ?? (timeMs(data.start) ?? 0) + 3650 * DAY;
        for (const occurrence of this.#occurrences(stored, limit)) {
          const id = `${data.id}_${stampOf(occurrence, Boolean(data.start?.date))}`;
          if (calendar.events.has(id)) continue; // the exception is listed on its own
          const instance = this.#virtual(stored, occurrence);
          if (overlaps(instance)) out.push(instance);
        }
        continue;
      }
      if (data.status === 'cancelled') {
        if (showDeleted) out.push(this.#output(stored));
        continue;
      }
      if (overlaps(data)) out.push(clone(data));
    }
    return out;
  }

  #get(calendar: StoredCalendar, eventId: string): Response {
    const stored = this.#resolve(calendar, eventId, { materialize: false });
    if (!stored) return googleError(404, 'notFound', 'Not Found');
    const conference = stored.data.conferenceData?.createRequest?.status?.statusCode;
    const after = this.#options.conferenceReadsToSuccess;
    if (conference === 'pending' && after !== undefined && calendar.events.has(stored.data.id)) {
      stored.conferenceReads += 1;
      if (stored.conferenceReads >= after) this.#succeedConference(stored);
    }
    return json(this.#visible(calendar, this.#output(stored)));
  }

  #instances(calendar: StoredCalendar, eventId: string, query: URLSearchParams): Response {
    const master = calendar.events.get(eventId);
    if (!master || master.deleted) return googleError(404, 'notFound', 'Not Found');
    if (!master.data.recurrence?.length) return json({ kind: 'calendar#events', items: [] });
    const showDeleted = query.get('showDeleted') === 'true';
    const originalStart = query.get('originalStart');
    const target = originalStart
      ? timeMs(originalStart.length === 10 ? { date: originalStart } : { dateTime: originalStart })
      : null;
    const isDate = Boolean(master.data.start?.date);
    const limit = target ?? (timeMs(master.data.start) ?? 0) + 3650 * DAY;
    const items: GoogleEvent[] = [];
    for (const occurrence of this.#occurrences(master, limit)) {
      if (target !== null && occurrence !== target) continue;
      const id = `${eventId}_${stampOf(occurrence, isDate)}`;
      const exception = calendar.events.get(id);
      if (exception) {
        if (exception.data.status !== 'cancelled' || showDeleted)
          items.push(this.#output(exception));
      } else items.push(this.#virtual(master, occurrence));
    }
    const max = Math.min(2500, Number(query.get('maxResults') ?? 250) || 250);
    return json({ kind: 'calendar#events', items: items.slice(0, max) });
  }

  #insert(calendar: StoredCalendar, request: CalendarFakeRequest): Response {
    if (!this.#writable(calendar))
      return googleError(403, 'requiredAccessLevel', 'Not enough permissions');
    const body = (request.body ?? {}) as Partial<GoogleEvent>;
    const created = this.#create(calendar, body, {
      conference: request.query.get('conferenceDataVersion') === '1',
    });
    if (created instanceof Response) return created;
    this.#recordSend('insert', created.data.id, request.query);
    return json(created.data);
  }

  #import(calendar: StoredCalendar, request: CalendarFakeRequest): Response {
    if (!this.#writable(calendar))
      return googleError(403, 'requiredAccessLevel', 'Not enough permissions');
    const body = clone((request.body ?? {}) as Partial<GoogleEvent>);
    if (!body.iCalUID) return googleError(400, 'required', 'Missing iCalUID');
    delete body.id;
    if (this.#importBehaviour === 'update') {
      const existing = [...calendar.events.values()].find(
        (stored) =>
          !this.#gone(stored) &&
          !stored.data.recurringEventId &&
          stored.data.iCalUID === body.iCalUID,
      );
      if (existing) {
        const error = this.#applyPatch(calendar, existing, body);
        if (error) return error;
        this.#recordSend('import', existing.data.id, request.query);
        return json(existing.data);
      }
    }
    const created = this.#create(calendar, body, { conference: false, keepUid: true });
    if (created instanceof Response) return created;
    this.#recordSend('import', created.data.id, request.query);
    return json(created.data);
  }

  #patch(calendar: StoredCalendar, eventId: string, request: CalendarFakeRequest): Response {
    const stored = this.#resolve(calendar, eventId, { materialize: false });
    if (!stored) return googleError(404, 'notFound', 'Not Found');
    if (this.#gone(stored)) return googleError(410, 'deleted', 'Resource has been deleted');
    if (request.ifMatch !== null && request.ifMatch !== stored.data.etag) {
      return googleError(412, 'conditionNotMet', 'Precondition Failed');
    }
    if (!this.#writable(calendar))
      return googleError(403, 'requiredAccessLevel', 'Not enough permissions');
    const patch = clone((request.body ?? {}) as Partial<GoogleEvent>);
    if (request.query.get('conferenceDataVersion') !== '1') delete patch.conferenceData;
    // `attendeesOmitted`: the given entries are merged into the stored list by address and every
    // other attendee is left as it is. Without it, `attendees` replaces the whole list, so a short
    // list removes attendees (refused below for a non-organizer).
    const omitted = patch.attendeesOmitted === true;
    delete patch.attendeesOmitted;
    if (omitted && patch.attendees) {
      const key = (email: string | undefined) => (email ?? '').toLowerCase();
      const given = new Map(patch.attendees.map((attendee) => [key(attendee.email), attendee]));
      const merged = (stored.data.attendees ?? []).map((attendee) => {
        const change = given.get(key(attendee.email));
        given.delete(key(attendee.email));
        return change ? { ...attendee, ...change, email: attendee.email } : attendee;
      });
      patch.attendees = [...merged, ...given.values()];
    }
    const fields = Object.keys(patch)
      .map((key) => PATCH_KEYS[key])
      .filter((field): field is PatchField => field !== undefined);

    const type = (stored.data.eventType ?? 'default') as CalendarEventType;
    const allowed = GOOGLE_PATCHABLE_FIELDS[type] ?? 'all';
    if (allowed !== 'all' && fields.some((field) => !allowed.has(field))) {
      return googleError(
        400,
        'eventTypeRestriction',
        'This field cannot be changed for this event type',
      );
    }
    const organizer = stored.data.organizer?.self === true || !stored.data.organizer;
    let rsvp = false;
    if (!organizer && !stored.data.guestsCanModify) {
      const onlyGuestFields = Object.keys(patch).every(
        (key) => key === 'attendees' || key === 'reminders',
      );
      const guestChange =
        patch.attendees === undefined ||
        this.#selfOnlyChange(calendar, stored.data.attendees ?? [], patch.attendees);
      if (!onlyGuestFields || !guestChange) {
        return googleError(
          403,
          'forbiddenForNonOrganizer',
          'Only the organizer can change this event',
        );
      }
      rsvp = patch.attendees !== undefined;
    } else if (omitted && Object.keys(patch).every((k) => k === 'attendees')) {
      rsvp = this.#selfOnlyChange(calendar, stored.data.attendees ?? [], patch.attendees ?? []);
    }
    const target = this.#resolve(calendar, eventId, { materialize: true })!;
    // A response is not a new version of the event: Google keeps `sequence`.
    const error = this.#applyPatch(calendar, target, patch, { bumpSequence: !rsvp });
    if (error) return error;
    this.#recordSend('patch', target.data.id, request.query, rsvp);
    return json(target.data);
  }

  #deleteRequest(
    calendar: StoredCalendar,
    eventId: string,
    request: CalendarFakeRequest,
  ): Response {
    const existing = this.#resolve(calendar, eventId, { materialize: false });
    if (!existing) return googleError(404, 'notFound', 'Not Found');
    if (this.#gone(existing)) return googleError(410, 'deleted', 'Resource has been deleted');
    if (!this.#writable(calendar))
      return googleError(403, 'requiredAccessLevel', 'Not enough permissions');
    if (request.ifMatch !== null && request.ifMatch !== existing.data.etag) {
      return googleError(412, 'conditionNotMet', 'Precondition Failed');
    }
    const stored = this.#resolve(calendar, eventId, { materialize: true })!;
    this.#delete(calendar, stored);
    this.#recordSend('delete', stored.data.id, request.query);
    return new Response(null, { status: 204 });
  }

  // ---- State helpers ---------------------------------------------------------------------

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #calendar(id: string): StoredCalendar | undefined {
    return this.#calendars.get(id === 'primary' ? this.address : id);
  }

  #require(id: string): StoredCalendar {
    const calendar = this.#calendar(id);
    if (!calendar) throw new Error(`No calendar ${id}`);
    return calendar;
  }

  #writable(calendar: StoredCalendar): boolean {
    return calendar.entry.accessRole === 'owner' || calendar.entry.accessRole === 'writer';
  }

  #gone(stored: StoredEvent): boolean {
    return stored.deleted || stored.data.status === 'cancelled';
  }

  #touch(stored: StoredEvent): void {
    this.#seq += 1;
    stored.seq = this.#seq;
    stored.data.etag = `"${3_000_000_000_000_000 + this.#seq}"`;
    stored.data.updated = new Date(this.#now()).toISOString();
  }

  #isSelf(calendar: StoredCalendar, email: string | undefined): boolean {
    return email?.toLowerCase() === calendar.entry.id.toLowerCase();
  }

  #markSelf(calendar: StoredCalendar, event: GoogleEvent): void {
    if (event.organizer) {
      event.organizer = { ...event.organizer, self: this.#isSelf(calendar, event.organizer.email) };
      if (!event.organizer.self) delete event.organizer.self;
    }
    if (event.attendees) {
      event.attendees = event.attendees.map((attendee) => {
        const next: GoogleAttendee = { ...attendee };
        delete next.self;
        if (this.#isSelf(calendar, attendee.email)) next.self = true;
        if (
          event.organizer?.email &&
          attendee.email?.toLowerCase() === event.organizer.email.toLowerCase()
        ) {
          next.organizer = true;
        }
        next.responseStatus ??= 'needsAction';
        return next;
      });
    }
  }

  /** The new list differs from the old only in the self entry's response and comment. */
  #selfOnlyChange(
    calendar: StoredCalendar,
    before: GoogleAttendee[],
    after: GoogleAttendee[],
  ): boolean {
    if (before.length !== after.length) return false;
    const key = (attendee: GoogleAttendee) => (attendee.email ?? '').toLowerCase();
    const old = new Map(before.map((attendee) => [key(attendee), attendee]));
    return after.every((attendee) => {
      const previous = old.get(key(attendee));
      if (!previous) return false;
      if (this.#isSelf(calendar, attendee.email)) return true;
      return (
        (previous.responseStatus ?? 'needsAction') === (attendee.responseStatus ?? 'needsAction') &&
        (previous.optional ?? false) === (attendee.optional ?? false) &&
        (previous.comment ?? null) === (attendee.comment ?? null)
      );
    });
  }

  #validate(event: GoogleEvent): Response | null {
    const start = timeMs(event.start);
    const end = timeMs(event.end);
    if (start === null || end === null) return googleError(400, 'required', 'Missing start or end');
    if (Boolean(event.start?.date) !== Boolean(event.end?.date)) {
      return googleError(400, 'invalid', 'Start and end must both be dates or both be times');
    }
    if ((event.start?.date && event.start.dateTime) || (event.end?.date && event.end.dateTime)) {
      return googleError(400, 'invalid', 'A time has both date and dateTime');
    }
    if (event.start?.date ? end <= start : end < start) {
      return googleError(400, 'timeRangeEmpty', 'The specified time range is empty');
    }
    if (event.recurrence?.length) {
      if (!validRecurrence(event.recurrence))
        return googleError(400, 'invalid', 'Invalid recurrence rule');
      if (!event.start?.date && (!event.start?.timeZone || !event.end?.timeZone)) {
        return googleError(400, 'invalid', 'Missing time zone definition for start time');
      }
    }
    return null;
  }

  #create(
    calendar: StoredCalendar,
    body: Partial<GoogleEvent>,
    { conference, keepUid = false }: { conference: boolean; keepUid?: boolean },
  ): StoredEvent | Response {
    const data = clone(body) as GoogleEvent;
    if (data.id !== undefined) {
      if (!isValidGoogleEventId(data.id))
        return googleError(400, 'invalid', 'Invalid resource id value');
      if (calendar.events.has(data.id))
        return googleError(409, 'duplicate', 'The requested identifier already exists');
    } else {
      do {
        this.#nextId += 1;
        data.id = `fake${this.#nextId.toString(32).padStart(8, '0')}`;
      } while (calendar.events.has(data.id));
    }
    data.status ??= 'confirmed';
    data.eventType ??= 'default';
    data.organizer ??= { email: calendar.entry.id };
    data.creator ??= { email: this.address };
    data.reminders ??= { useDefault: true };
    data.sequence ??= 0;
    if (!keepUid || !data.iCalUID) data.iCalUID = `${data.id}@google.com`;
    data.created = new Date(this.#now()).toISOString();
    const request = data.conferenceData?.createRequest;
    if (!conference) delete data.conferenceData;
    else if (request) {
      const type = request.conferenceSolutionKey?.type ?? '';
      const allowed = calendar.entry.conferenceProperties?.allowedConferenceSolutionTypes ?? [];
      if (!allowed.includes(type))
        return googleError(400, 'invalid', 'Invalid conference type value.');
      data.conferenceData = {
        createRequest: {
          ...(request.requestId ? { requestId: request.requestId } : {}),
          conferenceSolutionKey: { type },
          status: { statusCode: 'pending' },
        },
      };
    }
    this.#markSelf(calendar, data);
    const invalid = this.#validate(data);
    if (invalid) return invalid;
    const stored: StoredEvent = { data, seq: 0, deleted: false, conferenceReads: 0 };
    this.#touch(stored);
    calendar.events.set(data.id, stored);
    return stored;
  }

  /** PATCH semantics: null removes a field, times merge, everything else is replaced. */
  #applyPatch(
    calendar: StoredCalendar,
    stored: StoredEvent,
    patch: Partial<GoogleEvent>,
    { bumpSequence = true }: { bumpSequence?: boolean } = {},
  ): Response | null {
    const next = clone(stored.data);
    const record = next as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (
        key === 'id' ||
        key === 'etag' ||
        key === 'recurringEventId' ||
        key === 'originalStartTime'
      )
        continue;
      if (value === null) {
        delete record[key];
      } else if ((key === 'start' || key === 'end') && typeof value === 'object') {
        const merged: Record<string, unknown> = {
          ...(record[key] as object),
          ...(value as object),
        };
        for (const [field, fieldValue] of Object.entries(merged)) {
          if (fieldValue === null) delete merged[field];
        }
        record[key] = merged;
      } else {
        record[key] = clone(value);
      }
    }
    if (next.recurringEventId) delete next.recurrence;
    this.#markSelf(calendar, next);
    const invalid = this.#validate(next);
    if (invalid) return invalid;
    const seriesChanged =
      Boolean(stored.data.recurrence?.length) &&
      (JSON.stringify(stored.data.recurrence) !== JSON.stringify(next.recurrence) ||
        timeMs(stored.data.start) !== timeMs(next.start));
    next.sequence = (stored.data.sequence ?? 0) + (bumpSequence ? 1 : 0);
    stored.data = next;
    this.#touch(stored);
    if (seriesChanged) this.#cancelOrphans(calendar, stored);
    return null;
  }

  /** Exceptions whose original start is no longer an occurrence of the series are cancelled. */
  #cancelOrphans(calendar: StoredCalendar, master: StoredEvent): void {
    for (const stored of calendar.events.values()) {
      if (stored.data.recurringEventId !== master.data.id || stored.data.status === 'cancelled')
        continue;
      const original = timeMs(stored.data.originalStartTime);
      if (original === null) continue;
      if (
        !master.data.recurrence?.length ||
        !this.#occurrences(master, original).includes(original)
      ) {
        stored.data.status = 'cancelled';
        this.#touch(stored);
      }
    }
  }

  #delete(calendar: StoredCalendar, stored: StoredEvent): void {
    stored.data.status = 'cancelled';
    if (!stored.data.recurringEventId) stored.deleted = true;
    this.#touch(stored);
    if (stored.data.recurrence?.length) {
      for (const exception of calendar.events.values()) {
        if (
          exception.data.recurringEventId === stored.data.id &&
          exception.data.status !== 'cancelled'
        ) {
          exception.data.status = 'cancelled';
          this.#touch(exception);
        }
      }
    }
  }

  #occurrences(master: StoredEvent, limitMs: number): number[] {
    const start = timeMs(master.data.start);
    if (start === null) return [];
    return expandSeries(start, master.data.recurrence ?? [], limitMs);
  }

  #instanceId(calendarId: string, masterId: string, originalStartMs: number): string {
    const master = this.#require(calendarId).events.get(masterId);
    if (!master) throw new Error(`No event ${masterId}`);
    return `${masterId}_${stampOf(originalStartMs, Boolean(master.data.start?.date))}`;
  }

  /** An unmodified occurrence, as Google shows it. */
  #virtual(master: StoredEvent, occurrenceMs: number): GoogleEvent {
    const { data } = master;
    const start = timeMs(data.start) ?? occurrenceMs;
    const end = timeMs(data.end) ?? start;
    const isDate = Boolean(data.start?.date);
    const instance = clone(data);
    delete instance.recurrence;
    instance.id = `${data.id}_${stampOf(occurrenceMs, isDate)}`;
    instance.recurringEventId = data.id;
    instance.originalStartTime = timeAt(occurrenceMs, data.start ?? {});
    instance.start = timeAt(occurrenceMs, data.start ?? {});
    instance.end = timeAt(occurrenceMs + (end - start), data.end ?? data.start ?? {});
    return instance;
  }

  /**
   * A stored event, or an unmodified occurrence by its instance id (materialized into an
   * exception when `materialize`).
   */
  #resolve(
    calendar: StoredCalendar,
    eventId: string,
    { materialize }: { materialize: boolean },
  ): StoredEvent | null {
    const stored = calendar.events.get(eventId);
    if (stored) return stored;
    const match = /^(.+)_(\d{8}(?:T\d{6}Z)?)$/.exec(eventId);
    if (!match) return null;
    const master = calendar.events.get(match[1]!);
    if (!master || master.deleted || !master.data.recurrence?.length) return null;
    const isDate = Boolean(master.data.start?.date);
    const stamp = match[2]!;
    if (isDate !== !stamp.includes('T')) return null;
    const ms = Date.UTC(
      Number(stamp.slice(0, 4)),
      Number(stamp.slice(4, 6)) - 1,
      Number(stamp.slice(6, 8)),
      Number(stamp.slice(9, 11) || 0),
      Number(stamp.slice(11, 13) || 0),
      Number(stamp.slice(13, 15) || 0),
    );
    if (!this.#occurrences(master, ms).includes(ms)) return null;
    const instance: StoredEvent = {
      data: this.#virtual(master, ms),
      seq: master.seq,
      deleted: false,
      conferenceReads: 0,
    };
    if (!materialize) return instance;
    this.#touch(instance);
    calendar.events.set(instance.data.id, instance);
    return instance;
  }

  /** What a listing or get shows: tombstones are minimal. */
  #output(stored: StoredEvent): GoogleEvent {
    const { data } = stored;
    if (stored.deleted) return { id: data.id, etag: data.etag!, status: 'cancelled' };
    if (data.status === 'cancelled' && data.recurringEventId) {
      return {
        id: data.id,
        etag: data.etag!,
        status: 'cancelled',
        recurringEventId: data.recurringEventId,
        originalStartTime: clone(data.originalStartTime!),
      };
    }
    return clone(data);
  }

  #succeedConference(stored: StoredEvent): void {
    const data = stored.data.conferenceData;
    if (!data?.createRequest) return;
    const code = stored.data.id.slice(-10).padStart(10, 'a');
    const conferenceId = `${code.slice(0, 3)}-${code.slice(3, 7)}-${code.slice(7, 10)}`;
    stored.data.conferenceData = {
      ...data,
      conferenceId,
      createRequest: { ...data.createRequest, status: { statusCode: 'success' } },
      conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet' },
      entryPoints: [{ entryPointType: 'video', uri: `https://meet.google.com/${conferenceId}` }],
    };
    this.#touch(stored);
  }

  #recordSend(
    endpoint: SentUpdate['endpoint'],
    eventId: string,
    query: URLSearchParams,
    rsvp = false,
  ): void {
    const raw = query.get('sendUpdates');
    const value = raw === 'all' || raw === 'externalOnly' ? raw : 'none';
    this.sentUpdates.push({ endpoint, eventId, value, ...(rsvp ? { rsvp } : {}) });
  }

  #takeFault(request: CalendarFakeRequest): Fault | null {
    const fault = this.#faults.find((candidate) => {
      if (candidate.remaining <= 0) return false;
      const { match } = candidate;
      if (match === undefined) return true;
      if (typeof match === 'string') return `${request.method} ${request.path}`.includes(match);
      return match(request);
    });
    if (!fault) return null;
    fault.remaining -= 1;
    this.#faults = this.#faults.filter((candidate) => candidate.remaining > 0);
    return fault;
  }
}
