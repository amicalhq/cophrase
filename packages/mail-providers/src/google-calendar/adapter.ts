// SPDX-License-Identifier: AGPL-3.0-only

// Google Calendar adapter (Calendar API v3). Each calendar is listed for all time with
// `singleEvents=false&showDeleted=true`, so masters keep their recurrence lines and the calendar
// module expands them; exceptions and cancelled occurrences arrive as their own rows. The cursor
// is `page:<pageToken>` while a full round has more pages (`page:<pageToken>|<syncToken>` in an
// incremental round, whose page requests repeat the sync token) and `sync:<syncToken>` after it.
//
// Writes:
// - insert: the event id is chosen by us (`providerEventId`, or the base32hex of the `cev_`
//   UUID) and the `cev_` id is stamped as a private extended property. A 409 for that id reads
//   the event back (`created: false`), so a retried create never makes a second event.
// - patch: `If-Match` with the caller's etag; 412 → `precondition_failed`, 404/410 → `gone`.
//   A field Google refuses for the event's `eventType` (see `GOOGLE_PATCHABLE_FIELDS`), a
//   non-organizer edit (`forbiddenForNonOrganizer`) and a reader calendar are `invalid_request`.
// - respond: Google's self-only form (`attendeesOmitted: true` and only the self attendee's
//   `responseStatus`/`comment`), so other attendees are never rewritten. It is skipped when the
//   self entry already holds the answer, so a retry after a lost response emails nobody twice.
// - Meet: `conferenceData.createRequest` with the op id as `requestId` and
//   `conferenceDataVersion=1`; a `pending` conference is re-read every `conferencePollMs` up to
//   `conferenceWaitMs`, then left to sync.
// Writes are not retried inside the call (not even on network errors): a lost response may mean
// Google acted, and the write-back job's retry goes through the 409 and read-before-replay paths.
import type { RsvpResponse, SendUpdates } from '@cophrase/contracts';
import { ProviderError } from '../adapter.ts';
import type { ProviderRefusal } from '../adapter.ts';
import type {
  CalendarAdapter,
  CalendarAdapterContext,
  CalendarProviderCapabilities,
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
} from '../calendar/adapter.ts';
import type { RequestGate } from '../gate.ts';
import { defaultSleep } from '../gmail/http.ts';
import {
  DEFAULT_CALENDAR_RETRY,
  DEFAULT_GOOGLE_CALENDAR_BASE_URL,
  GoogleCalendarHttp,
  type CalendarQueryValue,
  type CalendarRetryPolicy,
} from './http.ts';
import { icsToGoogleEvent, type ZoneResolver } from './ics.ts';
import {
  CLIENT_ID_PROPERTY,
  fromEventFields,
  fromEventInput,
  googleEventIdForClientId,
  isDeleted,
  isValidGoogleEventId,
  originalStartParam,
  toProviderCalendar,
  toProviderEvent,
} from './mapping.ts';
import type { GoogleCalendarList, GoogleEvent, GoogleEventList } from './types.ts';

export interface GoogleCalendarAdapterOptions {
  /** Ends with `/calendar/v3/`. Defaults to the public API. */
  baseUrl?: string;
  /** `maxResults` of every `events.list` page (the same on every page; Google's maximum 2500). */
  pageSize?: number;
  /** Reads: network and 5xx retries; throttles surface at once by default. */
  retry?: Partial<CalendarRetryPolicy>;
  /** Told about every throttled response, so the caller's calendar bucket slows down. */
  onRateLimited?: (retryAfterMs: number | null, refusal: ProviderRefusal) => void;
  /** Awaited before every request: the calendar bucket's pacing. */
  beforeRequest?: () => Promise<void>;
  /** A request gate shared with other adapters of the mailbox (none by default). */
  gate?: RequestGate;
  requestTimeoutMs?: number;
  /** Re-read interval while a Meet conference is `pending`. Default 2 s. */
  conferencePollMs?: number;
  /** Longest an insert re-reads a `pending` conference before leaving it to sync. Default 30 s. */
  conferenceWaitMs?: number;
  /**
   * TZID → IANA for `importIcs` (Windows names through the CLDR table). Injected by the calendar
   * module, which owns the table and already depends on this package; without it only IANA
   * TZIDs are accepted.
   */
  resolveZone?: ZoneResolver;
  /** Injected for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const MAX_PAGE = 2500;

/** Parameters every page and sync-token request of a round repeats (Google requires it). */
function listingQuery(pageSize: number): Record<string, CalendarQueryValue> {
  return { singleEvents: false, showDeleted: true, maxResults: pageSize };
}

function eventPath(calendarId: string, eventId?: string, suffix?: string): string {
  const base = `calendars/${encodeURIComponent(calendarId)}/events`;
  if (eventId === undefined) return suffix ? `${base}/${suffix}` : base;
  return `${base}/${encodeURIComponent(eventId)}${suffix ? `/${suffix}` : ''}`;
}

/** `page:<pageToken>` (full round), `page:<pageToken>|<syncToken>` (incremental), `sync:<syncToken>`. */
function parseCursor(cursor: string): { pageToken?: string; syncToken?: string } {
  if (cursor.startsWith('page:')) {
    const [pageToken = '', syncToken] = cursor.slice(5).split('|');
    if (!pageToken) throw new ProviderError('cursor_expired', 'Google Calendar: empty cursor');
    return syncToken ? { pageToken, syncToken } : { pageToken };
  }
  if (cursor.startsWith('sync:') && cursor.length > 5) return { syncToken: cursor.slice(5) };
  throw new ProviderError('cursor_expired', 'Google Calendar: unrecognized cursor');
}

function instantOf(time: ProviderEventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

export function createGoogleCalendarAdapter(
  context: CalendarAdapterContext,
  options: GoogleCalendarAdapterOptions = {},
): CalendarAdapter {
  if (context.credentials.kind !== 'oauth') {
    throw new ProviderError('auth_revoked', 'Google Calendar requires OAuth credentials');
  }
  const credentials = context.credentials;
  const pageSize = Math.max(1, Math.min(MAX_PAGE, options.pageSize ?? MAX_PAGE));
  const sleep = options.sleep ?? defaultSleep;
  const base = {
    baseUrl: options.baseUrl ?? DEFAULT_GOOGLE_CALENDAR_BASE_URL,
    credentials,
    fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
    signal: context.signal,
    sleep,
    random: options.random ?? Math.random,
    ...(options.onRateLimited ? { onRateLimited: options.onRateLimited } : {}),
    ...(options.beforeRequest ? { beforeRequest: options.beforeRequest } : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
  };
  const read = new GoogleCalendarHttp({
    ...base,
    retry: { ...DEFAULT_CALENDAR_RETRY, ...options.retry },
    ...(options.gate ? { gate: options.gate, gateKind: 'read' as const } : {}),
  });
  const write = new GoogleCalendarHttp({
    ...base,
    retry: { ...DEFAULT_CALENDAR_RETRY, ...options.retry, maxAttempts: 1, rateLimitAttempts: 1 },
    ...(options.gate ? { gate: options.gate, gateKind: 'write' as const } : {}),
  });
  const conferencePollMs = options.conferencePollMs ?? 2000;
  const conferenceWaitMs = options.conferenceWaitMs ?? 30_000;

  /** events.get; null for 404/410 and for a deleted (cancelled, non-occurrence) event. */
  async function getRaw(ref: ProviderEventRef): Promise<GoogleEvent | null> {
    const response = await read.request<GoogleEvent>(
      'GET',
      eventPath(ref.calendarProviderId, ref.providerId),
      'events.get',
      { accept: [404, 410] },
    );
    if (response.status === 404 || response.status === 410 || !response.body) return null;
    return isDeleted(response.body) ? null : response.body;
  }

  /** Re-reads a pending conference until it settles or the wait ends. */
  async function settleConference(calendarId: string, event: GoogleEvent): Promise<GoogleEvent> {
    let current = event;
    const rounds = Math.floor(conferenceWaitMs / Math.max(1, conferencePollMs));
    for (let round = 0; round < rounds; round += 1) {
      if (current.conferenceData?.createRequest?.status?.statusCode !== 'pending') break;
      await sleep(conferencePollMs, context.signal);
      const again = await getRaw({ calendarProviderId: calendarId, providerId: current.id });
      if (!again) break;
      current = again;
    }
    return current;
  }

  async function listExpanded(
    query: Record<string, CalendarQueryValue>,
    path: string,
    name: string,
  ): Promise<ProviderEvent[]> {
    const events: ProviderEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 1000; page += 1) {
      const response = await read.request<GoogleEventList>('GET', path, name, {
        query: { ...query, ...(pageToken ? { pageToken } : {}) },
      });
      for (const item of response.body?.items ?? []) {
        if (isDeleted(item)) continue;
        events.push(toProviderEvent(item, { expanded: true }));
      }
      pageToken = response.body?.nextPageToken;
      if (!pageToken) return events;
    }
    throw new ProviderError('provider', `Google Calendar ${name}: too many pages`);
  }

  const adapter: CalendarAdapter = {
    provider: 'google',

    async listCalendars() {
      const calendars: ProviderCalendar[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 100; page += 1) {
        const response = await read.request<GoogleCalendarList>(
          'GET',
          'users/me/calendarList',
          'calendarList.list',
          { query: { showHidden: false, maxResults: 250, ...(pageToken ? { pageToken } : {}) } },
        );
        for (const entry of response.body?.items ?? []) {
          if (entry.deleted) continue;
          calendars.push(toProviderCalendar(entry));
        }
        pageToken = response.body?.nextPageToken;
        if (!pageToken) return calendars;
      }
      throw new ProviderError('provider', 'Google Calendar calendarList.list: too many pages');
    },

    async sync(calendar, cursor) {
      const position = cursor === null ? {} : parseCursor(cursor);
      const response = await read.request<GoogleEventList>(
        'GET',
        eventPath(calendar.providerId),
        'events.list',
        { query: { ...listingQuery(pageSize), ...position }, accept: [410] },
      );
      // 410 on a sync or page token: start again with a full listing (a new sync round).
      if (response.status === 410) {
        throw new ProviderError(
          'cursor_expired',
          `Google Calendar events.list: 410${response.refusal?.reason ? ` ${response.refusal.reason}` : ''}`,
          null,
          response.refusal,
        );
      }
      const body = response.body ?? {};
      const upserts: ProviderEvent[] = [];
      const deletes: ProviderEventDelete[] = [];
      for (const item of body.items ?? []) {
        if (isDeleted(item)) deletes.push({ providerId: item.id, reason: 'deleted' });
        else upserts.push(toProviderEvent(item));
      }
      if (body.nextPageToken) {
        // Pages of an incremental round keep the sync token beside the page token, as Google's
        // incremental-sync sample sends both.
        const sync = position.syncToken ? `|${position.syncToken}` : '';
        return { upserts, deletes, cursor: `page:${body.nextPageToken}${sync}`, more: true };
      }
      if (body.nextSyncToken) {
        return { upserts, deletes, cursor: `sync:${body.nextSyncToken}`, more: false };
      }
      throw new ProviderError('provider', 'Google Calendar events.list: no page or sync token');
    },

    async getEvent(ref) {
      const event = await getRaw(ref);
      return event ? toProviderEvent(event) : null;
    },

    async getSeries(ref): Promise<ProviderSeries | null> {
      const event = await getRaw(ref);
      if (!event) return null;
      // Google exceptions and cancelled occurrences are synced rows of their own.
      return { master: toProviderEvent(event), exceptions: [], cancelledOccurrences: [] };
    },

    async resolveInstance(master, originalStart) {
      const response = await read.request<GoogleEventList>(
        'GET',
        eventPath(master.calendarProviderId, master.providerId, 'instances'),
        'events.instances',
        {
          query: { originalStart: originalStartParam(originalStart), maxResults: 5 },
          accept: [404, 410],
        },
      );
      if (response.status === 404 || response.status === 410) return null;
      const target = instantOf(originalStart);
      const item = (response.body?.items ?? []).find(
        (candidate) =>
          candidate.status !== 'cancelled' &&
          candidate.originalStartTime !== undefined &&
          instantOf(toProviderEvent(candidate).originalStart ?? { date: '1970-01-01' }) === target,
      );
      return item ? toProviderEvent(item, { expanded: true }) : null;
    },

    async findByClientId(calendarProviderId, clientId) {
      const response = await read.request<GoogleEventList>(
        'GET',
        eventPath(calendarProviderId),
        'events.list',
        {
          query: {
            privateExtendedProperty: `${CLIENT_ID_PROPERTY}=${clientId}`,
            showDeleted: false,
            maxResults: 10,
          },
        },
      );
      const item = (response.body?.items ?? []).find((candidate) => !isDeleted(candidate));
      return item ? toProviderEvent(item) : null;
    },

    async insert(
      calendarProviderId: string,
      event: ProviderEventInput,
      insertOptions: InsertOptions,
    ): Promise<InsertResult> {
      const id = insertOptions.providerEventId ?? googleEventIdForClientId(insertOptions.clientId);
      if (!id || !isValidGoogleEventId(id)) {
        throw new ProviderError(
          'invalid_request',
          'Google Calendar events.insert: invalid event id',
        );
      }
      const meet = insertOptions.conference === 'meet';
      if (insertOptions.conference === 'teams') {
        throw new ProviderError('invalid_request', 'Google Calendar events.insert: teams');
      }
      const body: Partial<GoogleEvent> = {
        ...fromEventInput(event),
        id,
        extendedProperties: { private: { [CLIENT_ID_PROPERTY]: insertOptions.clientId } },
        ...(meet
          ? {
              conferenceData: {
                createRequest: {
                  requestId: insertOptions.conferenceRequestId ?? insertOptions.clientId,
                  conferenceSolutionKey: { type: 'hangoutsMeet' },
                },
              },
            }
          : {}),
      };
      const response = await write.request<GoogleEvent>(
        'POST',
        eventPath(calendarProviderId),
        'events.insert',
        {
          query: {
            sendUpdates: insertOptions.sendUpdates,
            ...(meet ? { conferenceDataVersion: 1 } : {}),
          },
          body,
          accept: [409],
        },
      );
      if (response.status === 409) {
        // Our id exists: an earlier attempt of this create went through.
        const existing = await read.request<GoogleEvent>(
          'GET',
          eventPath(calendarProviderId, id),
          'events.get',
        );
        if (!existing.body) {
          throw new ProviderError('provider', 'Google Calendar events.get: empty body');
        }
        // Only our own live create counts: a deleted event, or one without our client id, means
        // the id is taken by something else (permanent; never linked as ours).
        if (
          existing.body.status === 'cancelled' ||
          existing.body.extendedProperties?.private?.[CLIENT_ID_PROPERTY] !== insertOptions.clientId
        ) {
          throw new ProviderError(
            'invalid_request',
            `Google Calendar events.insert: 409 ${existing.body.status === 'cancelled' ? 'deleted' : 'not ours'}`,
            null,
            response.refusal,
          );
        }
        const settled = meet
          ? await settleConference(calendarProviderId, existing.body)
          : existing.body;
        return { event: toProviderEvent(settled), created: false };
      }
      if (!response.body) {
        throw new ProviderError('provider', 'Google Calendar events.insert: empty body');
      }
      const settled = meet
        ? await settleConference(calendarProviderId, response.body)
        : response.body;
      return { event: toProviderEvent(settled), created: true };
    },

    async patch(ref, patch: ProviderEventPatch, patchOptions): Promise<PatchResult> {
      const response = await write.request<GoogleEvent>(
        'PATCH',
        eventPath(ref.calendarProviderId, ref.providerId),
        'events.patch',
        {
          query: { sendUpdates: patchOptions.sendUpdates },
          body: fromEventFields(patch, { forPatch: true }),
          ...(patchOptions.ifMatch ? { headers: { 'if-match': patchOptions.ifMatch } } : {}),
          accept: [404, 410, 412],
        },
      );
      if (response.status === 412) return { status: 'precondition_failed' };
      if (response.status === 404 || response.status === 410 || !response.body) {
        return { status: 'gone' };
      }
      if (isDeleted(response.body)) return { status: 'gone' };
      return { status: 'ok', event: toProviderEvent(response.body) };
    },

    async delete(ref, deleteOptions): Promise<DeleteResult> {
      const response = await write.request<unknown>(
        'DELETE',
        eventPath(ref.calendarProviderId, ref.providerId),
        'events.delete',
        { query: { sendUpdates: deleteOptions.sendUpdates }, accept: [404, 410] },
      );
      return response.status === 404 || response.status === 410
        ? { status: 'gone' }
        : { status: 'deleted' };
    },

    async respond(ref, response: RsvpResponse, respondOptions) {
      const sendUpdates: SendUpdates = respondOptions.sendResponse ? 'all' : 'none';
      const current = await getRaw(ref);
      if (!current) throw new ProviderError('not_found', 'Google Calendar events.get: gone');
      const self = (current.attendees ?? []).find((attendee) => attendee.self === true);
      if (!self?.email) {
        throw new ProviderError('invalid_request', 'Google Calendar events.patch: not an attendee');
      }
      // Already answered this way (a retry after a lost response): no second email.
      if (
        self.responseStatus === response &&
        (respondOptions.comment === undefined || (self.comment ?? '') === respondOptions.comment)
      ) {
        return toProviderEvent(current);
      }
      // Google's self-only form: `attendeesOmitted` with just our entry, so the other attendees
      // are neither sent nor touched, and no etag race can drop someone else's change.
      const patched = await write.request<GoogleEvent>(
        'PATCH',
        eventPath(ref.calendarProviderId, ref.providerId),
        'events.patch',
        {
          query: { sendUpdates },
          body: {
            attendeesOmitted: true,
            attendees: [
              {
                email: self.email,
                responseStatus: response,
                ...(respondOptions.comment !== undefined
                  ? { comment: respondOptions.comment }
                  : {}),
              },
            ],
          },
          accept: [404, 410],
        },
      );
      if (patched.status === 404 || patched.status === 410 || !patched.body) {
        throw new ProviderError('not_found', 'Google Calendar events.patch: gone');
      }
      return toProviderEvent(patched.body);
    },

    async importIcs(calendarProviderId, ics) {
      // Precondition (the caller's): the ICS comes from a verified invite, its message sender
      // authenticated and aligned with the ICS ORGANIZER. Even then the ICS is untrusted and Google
      // may update or revive an event with the same UID, so import only adds:
      // - a live event with the UID is refused (changes go through the linked event and `patch`);
      // - a deleted one is revived only by its own organizer with a higher SEQUENCE (a tombstone
      //   that does not say who organized it is refused).
      const body = icsToGoogleEvent(
        ics,
        options.resolveZone ? { resolveZone: options.resolveZone } : {},
      );
      const existing = await read.request<GoogleEventList>(
        'GET',
        eventPath(calendarProviderId),
        'events.list',
        { query: { iCalUID: body.iCalUID, showDeleted: true, maxResults: 250 } },
      );
      // Fail closed: a UID with more rows than one page (many cancelled occurrences) is refused
      // rather than judged on part of its history.
      if (existing.body?.nextPageToken) {
        throw new ProviderError(
          'invalid_request',
          'Google Calendar events.import: UID history too long',
        );
      }
      for (const item of existing.body?.items ?? []) {
        if (item.status !== 'cancelled') {
          throw new ProviderError('invalid_request', 'Google Calendar events.import: UID exists');
        }
        if (item.recurringEventId) continue;
        const organizer = item.organizer?.email?.toLowerCase();
        const sameOrganizer =
          organizer !== undefined && organizer === body.organizer?.email?.toLowerCase();
        const newer = item.sequence !== undefined && (body.sequence ?? 0) > item.sequence;
        if (!sameOrganizer || !newer) {
          throw new ProviderError(
            'invalid_request',
            'Google Calendar events.import: deleted event not revived',
          );
        }
      }
      const response = await write.request<GoogleEvent>(
        'POST',
        eventPath(calendarProviderId, undefined, 'import'),
        'events.import',
        { body },
      );
      if (!response.body) {
        throw new ProviderError('provider', 'Google Calendar events.import: empty body');
      }
      return toProviderEvent(response.body);
    },

    instancesInRange(calendar, from, to) {
      return listExpanded(
        {
          singleEvents: true,
          showDeleted: false,
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          maxResults: pageSize,
        },
        eventPath(calendar.providerId),
        'events.list',
      );
    },

    // Calendar management (`calendars.insert`, `calendars.patch`, `calendars.delete`; scope
    // `calendar`). The primary calendar cannot be deleted (Google answers 400 or 403).
    async createCalendar(name) {
      const response = await write.request<{ id?: string }>(
        'POST',
        'calendars',
        'calendars.insert',
        {
          body: { summary: name },
        },
      );
      const id = response.body?.id;
      if (!id) throw new ProviderError('provider', 'Google Calendar calendars.insert: no id');
      return { providerId: id };
    },

    async renameCalendar(providerId, name) {
      await write.request<unknown>(
        'PATCH',
        `calendars/${encodeURIComponent(providerId)}`,
        'calendars.patch',
        { body: { summary: name } },
      );
    },

    async deleteCalendar(providerId): Promise<DeleteResult> {
      const response = await write.request<unknown>(
        'DELETE',
        `calendars/${encodeURIComponent(providerId)}`,
        'calendars.delete',
        { accept: [404, 410] },
      );
      return response.status === 404 || response.status === 410
        ? { status: 'gone' }
        : { status: 'deleted' };
    },

    capabilities(calendar): CalendarProviderCapabilities {
      return {
        conference: calendar.conferenceTypes.includes('meet') ? 'meet' : null,
        sendUpdatesChoice: true,
        ifMatch: true,
        windowed: false,
        importIcs: true,
      };
    },

    close() {
      return Promise.resolve();
    },
  };
  return adapter;
}
