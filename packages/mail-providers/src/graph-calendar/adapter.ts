// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Graph calendar adapter (v1.0). Graph offers delta only on `calendarView`, which lists
// singles, occurrences and exceptions inside a window and never series masters, so Graph rows are
// stored for a window (−180/+365 days by default, `graphSyncWindow`) and masters are fetched on
// their own (`getSeries`).
//
// Sync, per calendar:
// - The primary calendar uses the documented `/me/calendarView/delta`; other calendars try
//   `/me/calendars/{id}/calendarView/delta` (not in the v1.0 reference: a pending live check).
//   If that first request is refused (404, 405, 501, or 400 with a "not supported" code), the
//   calendar is polled instead: a paged `calendarView` listing over the window, repeated every
//   `secondaryPollMs` (10 minutes). Its last cursor (`poll:<due>`) answers "no changes" until it
//   is due and then starts the next listing round itself, so the calendar stays polled until the
//   caller re-anchors with a null cursor; `startedListingRound` tells the caller to sweep after
//   such a round. Rows are compared by `changeKey` there.
// - Cursors: `next:<link>` within a delta round, `delta:<link>` after it, `pollnext:<link>` and
//   `poll:<due>` for polled calendars. An expired delta link (410, `syncStateNotFound` and
//   relatives) is `cursor_expired`.
// - `@removed` rows become deletes: reason `deleted` stays `deleted`; anything else (an event
//   that left the window or stopped matching) is `removed`.
// - Delta serves series instances incomplete: unmodified occurrences sparse, exceptions without
//   `originalStart`. Each page reads the masters it touches once and fills them in
//   (`hydrateInstance`).
//
// Writes:
// - insert: the `cev_` id goes into a single-value extended property and `transactionId`. The
//   target calendar is searched for the property first and again after a 409, so a retried
//   create (a lost response, a re-claimed op) links the event it already made. Teams only when
//   the calendar lists `teamsForBusiness` in `allowedOnlineMeetingProviders`.
// - patch: with `ifMatch: true` the etag goes as `If-Match` and 412 (or 409
//   `ErrorIrresolvableConflict`) is `precondition_failed`; otherwise (the default until Outlook is
//   confirmed to honour `If-Match` on events) the `changeKey` is read just before the PATCH,
//   which still carries `If-Match`. 404 → `gone`.
// - delete: 404 → `gone`. cancel: the organizer's `POST /cancel` with the comment.
// - respond: `accept`/`tentativelyAccept`/`decline` with `sendResponse` and `comment`, skipped when
//   the event already carries that answer, there is no comment and `sendResponse` does not turn
//   on after a silent answer (`previousSendResponse: false`), so a plain retry after a lost
//   response emails nobody twice; a replay with a comment is sent again unless the caller says
//   it is replaying its own earlier attempt (`replay: true`), then a matching answer is enough. A
//   decline after which
//   Outlook removed the meeting is success (`wasRemovedOnDecline`).
// Writes are not retried inside the call (not even on network errors): a lost response may mean
// Graph acted, and the write-back job's retry goes through the client-id search and
// read-before-replay paths.
import type { RsvpResponse } from '@cophrase/contracts';
import { ProviderError } from '../adapter.ts';
import type { ProviderRefusal } from '../adapter.ts';
import type {
  CalendarAdapter,
  CalendarAdapterContext,
  CalendarProviderCapabilities,
  CalendarSyncResult,
  DeleteResult,
  InsertOptions,
  InsertResult,
  PatchResult,
  ProviderCalendar,
  ProviderEvent,
  ProviderEventDelete,
  ProviderEventInput,
  ProviderEventPatch,
  ProviderEventRef,
  ProviderEventTime,
  ProviderSeries,
  SyncWindow,
} from '../calendar/adapter.ts';
import type { RequestGate } from '../gate.ts';
import { defaultSleep } from '../gmail/http.ts';
import {
  DEFAULT_GRAPH_CALENDAR_BASE_URL,
  DEFAULT_GRAPH_CALENDAR_RETRY,
  GraphCalendarHttp,
  maxPageSizePrefer,
  type GraphCalendarRetryPolicy,
  type GraphQueryValue,
} from './http.ts';
import {
  CLIENT_ID_EXPAND,
  CLIENT_ID_PROPERTY_ID,
  cancelledOccurrenceTime,
  clientIdFilter,
  isClientId,
  isSharedCalendar,
  rsvpAction,
  responseOf,
  toGraphFields,
  toProviderCalendar,
  toProviderEvent,
} from './mapping.ts';
import type {
  GraphCalendar,
  GraphCollection,
  GraphEvent,
  GraphEventMessage,
  GraphUser,
} from './types.ts';
import { isIanaZone, type GraphZoneResolver } from './zones.ts';

const DAY = 86_400_000;

/** The stored window (Coordinator decision): 180 days back, 365 ahead. */
export const GRAPH_WINDOW_PAST_DAYS = 180;
export const GRAPH_WINDOW_FUTURE_DAYS = 365;
/** Secondary calendars without per-calendar delta are polled this often. */
export const GRAPH_SECONDARY_POLL_MS = 10 * 60_000;

const REMOVED_ON_DECLINE = new WeakSet<ProviderEvent>();

/**
 * True for the event `respond` returned after a decline that Outlook answered by removing the
 * meeting from this calendar (or that a retry found already removed). The decline succeeded; the
 * row goes when sync reports it `@removed`. Without a prior read, its fields other than the id
 * and `selfResponse` are placeholders and must not overwrite the stored event.
 */
export function wasRemovedOnDecline(event: ProviderEvent): boolean {
  return REMOVED_ON_DECLINE.has(event);
}

export function graphSyncWindow(now: Date): SyncWindow {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    start: new Date(today - GRAPH_WINDOW_PAST_DAYS * DAY),
    end: new Date(today + GRAPH_WINDOW_FUTURE_DAYS * DAY),
  };
}

export interface GraphCalendarAdapterOptions {
  /** The version root, e.g. `https://graph.microsoft.com/v1.0`. */
  baseUrl?: string;
  /** `Prefer: odata.maxpagesize` of every listing. Default 100. */
  pageSize?: number;
  /** Reads: network and 5xx retries; throttles surface at once by default. */
  retry?: Partial<GraphCalendarRetryPolicy>;
  /** Told about every throttled response, so the mailbox bucket slows down. */
  onRateLimited?: (retryAfterMs: number | null, refusal: ProviderRefusal) => void;
  /** Awaited before every request: the mailbox bucket's pacing (shared with mail). */
  beforeRequest?: () => Promise<void>;
  /** The mailbox's request gate, shared with the Graph mail adapter (4 in flight). */
  gate?: RequestGate;
  requestTimeoutMs?: number;
  /** The account's own address; read from `/me` once when omitted. */
  address?: string;
  /**
   * Zone names → IANA (Windows names through the CLDR table), injected by the calendar module,
   * which owns the table. Used for all-day dates and cancelled occurrences; without it only IANA
   * names resolve.
   */
  resolveZone?: GraphZoneResolver;
  /**
   * The zone all-day events are written in (IANA): the user's calendar zone, which composition
   * reads from `user_settings.calendar.timeZone`, so Outlook clients in that zone show them on
   * their dates. Default UTC. Reads never shift dates whatever the zone.
   */
  allDayTimeZone?: string;
  /** Outlook honours `If-Match` on events (a pending live check). Default false. */
  ifMatch?: boolean;
  /** Try per-calendar calendarView delta for secondary calendars. Default true. */
  perCalendarDelta?: boolean;
  /** Poll interval for secondary calendars without delta. Default 10 minutes. */
  secondaryPollMs?: number;
  now?: () => number;
  /** Injected for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/** The Graph adapter also reads a series' own instances (series the calendar module cannot expand). */
export interface GraphCalendarAdapter extends CalendarAdapter {
  readonly provider: 'microsoft';
  /**
   * As `CalendarAdapter.respond`; `previousSendResponse` is the `sendResponse` of the answer the
   * event already holds, when the caller knows it (false → true re-sends the same answer).
   * `replay`: the caller repeats its own attempt whose outcome was lost; an event already
   * holding the answer is not answered again, comment or not.
   */
  respond(
    ref: ProviderEventRef,
    response: RsvpResponse,
    options: {
      comment?: string;
      sendResponse: boolean;
      previousSendResponse?: boolean;
      replay?: boolean;
    },
  ): Promise<ProviderEvent>;
  cancel(ref: ProviderEventRef, comment?: string): Promise<DeleteResult>;
  eventForMessage(providerMessageId: string): Promise<ProviderEventRef | null>;
  /** `GET /events/{masterId}/instances` over a range (read-through, not stored). */
  seriesInstances(master: ProviderEventRef, from: Date, to: Date): Promise<ProviderEvent[]>;
}

/** Fields read for a series master (`cancelledOccurrences` is not returned by default). */
const MASTER_SELECT = [
  'id',
  'changeKey',
  'type',
  'seriesMasterId',
  'originalStart',
  'originalStartTimeZone',
  'originalEndTimeZone',
  'iCalUId',
  'transactionId',
  'subject',
  'body',
  'location',
  'start',
  'end',
  'isAllDay',
  'isCancelled',
  'isDraft',
  'isOrganizer',
  'isReminderOn',
  'reminderMinutesBeforeStart',
  'responseStatus',
  'sensitivity',
  'showAs',
  'organizer',
  'attendees',
  'recurrence',
  'isOnlineMeeting',
  'onlineMeetingProvider',
  'onlineMeeting',
  'lastModifiedDateTime',
  'cancelledOccurrences',
].join(',');

/** Series fields a sparse delta occurrence takes from its master (not times, ids or `iCalUId`). */
const OCCURRENCE_INHERITED = [
  'originalStartTimeZone',
  'originalEndTimeZone',
  'subject',
  'body',
  'location',
  'isAllDay',
  'isCancelled',
  'isDraft',
  'isOrganizer',
  'isReminderOn',
  'reminderMinutesBeforeStart',
  'responseStatus',
  'sensitivity',
  'showAs',
  'organizer',
  'attendees',
  'isOnlineMeeting',
  'onlineMeetingProvider',
  'onlineMeeting',
] as const satisfies readonly (keyof GraphEvent)[];

/** A UTC wall clock (`2026-11-10T19:00:00.0000000`, zone `UTC`) as an ISO instant; else null. */
function utcInstantOf(time: { dateTime: string; timeZone: string }): string | null {
  if (time.timeZone !== 'UTC') return null;
  const ms = Date.parse(`${time.dateTime.slice(0, 19)}Z`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const enc = encodeURIComponent;

function instantOf(time: ProviderEventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

function sameStart(a: ProviderEventTime, b: ProviderEventTime): boolean {
  if ('date' in a || 'date' in b) {
    const day = (t: ProviderEventTime) =>
      'date' in t ? t.date : new Date(Date.parse(t.instant)).toISOString().slice(0, 10);
    return day(a) === day(b);
  }
  return Date.parse(a.instant) === Date.parse(b.instant);
}

/**
 * 400 codes that mean "calendarView delta is not supported here". Which one Graph sends for the
 * per-calendar path is a pending live check; any other 400 stays an error.
 */
export const DELTA_UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
  'UnsupportedQuery',
  'ErrorNotSupported',
  'NotSupported',
  'ErrorInvalidUrlQuery',
  'RequestBroker--ParseUri',
]);

/** A refusal of the per-calendar delta path (not throttling, auth, a bad request or a fault). */
function isPathRefusal(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  const status = error.refusal?.status;
  if (status === 404 || status === 405 || status === 501) return true;
  return status === 400 && DELTA_UNSUPPORTED_CODES.has(error.refusal?.reason ?? '');
}

/**
 * True when a `sync` call made with `cursor` began a new full listing round of a polled calendar
 * (a due `poll:` cursor; the result carries a new cursor). The caller treats it like a round
 * started from null: these pages are a complete listing, so rows not seen are swept after the
 * last page. A null cursor always starts a round.
 */
export function startedListingRound(cursor: string | null, result: CalendarSyncResult): boolean {
  return cursor === null || (cursor.startsWith('poll:') && result.cursor !== cursor);
}

export function createGraphCalendarAdapter(
  context: CalendarAdapterContext,
  options: GraphCalendarAdapterOptions = {},
): GraphCalendarAdapter {
  if (context.credentials.kind !== 'oauth') {
    throw new ProviderError('auth_revoked', 'Graph calendar requires OAuth credentials');
  }
  const credentials = context.credentials;
  const pageSize = Math.max(1, Math.min(1000, options.pageSize ?? 100));
  const now = options.now ?? Date.now;
  const pollMs = options.secondaryPollMs ?? GRAPH_SECONDARY_POLL_MS;
  const ifMatchHonoured = options.ifMatch ?? false;
  const allDayTimeZone = options.allDayTimeZone ?? 'UTC';
  if (allDayTimeZone !== 'UTC' && !isIanaZone(allDayTimeZone)) {
    throw new ProviderError('invalid_request', 'Graph calendar: allDayTimeZone is not IANA');
  }
  const base = {
    baseUrl: options.baseUrl ?? DEFAULT_GRAPH_CALENDAR_BASE_URL,
    credentials,
    fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
    signal: context.signal,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    ...(options.onRateLimited ? { onRateLimited: options.onRateLimited } : {}),
    ...(options.beforeRequest ? { beforeRequest: options.beforeRequest } : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
  };
  const read = new GraphCalendarHttp({
    ...base,
    retry: { ...DEFAULT_GRAPH_CALENDAR_RETRY, ...options.retry },
    ...(options.gate ? { gate: options.gate, gateKind: 'read' as const } : {}),
  });
  const write = new GraphCalendarHttp({
    ...base,
    retry: {
      ...DEFAULT_GRAPH_CALENDAR_RETRY,
      ...options.retry,
      maxAttempts: 1,
      rateLimitAttempts: 1,
    },
    ...(options.gate ? { gate: options.gate, gateKind: 'write' as const } : {}),
  });
  const listPrefer = [maxPageSizePrefer(pageSize)];
  /** Secondary calendars whose per-calendar delta was refused (this adapter's lifetime). */
  const deltaRefused = new Set<string>();
  let self: string | null = options.address ?? null;

  async function selfAddress(): Promise<string | null> {
    if (self !== null) return self;
    const response = await read.request<GraphUser>('GET', '/me', 'me.get', {
      query: { $select: 'mail,userPrincipalName' },
    });
    self = response.body?.mail || response.body?.userPrincipalName || null;
    return self;
  }

  async function map(event: GraphEvent): Promise<ProviderEvent> {
    return toProviderEvent(event, {
      selfAddress: await selfAddress(),
      ...(options.resolveZone ? { resolveZone: options.resolveZone } : {}),
    });
  }

  /**
   * The answer to a decline after which Outlook removed the meeting from this calendar: the
   * event as last read with the decline applied, or (a retry that found it already gone) a
   * placeholder carrying only the id and the answer. Marked for `wasRemovedOnDecline`.
   */
  async function removedAfterDecline(
    ref: ProviderEventRef,
    before: GraphEvent | null,
  ): Promise<ProviderEvent> {
    const self = (await selfAddress())?.toLowerCase();
    const base: GraphEvent = before ?? {
      id: ref.providerId,
      start: { dateTime: '1970-01-01T00:00:00', timeZone: 'UTC' },
      end: { dateTime: '1970-01-01T00:00:00', timeZone: 'UTC' },
      isOrganizer: false,
    };
    const event = await map({
      ...base,
      responseStatus: { response: 'declined' },
      attendees: (base.attendees ?? []).map((a) =>
        a.emailAddress?.address?.toLowerCase() === self
          ? { ...a, status: { response: 'declined' } }
          : a,
      ),
    });
    REMOVED_ON_DECLINE.add(event);
    return event;
  }

  /** Every page of a listing. */
  async function listAll<T>(
    path: string,
    name: string,
    query: Record<string, GraphQueryValue>,
    extra: { scopeRefusal?: boolean; accept?: readonly number[] } = {},
  ): Promise<{ items: T[]; status: number }> {
    const items: T[] = [];
    let next: string | null = null;
    for (let page = 0; page < 1000; page += 1) {
      const response: { status: number; body: GraphCollection<T> | null } = await read.request<
        GraphCollection<T>
      >('GET', next ?? path, name, {
        ...(next ? {} : { query }),
        prefer: listPrefer,
        ...extra,
      });
      if (response.status >= 300) return { items, status: response.status };
      items.push(...(response.body?.value ?? []));
      next = response.body?.['@odata.nextLink'] ?? null;
      if (!next) return { items, status: response.status };
    }
    throw new ProviderError('provider', `Graph calendar ${name}: too many pages`);
  }

  /** events.get; null when gone. */
  async function getRaw(providerId: string, select?: string): Promise<GraphEvent | null> {
    const response = await read.request<GraphEvent>(
      'GET',
      `/me/events/${enc(providerId)}`,
      'events.get',
      {
        query: {
          ...(select ? { $select: select } : {}),
          $expand: select ? `exceptionOccurrences,${CLIENT_ID_EXPAND}` : CLIENT_ID_EXPAND,
        },
        accept: [404],
      },
    );
    if (response.status === 404 || !response.body) return null;
    return response.body;
  }

  /** A series master (with its exceptions expanded), read once per delta page. */
  function masterOf(
    masterId: string,
    masters: Map<string, Promise<GraphEvent | null>>,
  ): Promise<GraphEvent | null> {
    let pending = masters.get(masterId);
    if (!pending) {
      pending = getRaw(masterId, MASTER_SELECT);
      masters.set(masterId, pending);
    }
    return pending;
  }

  /**
   * calendarView delta returns series instances incomplete (seen live):
   * - an unmodified occurrence is sparse (id, type, series master id and times only). Its series
   *   fields come from the master; its original start is its start (never its id, times,
   *   `iCalUId`, etag or change key, which stay its own). Null when the master is gone: the
   *   occurrence goes with it (a later delta reports it `@removed`).
   * - an exception is complete but has no `originalStart`. It is taken from the master's expanded
   *   `exceptionOccurrences` entry when that carries one; otherwise the exception keeps null (the
   *   read model then keys it by its own id).
   * Masters are read once per page, so a page costs one extra read per series it touches.
   */
  async function hydrateInstance(
    item: GraphEvent,
    masters: Map<string, Promise<GraphEvent | null>>,
  ): Promise<GraphEvent | null> {
    if (!item.seriesMasterId) return item;
    if (item.type === 'occurrence' && item.subject === undefined) {
      const master = await masterOf(item.seriesMasterId, masters);
      if (!master) return null;
      const inherited: GraphEvent = { id: item.id };
      for (const field of OCCURRENCE_INHERITED) {
        if (master[field] !== undefined) Object.assign(inherited, { [field]: master[field] });
      }
      return {
        ...inherited,
        ...item,
        ...(item.originalStart === undefined && item.start
          ? { originalStart: utcInstantOf(item.start) }
          : {}),
      };
    }
    if (item.type === 'exception' && !item.originalStart) {
      const master = await masterOf(item.seriesMasterId, masters);
      const own = master?.exceptionOccurrences?.find((exception) => exception.id === item.id);
      return own?.originalStart ? { ...item, originalStart: own.originalStart } : item;
    }
    return item;
  }

  async function deltaPage(url: string, query?: Record<string, GraphQueryValue>) {
    const response = await read.request<GraphCollection<GraphEvent>>(
      'GET',
      url,
      'calendarView.delta',
      { ...(query ? { query } : {}), prefer: listPrefer },
    );
    const body = response.body ?? {};
    const upserts: ProviderEvent[] = [];
    const deletes: ProviderEventDelete[] = [];
    const masters = new Map<string, Promise<GraphEvent | null>>();
    for (const item of body.value ?? []) {
      if (item['@removed']) {
        deletes.push({
          providerId: item.id,
          reason: item['@removed'].reason === 'deleted' ? 'deleted' : 'removed',
        });
      } else {
        const event = await hydrateInstance(item, masters);
        if (event) upserts.push(await map(event));
      }
    }
    if (body['@odata.nextLink']) {
      return { upserts, deletes, cursor: `next:${body['@odata.nextLink']}`, more: true };
    }
    if (body['@odata.deltaLink']) {
      return { upserts, deletes, cursor: `delta:${body['@odata.deltaLink']}`, more: false };
    }
    throw new ProviderError('provider', 'Graph calendar calendarView.delta: no next or delta link');
  }

  /** One page of a polled (no delta) calendar's window listing. */
  async function pollPage(url: string, query?: Record<string, GraphQueryValue>) {
    const response = await read.request<GraphCollection<GraphEvent>>(
      'GET',
      url,
      'calendarView.list',
      { ...(query ? { query } : {}), prefer: listPrefer },
    );
    const body = response.body ?? {};
    const upserts: ProviderEvent[] = [];
    for (const item of body.value ?? []) upserts.push(await map(item));
    if (body['@odata.nextLink']) {
      return { upserts, deletes: [], cursor: `pollnext:${body['@odata.nextLink']}`, more: true };
    }
    return { upserts, deletes: [], cursor: `poll:${now() + pollMs}`, more: false };
  }

  function windowQuery(window: SyncWindow): Record<string, GraphQueryValue> {
    return {
      startDateTime: window.start.toISOString(),
      endDateTime: window.end.toISOString(),
    };
  }

  async function findByClientId(calendarProviderId: string, clientId: string) {
    const response = await read.request<GraphCollection<GraphEvent>>(
      'GET',
      `/me/calendars/${enc(calendarProviderId)}/events`,
      'events.list',
      {
        query: { $filter: clientIdFilter(clientId), $expand: CLIENT_ID_EXPAND, $top: 5 },
      },
    );
    const item = (response.body?.value ?? []).find(
      (candidate) =>
        candidate.singleValueExtendedProperties?.some(
          (p) => p.id.toLowerCase() === CLIENT_ID_PROPERTY_ID.toLowerCase() && p.value === clientId,
        ) ?? false,
    );
    return item ? map(item) : null;
  }

  async function getSeries(ref: ProviderEventRef): Promise<ProviderSeries | null> {
    const raw = await getRaw(ref.providerId, MASTER_SELECT);
    if (!raw) return null;
    if (raw.type !== 'seriesMaster' && raw.seriesMasterId) {
      return getSeries({ ...ref, providerId: raw.seriesMasterId });
    }
    const master = await map(raw);
    const exceptions: ProviderEvent[] = [];
    for (const item of raw.exceptionOccurrences ?? []) exceptions.push(await map(item));
    const cancelledOccurrences = (raw.cancelledOccurrences ?? [])
      .map((value) =>
        cancelledOccurrenceTime(
          value,
          master.start,
          options.resolveZone,
          raw.recurrence?.range.recurrenceTimeZone,
        ),
      )
      .filter((time): time is ProviderEventTime => time !== null);
    return { master, exceptions, cancelledOccurrences };
  }

  async function seriesInstances(
    master: ProviderEventRef,
    from: Date,
    to: Date,
  ): Promise<ProviderEvent[]> {
    const { items, status } = await listAll<GraphEvent>(
      `/me/events/${enc(master.providerId)}/instances`,
      'events.instances',
      {
        startDateTime: from.toISOString(),
        endDateTime: to.toISOString(),
        $expand: CLIENT_ID_EXPAND,
      },
      { accept: [404] },
    );
    if (status === 404) return [];
    const events: ProviderEvent[] = [];
    for (const item of items) events.push(await map(item));
    return events;
  }

  const adapter: GraphCalendarAdapter = {
    provider: 'microsoft',

    async listCalendars() {
      const { items } = await listAll<GraphCalendar>(
        '/me/calendars',
        'calendars.list',
        {
          $select: [
            'id',
            'name',
            'hexColor',
            'isDefaultCalendar',
            'canEdit',
            'canShare',
            'isRemovable',
            'owner',
            'allowedOnlineMeetingProviders',
            'defaultOnlineMeetingProvider',
          ].join(','),
        },
        { scopeRefusal: true },
      );
      const calendars: ProviderCalendar[] = [];
      for (const item of items) {
        const calendar = toProviderCalendar(item);
        if (isSharedCalendar(item)) {
          // A calendar another user shares may refuse its events: listed, shown as unavailable.
          const probe = await read.request<unknown>(
            'GET',
            `/me/calendars/${enc(item.id)}/events`,
            'events.probe',
            { query: { $top: 1, $select: 'id' }, accept: [403, 404] },
          );
          if (probe.status === 403 || probe.status === 404) calendar.unavailable = true;
        }
        calendars.push(calendar);
      }
      return calendars;
    },

    async sync(calendar, cursor, window): Promise<CalendarSyncResult> {
      if (calendar.unavailable) {
        throw new ProviderError('invalid_request', 'Graph calendar: calendar unavailable');
      }
      const range = windowQuery(window ?? graphSyncWindow(new Date(now())));
      const viewPath = `/me/calendars/${enc(calendar.providerId)}/calendarView`;
      if (cursor === null) {
        if (calendar.isPrimary) return deltaPage('/me/calendarView/delta', range);
        if (options.perCalendarDelta === false || deltaRefused.has(calendar.providerId)) {
          return pollPage(viewPath, { ...range, $expand: CLIENT_ID_EXPAND });
        }
        try {
          return await deltaPage(`${viewPath}/delta`, range);
        } catch (error) {
          if (!isPathRefusal(error)) throw error;
          deltaRefused.add(calendar.providerId);
          return pollPage(viewPath, { ...range, $expand: CLIENT_ID_EXPAND });
        }
      }
      const colon = cursor.indexOf(':');
      const kind = colon > 0 ? cursor.slice(0, colon) : '';
      const value = cursor.slice(colon + 1);
      if ((kind === 'next' || kind === 'delta') && value) return deltaPage(value);
      if (kind === 'pollnext' && value) return pollPage(value);
      if (kind === 'poll' && /^\d+$/.test(value)) {
        // Polled calendars stay polled (no new delta attempt) until the caller re-anchors with a
        // null cursor: nothing to do until the refresh is due, then a new listing round
        // (`startedListingRound`).
        if (now() < Number(value)) return { upserts: [], deletes: [], cursor, more: false };
        return pollPage(viewPath, { ...range, $expand: CLIENT_ID_EXPAND });
      }
      throw new ProviderError('cursor_expired', 'Graph calendar: unrecognized cursor');
    },

    async getEvent(ref) {
      const raw = await getRaw(ref.providerId);
      return raw ? map(raw) : null;
    },

    getSeries,

    async resolveInstance(master, originalStart) {
      const target = instantOf(originalStart);
      const found = (
        await seriesInstances(master, new Date(target - DAY), new Date(target + 2 * DAY))
      ).find((event) => event.originalStart && sameStart(event.originalStart, originalStart));
      if (found) return found;
      // An exception moved far from its original start is not in that range.
      const series = await getSeries(master);
      return (
        series?.exceptions.find(
          (event) => event.originalStart && sameStart(event.originalStart, originalStart),
        ) ?? null
      );
    },

    findByClientId,

    async insert(
      calendarProviderId: string,
      event: ProviderEventInput,
      insertOptions: InsertOptions,
    ): Promise<InsertResult> {
      const { clientId, conference } = insertOptions;
      if (!isClientId(clientId)) {
        throw new ProviderError('invalid_request', 'Graph calendar events.create: not a cev_ id');
      }
      if (conference === 'meet') {
        throw new ProviderError('invalid_request', 'Graph calendar events.create: meet');
      }
      const fields = toGraphFields(event, { allDayTimeZone });
      if (conference === 'teams') {
        const calendar = await read.request<GraphCalendar>(
          'GET',
          `/me/calendars/${enc(calendarProviderId)}`,
          'calendars.get',
          { query: { $select: 'id,allowedOnlineMeetingProviders' } },
        );
        if (!calendar.body?.allowedOnlineMeetingProviders?.includes('teamsForBusiness')) {
          throw new ProviderError(
            'invalid_request',
            'Graph calendar events.create: Teams not allowed on this calendar',
          );
        }
      }
      // A previous attempt that went through (its response lost) is linked, not created again.
      const existing = await findByClientId(calendarProviderId, clientId);
      if (existing) return { event: existing, created: false };
      const response = await write.request<GraphEvent>(
        'POST',
        `/me/calendars/${enc(calendarProviderId)}/events`,
        'events.create',
        {
          body: {
            ...fields,
            transactionId: clientId,
            singleValueExtendedProperties: [{ id: CLIENT_ID_PROPERTY_ID, value: clientId }],
            ...(conference === 'teams'
              ? { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' }
              : {}),
          },
          accept: [409],
        },
      );
      if (response.status === 409) {
        const again = await findByClientId(calendarProviderId, clientId);
        if (again) return { event: again, created: false };
        throw new ProviderError(
          'invalid_request',
          `Graph calendar events.create: 409${response.refusal?.reason ? ` ${response.refusal.reason}` : ''}`,
          null,
          response.refusal,
        );
      }
      if (!response.body) {
        throw new ProviderError('provider', 'Graph calendar events.create: empty body');
      }
      const created = await map(response.body);
      return { event: { ...created, clientId: created.clientId ?? clientId }, created: true };
    },

    async patch(ref, patch: ProviderEventPatch, patchOptions): Promise<PatchResult> {
      const body = toGraphFields(patch, { allDayTimeZone });
      const { ifMatch } = patchOptions;
      if (ifMatch && !ifMatchHonoured) {
        // Outlook may ignore If-Match: compare the changeKey just before the call (narrow race).
        const current = await read.request<GraphEvent>(
          'GET',
          `/me/events/${enc(ref.providerId)}`,
          'events.get',
          { query: { $select: 'id,changeKey' }, accept: [404] },
        );
        if (current.status === 404 || !current.body) return { status: 'gone' };
        if (current.body.changeKey !== ifMatch) return { status: 'precondition_failed' };
      }
      const response = await write.request<GraphEvent>(
        'PATCH',
        `/me/events/${enc(ref.providerId)}`,
        'events.patch',
        {
          body,
          ...(ifMatch ? { headers: { 'if-match': `W/"${ifMatch}"` } } : {}),
          accept: [404, 409, 412],
        },
      );
      if (
        response.status === 412 ||
        (response.status === 409 && response.refusal?.reason === 'ErrorIrresolvableConflict')
      ) {
        return { status: 'precondition_failed' };
      }
      if (response.status === 409) {
        throw new ProviderError(
          'invalid_request',
          `Graph calendar events.patch: 409${response.refusal?.reason ? ` ${response.refusal.reason}` : ''}`,
          null,
          response.refusal,
        );
      }
      if (response.status === 404) return { status: 'gone' };
      if (!response.body) {
        throw new ProviderError('provider', 'Graph calendar events.patch: empty body');
      }
      return { status: 'ok', event: await map(response.body) };
    },

    async delete(ref): Promise<DeleteResult> {
      const response = await write.request<unknown>(
        'DELETE',
        `/me/events/${enc(ref.providerId)}`,
        'events.delete',
        { accept: [404] },
      );
      return response.status === 404 ? { status: 'gone' } : { status: 'deleted' };
    },

    async cancel(ref, comment): Promise<DeleteResult> {
      const response = await write.request<unknown>(
        'POST',
        `/me/events/${enc(ref.providerId)}/cancel`,
        'events.cancel',
        { body: { Comment: comment ?? '' }, accept: [404] },
      );
      return response.status === 404 ? { status: 'gone' } : { status: 'deleted' };
    },

    async respond(ref, response: RsvpResponse, respondOptions) {
      const current = await getRaw(ref.providerId);
      if (!current) {
        // Outlook usually removes a declined meeting from the attendee's calendar: on a retry of
        // a decline whose response was lost, the event being gone means the decline went through.
        if (response === 'declined') return removedAfterDecline(ref, null);
        throw new ProviderError('not_found', 'Graph calendar events.get: gone');
      }
      if (current.isOrganizer) {
        throw new ProviderError('invalid_request', 'Graph calendar events.respond: organizer');
      }
      // Already answered this way (a retry after a lost response): no second email. Graph keeps
      // no comment and no record of whether the organizer was told, so an answer with a comment,
      // or one that now asks to tell the organizer after a silent one, is sent again.
      const notifyNow =
        respondOptions.sendResponse && respondOptions.previousSendResponse === false;
      if (
        responseOf(current.responseStatus?.response) === response &&
        (respondOptions.comment === undefined || respondOptions.replay === true) &&
        !notifyNow
      ) {
        return map(current);
      }
      const answered = await write.request<unknown>(
        'POST',
        `/me/events/${enc(ref.providerId)}/${rsvpAction(response)}`,
        'events.respond',
        {
          body: {
            sendResponse: respondOptions.sendResponse,
            ...(respondOptions.comment !== undefined ? { comment: respondOptions.comment } : {}),
          },
          accept: [404],
        },
      );
      if (answered.status === 404) {
        if (response === 'declined') return removedAfterDecline(ref, current);
        throw new ProviderError('not_found', 'Graph calendar events.respond: gone');
      }
      const after = await getRaw(ref.providerId);
      if (!after) {
        // The decline was accepted (202) and Outlook removed the meeting: that is success.
        if (response === 'declined') return removedAfterDecline(ref, current);
        throw new ProviderError('not_found', 'Graph calendar events.get: gone');
      }
      return map(after);
    },

    async instancesInRange(calendar, from, to) {
      const { items } = await listAll<GraphEvent>(
        `/me/calendars/${enc(calendar.providerId)}/calendarView`,
        'calendarView.list',
        {
          startDateTime: from.toISOString(),
          endDateTime: to.toISOString(),
          $expand: CLIENT_ID_EXPAND,
        },
      );
      const events: ProviderEvent[] = [];
      for (const item of items) events.push(await map(item));
      return events;
    },

    seriesInstances,

    async eventForMessage(providerMessageId) {
      const message = await read.request<GraphEventMessage>(
        'GET',
        `/me/messages/${enc(providerMessageId)}`,
        'messages.get',
        {
          query: {
            // `meetingMessageType` exists only on the eventMessage subtype: selecting it bare on
            // a message is a 400 (`RequestBroker--ParseUri`). The expand carries the event id.
            $select: 'id',
            $expand: 'microsoft.graph.eventMessage/event($select=id)',
          },
          accept: [404],
        },
      );
      const eventId = message.status === 404 ? undefined : message.body?.event?.id;
      if (!eventId) return null;
      const calendar = await read.request<GraphCalendar>(
        'GET',
        `/me/events/${enc(eventId)}/calendar`,
        'events.calendar',
        { query: { $select: 'id' }, accept: [404] },
      );
      if (calendar.status === 404 || !calendar.body?.id) return null;
      return { calendarProviderId: calendar.body.id, providerId: eventId };
    },

    // Calendar management (`POST /me/calendars`, `PATCH` and `DELETE /me/calendars/{id}`; scope
    // `Calendars.ReadWrite`). Graph refuses to delete the default calendar (400 or 403).
    async createCalendar(name) {
      const response = await write.request<{ id?: string }>(
        'POST',
        '/me/calendars',
        'calendars.create',
        {
          body: { name },
        },
      );
      const id = response.body?.id;
      if (!id) throw new ProviderError('provider', 'Graph calendar calendars.create: no id');
      return { providerId: id };
    },

    async renameCalendar(providerId, name) {
      await write.request<unknown>(
        'PATCH',
        `/me/calendars/${enc(providerId)}`,
        'calendars.update',
        {
          body: { name },
        },
      );
    },

    async deleteCalendar(providerId): Promise<DeleteResult> {
      const response = await write.request<unknown>(
        'DELETE',
        `/me/calendars/${enc(providerId)}`,
        'calendars.delete',
        { accept: [404] },
      );
      return response.status === 404 ? { status: 'gone' } : { status: 'deleted' };
    },

    capabilities(calendar): CalendarProviderCapabilities {
      return {
        conference: calendar.conferenceTypes.includes('teams') ? 'teams' : null,
        sendUpdatesChoice: false,
        ifMatch: ifMatchHonoured,
        windowed: true,
        importIcs: false,
      };
    },

    close() {
      return Promise.resolve();
    },
  };
  return adapter;
}
