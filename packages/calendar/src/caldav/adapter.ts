// SPDX-License-Identifier: AGPL-3.0-only

// The CalDAV calendar adapter (RFC 4791, sync with RFC 6578 sync tokens): iCloud first, any
// standards CalDAV server otherwise. There is no push: the calendar sync job polls, and a poll
// with nothing new is one `sync-collection` REPORT that answers with the same token.
//
// - Discovery: the configured URL's `current-user-principal`, then its `calendar-home-set` and
//   `calendar-user-address-set`; the home lists the calendars (VEVENT collections only, so
//   reminder lists stay out). iCloud's well-known host redirects to the account's own host.
// - Sync: a full listing is a `sync-collection` with an empty token (or, where a server refuses
//   that, a PROPFIND of the collection and its `sync-token`); changed resources are read with
//   `calendar-multiget`, a page at a time, the hrefs still to read kept in the cursor. A token
//   the server no longer knows is `cursor_expired` (a new round).
// - Writes are conditional on the resource ETag (`If-Match`, `If-None-Match: *` for creates)
//   and change only what they are asked to. An occurrence edit adds an override VEVENT, an
//   occurrence delete an EXDATE. Invitations are the server's (CalDAV scheduling): attendees are
//   emailed by the server, never by a choice of ours.
import { createHash, randomUUID } from 'node:crypto';
import type { RsvpResponse } from '@cophrase/contracts';
import { ProviderError } from '@cophrase/mail-providers';
import type {
  CalendarAdapter,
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
} from '@cophrase/mail-providers/calendar';
import { googleEventIdForClientId } from '@cophrase/mail-providers/google-calendar';
import type { Component } from '../ics/lexer.ts';
import { calAddress } from '../ics/parse.ts';
import { resolveTimeZone } from '../time/index.ts';
import { CalDavHttp, unexpected, type CalDavHttpOptions, type DavReply } from './http.ts';
import {
  applyPatch,
  CALDAV_DEFAULT_REMINDERS,
  CalendarObjectError,
  CLIENT_ID_PROPERTY,
  dropStrayOverrides,
  eventsOf,
  excludeOccurrence,
  finish,
  keyOf,
  memberId,
  newCalendarObject,
  occurrencesOf,
  overrideFor,
  parseCalendarObject,
  partsOf,
  setOwnResponse,
  splitProviderId,
  timeOf,
  type ReadContext,
  type WriteContext,
} from './ical.ts';
import {
  child,
  children,
  escapeXml,
  multistatus,
  NS,
  parseXml,
  textOf,
  type DavResponse,
  type XmlElement,
} from './xml.ts';

/** iCloud's CalDAV entry point; it redirects to the account's own partition host. */
export const ICLOUD_CALDAV_URL = 'https://caldav.icloud.com/';

/** Resources read per `calendar-multiget` (and per sync page). */
export const MULTIGET_BATCH = 50;
export { CALDAV_DEFAULT_REMINDERS } from './ical.ts';

export interface CalDavAdapterOptions extends CalDavHttpOptions {
  /** The CalDAV entry point (a server root, a principal or a calendar home). */
  url: string;
  /** The mailbox address: the account's own, besides its principal's addresses. */
  address: string;
  now?: () => Date;
}

export interface CalDavAccount {
  principal: string;
  home: string;
  /** The principal's `mailto:` addresses, lower case. */
  addresses: string[];
}

const XML_HEAD = '<?xml version="1.0" encoding="utf-8"?>';
const NS_DECL = `xmlns:d="${NS.dav}" xmlns:c="${NS.caldav}" xmlns:a="${NS.apple}" xmlns:cs="${NS.cs}"`;

function propfindBody(props: string): string {
  return `${XML_HEAD}<d:propfind ${NS_DECL}><d:prop>${props}</d:prop></d:propfind>`;
}

function hrefOf(element: XmlElement | undefined): string | null {
  return textOf(child(element, NS.dav, 'href'));
}

/** A calendar collection URL ends with a slash, as servers list them. */
function collectionUrl(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

function resourceUrl(calendarUrl: string, name: string): string {
  return new URL(encodeURIComponent(name), collectionUrl(calendarUrl)).toString();
}

/** The resource name of an href: its last segment, decoded. */
function nameOf(href: string): string {
  const path = new URL(href, 'https://x.invalid').pathname;
  const segment = path.split('/').filter(Boolean).at(-1) ?? '';
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function sameCollection(a: string, b: string): boolean {
  const path = (url: string) => collectionUrl(new URL(url, 'https://x.invalid').pathname);
  return path(a) === path(b);
}

function hexColor(value: string | null): string | null {
  const match = value ? /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(value.trim()) : null;
  return match ? `#${match[1]!.toLowerCase()}` : null;
}

function zoneOfCalendarTimezone(value: string | null): string | null {
  if (!value) return null;
  const tzid = /^TZID:(.+)$/m.exec(value.replace(/\r/g, ''))?.[1]?.trim();
  return resolveTimeZone(tzid) ?? null;
}

interface Cursor {
  v: 1;
  /** The sync token the pending reads belong to (the next incremental request's). */
  t: string;
  /** Hrefs still to read in this round of changes. */
  p?: string[];
  /** The server truncated its answer (507): ask again with `t` before going quiet. */
  a?: true;
}

function encodeCursor(cursor: Cursor): string {
  return JSON.stringify(cursor);
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed = JSON.parse(value) as Cursor;
    if (parsed?.v === 1 && typeof parsed.t === 'string') return parsed;
  } catch {
    // Falls through.
  }
  throw new ProviderError('cursor_expired', 'Unreadable CalDAV cursor');
}

function expiredToken(reply: DavReply): boolean {
  return (
    reply.status === 410 ||
    ((reply.status === 403 || reply.status === 409 || reply.status === 400) &&
      /valid-sync-token/i.test(reply.body))
  );
}

export interface CalDavAdapter extends CalendarAdapter {
  /** The account found at the configured URL (discovery runs once per adapter). */
  account(): Promise<CalDavAccount>;
}

export function createCalDavAdapter(options: CalDavAdapterOptions): CalDavAdapter {
  const http = new CalDavHttp(options);
  const now = options.now ?? (() => new Date());
  const writeContext: WriteContext = { address: options.address, now };
  let discovered: Promise<CalDavAccount> | null = null;

  async function propfind(url: string, depth: 0 | 1, props: string): Promise<DavResponse[]> {
    const reply = await http.request('PROPFIND', url, {
      headers: { depth: String(depth) },
      body: propfindBody(props),
    });
    if (reply.status !== 207) throw unexpected(reply, 'PROPFIND');
    return multistatus(parseXml(reply.body)).responses.map((response) => ({
      ...response,
      href: new URL(response.href, reply.url).toString(),
    }));
  }

  async function discover(): Promise<CalDavAccount> {
    const entry = collectionUrl(options.url);
    let principalHref: string | null = null;
    for (const url of [entry, new URL('/.well-known/caldav', entry).toString()]) {
      const [own] = await propfind(url, 0, '<d:current-user-principal/>').catch(
        (error: unknown) => {
          if (
            error instanceof ProviderError &&
            error.code !== 'network' &&
            error.code !== 'rate_limited'
          ) {
            return [];
          }
          throw error;
        },
      );
      principalHref = hrefOf(child(own?.props, NS.dav, 'current-user-principal'));
      if (principalHref) {
        principalHref = new URL(principalHref, own!.href).toString();
        break;
      }
    }
    if (!principalHref)
      throw new ProviderError('invalid_request', 'No CalDAV account at this address');
    const [principal] = await propfind(
      principalHref,
      0,
      '<c:calendar-home-set/><c:calendar-user-address-set/>',
    );
    const homeHref = hrefOf(child(principal?.props, NS.caldav, 'calendar-home-set'));
    if (!homeHref)
      throw new ProviderError('invalid_request', 'The CalDAV account has no calendars');
    const addresses = children(
      child(principal?.props, NS.caldav, 'calendar-user-address-set'),
      NS.dav,
      'href',
    )
      .map((href) => calAddress(textOf(href) ?? ''))
      .filter((address): address is string => !!address);
    return {
      principal: principalHref,
      home: collectionUrl(new URL(homeHref, principal!.href).toString()),
      addresses,
    };
  }

  function account(): Promise<CalDavAccount> {
    discovered ??= discover();
    discovered.catch(() => {
      discovered = null;
    });
    return discovered;
  }

  async function selfCheck(): Promise<(email: string) => boolean> {
    const own = new Set([options.address.toLowerCase(), ...(await account()).addresses]);
    if (options.username.includes('@')) own.add(options.username.toLowerCase());
    return (email) => own.has(email.toLowerCase());
  }

  interface Resource {
    name: string;
    href: string;
    etag: string | null;
    calendar: Component;
  }

  async function readContext(resource: {
    name: string;
    etag: string | null;
  }): Promise<ReadContext> {
    return { name: resource.name, etag: resource.etag, self: await selfCheck() };
  }

  async function get(calendarUrl: string, name: string): Promise<Resource | null> {
    const href = resourceUrl(calendarUrl, name);
    const reply = await http.request('GET', href, { headers: { accept: 'text/calendar' } });
    if (reply.status === 404 || reply.status === 410) return null;
    if (reply.status !== 200) throw unexpected(reply, 'GET');
    return {
      name,
      href,
      etag: reply.headers.get('etag'),
      calendar: parseCalendarObject(reply.body),
    };
  }

  /** PUT; returns the new ETag (or null when the server sends none), or the refusal status. */
  async function put(
    href: string,
    calendar: Component,
    condition: { ifMatch: string } | { ifNoneMatch: true },
  ): Promise<{ ok: true; etag: string | null } | { ok: false; status: number }> {
    const reply = await http.request('PUT', href, {
      headers: {
        'content-type': 'text/calendar; charset=utf-8',
        ...('ifMatch' in condition ? { 'if-match': condition.ifMatch } : { 'if-none-match': '*' }),
      },
      body: finish(calendar),
    });
    if (reply.status === 200 || reply.status === 201 || reply.status === 204) {
      return { ok: true, etag: reply.headers.get('etag') };
    }
    if (reply.status === 412 || reply.status === 404 || reply.status === 410) {
      return { ok: false, status: reply.status };
    }
    throw unexpected(reply, 'PUT');
  }

  /** The events of a resource after a write (re-read when the server sent no ETag). */
  async function afterWrite(
    calendarUrl: string,
    name: string,
    calendar: Component,
    etag: string | null,
  ): Promise<ProviderEvent[]> {
    if (etag) return eventsOf(calendar, await readContext({ name, etag }));
    const fresh = await get(calendarUrl, name);
    if (!fresh) throw new ProviderError('provider', 'The event vanished after it was written');
    return eventsOf(fresh.calendar, await readContext(fresh));
  }

  async function multiget(
    calendarUrl: string,
    hrefs: string[],
  ): Promise<{ resources: Resource[]; missing: string[] }> {
    if (hrefs.length === 0) return { resources: [], missing: [] };
    const body =
      `${XML_HEAD}<c:calendar-multiget ${NS_DECL}><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      hrefs
        .map((href) => `<d:href>${escapeXml(new URL(href, calendarUrl).pathname)}</d:href>`)
        .join('') +
      `</c:calendar-multiget>`;
    const reply = await http.request('REPORT', collectionUrl(calendarUrl), {
      headers: { depth: '1' },
      body,
    });
    if (reply.status !== 207) throw unexpected(reply, 'calendar-multiget');
    const resources: Resource[] = [];
    const seen = new Set<string>();
    for (const response of multistatus(parseXml(reply.body)).responses) {
      const name = nameOf(response.href);
      const data = textOf(child(response.props, NS.caldav, 'calendar-data'));
      if (!data) continue;
      let calendar: Component;
      try {
        calendar = parseCalendarObject(data);
      } catch {
        continue; // An unreadable object is skipped, as an unreadable message would be.
      }
      seen.add(name);
      resources.push({
        name,
        href: new URL(response.href, reply.url).toString(),
        etag: textOf(child(response.props, NS.dav, 'getetag')),
        calendar,
      });
    }
    return { resources, missing: hrefs.filter((href) => !seen.has(nameOf(href))) };
  }

  async function listing(
    calendarUrl: string,
  ): Promise<{ token: string; hrefs: string[]; truncated: boolean }> {
    // The token first: a change while listing is reported again by the next sync.
    const [own] = await propfind(collectionUrl(calendarUrl), 0, '<d:sync-token/>');
    const token = textOf(child(own?.props, NS.dav, 'sync-token')) ?? '';
    const members = await propfind(collectionUrl(calendarUrl), 1, '<d:getetag/><d:resourcetype/>');
    const hrefs = members
      .filter((m) => !sameCollection(m.href, calendarUrl) && nameOf(m.href).length > 0)
      .filter((m) => !child(child(m.props, NS.dav, 'resourcetype'), NS.dav, 'collection'))
      .map((m) => m.href);
    return { token, hrefs, truncated: false };
  }

  async function syncCollection(
    calendarUrl: string,
    token: string,
  ): Promise<{
    token: string;
    hrefs: string[];
    deletes: ProviderEventDelete[];
    truncated: boolean;
  }> {
    const body =
      `${XML_HEAD}<d:sync-collection ${NS_DECL}><d:sync-token>${escapeXml(token)}</d:sync-token>` +
      `<d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
    const reply = await http.request('REPORT', collectionUrl(calendarUrl), {
      headers: { depth: '1' },
      body,
    });
    if (reply.status !== 207) {
      if (token !== '' && expiredToken(reply)) {
        throw new ProviderError('cursor_expired', 'The CalDAV sync token expired');
      }
      throw unexpected(reply, 'sync-collection');
    }
    const parsed = multistatus(parseXml(reply.body));
    const hrefs: string[] = [];
    const deletes: ProviderEventDelete[] = [];
    let truncated = false;
    for (const response of parsed.responses) {
      const href = new URL(response.href, reply.url).toString();
      if (sameCollection(href, calendarUrl)) {
        if (response.status === 507) truncated = true;
        continue;
      }
      const name = nameOf(href);
      if (!name) continue;
      if (response.status === 404 || response.status === 410) {
        deletes.push({ providerId: name, reason: 'deleted' });
      } else hrefs.push(href);
    }
    return { token: parsed.syncToken ?? token, hrefs, deletes, truncated };
  }

  async function page(
    calendarUrl: string,
    cursor: Cursor,
    deletes: ProviderEventDelete[],
  ): Promise<CalendarSyncResult> {
    const pending = cursor.p ?? [];
    const batch = pending.slice(0, MULTIGET_BATCH);
    const rest = pending.slice(MULTIGET_BATCH);
    const { resources, missing } = await multiget(calendarUrl, batch);
    const upserts: ProviderEvent[] = [];
    for (const resource of resources) {
      try {
        upserts.push(...eventsOf(resource.calendar, await readContext(resource)));
      } catch (error) {
        if (!(error instanceof CalendarObjectError)) throw error;
      }
    }
    // Listed, then gone before it was read: deleted.
    for (const href of missing) deletes.push({ providerId: nameOf(href), reason: 'deleted' });
    const next: Cursor = {
      v: 1,
      t: cursor.t,
      ...(rest.length > 0 ? { p: rest } : {}),
      ...(cursor.a ? { a: true } : {}),
    };
    return {
      upserts,
      deletes,
      cursor: encodeCursor(next),
      more: rest.length > 0 || cursor.a === true,
    };
  }

  async function sync(
    calendar: ProviderCalendar,
    cursorText: string | null,
  ): Promise<CalendarSyncResult> {
    const calendarUrl = calendar.providerId;
    const cursor = cursorText === null ? null : decodeCursor(cursorText);
    if (cursor?.p && cursor.p.length > 0) return page(calendarUrl, cursor, []);
    if (cursor === null) {
      let first: { token: string; hrefs: string[]; truncated: boolean };
      try {
        const answer = await syncCollection(calendarUrl, '');
        first = answer;
      } catch (error) {
        // Servers without an initial sync-collection: list the collection instead.
        if (!(error instanceof ProviderError) || error.code !== 'invalid_request') throw error;
        first = await listing(calendarUrl);
      }
      return page(
        calendarUrl,
        {
          v: 1,
          t: first.token,
          ...(first.hrefs.length > 0 ? { p: first.hrefs } : {}),
          ...(first.truncated ? { a: true } : {}),
        },
        [],
      );
    }
    const delta = await syncCollection(calendarUrl, cursor.t);
    if (delta.hrefs.length === 0 && delta.deletes.length === 0 && !delta.truncated) {
      // Nothing new: the same cursor when the token did not move either.
      return {
        upserts: [],
        deletes: [],
        cursor: encodeCursor({ v: 1, t: delta.token }),
        more: false,
      };
    }
    return page(
      calendarUrl,
      {
        v: 1,
        t: delta.token,
        ...(delta.hrefs.length > 0 ? { p: delta.hrefs } : {}),
        ...(delta.truncated ? { a: true } : {}),
      },
      delta.deletes,
    );
  }

  /** The virtual occurrence of a series at `key` (no override), or null when it has none. */
  function occurrenceAt(master: ProviderEvent, key: string): ProviderEvent | null {
    const at = /^\d{4}-\d{2}-\d{2}$/.test(key) ? Date.parse(`${key}T00:00:00Z`) : Date.parse(key);
    if (Number.isNaN(at)) return null;
    const found = (
      occurrencesOf(master, new Date(at - 2 * 86_400_000), new Date(at + 2 * 86_400_000)) ?? []
    ).find((occurrence) => occurrence.key === key);
    if (!found) return null;
    return {
      ...master,
      providerId: memberId(master.providerId, found.start),
      kind: 'occurrence',
      recurrence: null,
      seriesProviderId: master.providerId,
      originalStart: found.start,
      start: found.start,
      end: found.end,
    };
  }

  async function eventAt(
    calendarUrl: string,
    providerId: string,
  ): Promise<{ resource: Resource; events: ProviderEvent[]; event: ProviderEvent } | null> {
    const { name, key } = splitProviderId(providerId);
    const resource = await get(calendarUrl, name);
    if (!resource) return null;
    const events = eventsOf(resource.calendar, await readContext(resource));
    const event =
      key === null
        ? events.find((e) => e.providerId === name)
        : events.find((e) => e.providerId === providerId);
    if (event) return { resource, events, event };
    if (key === null) return null;
    const master = events.find((e) => e.kind === 'master');
    const occurrence = master ? occurrenceAt(master, key) : null;
    return occurrence ? { resource, events, event: occurrence } : null;
  }

  async function getEvent(ref: ProviderEventRef): Promise<ProviderEvent | null> {
    return (await eventAt(ref.calendarProviderId, ref.providerId))?.event ?? null;
  }

  async function getSeries(ref: ProviderEventRef): Promise<ProviderSeries | null> {
    const resource = await get(ref.calendarProviderId, splitProviderId(ref.providerId).name);
    if (!resource) return null;
    const events = eventsOf(resource.calendar, await readContext(resource));
    const master = events.find((e) => e.kind === 'master');
    if (!master) return null;
    const { master: vevent } = partsOf(resource.calendar);
    const cancelledOccurrences: ProviderEventTime[] = [];
    for (const entry of vevent?.properties ?? []) {
      if (entry.name !== 'EXDATE') continue;
      for (const value of entry.value.split(',')) {
        try {
          cancelledOccurrences.push(timeOf({ ...entry, value }));
        } catch {
          // An unreadable EXDATE value is skipped.
        }
      }
    }
    return {
      master,
      exceptions: events.filter((e) => e.kind === 'exception'),
      cancelledOccurrences,
    };
  }

  async function resolveInstance(
    masterRef: ProviderEventRef,
    originalStart: ProviderEventTime,
  ): Promise<ProviderEvent | null> {
    return getEvent({
      calendarProviderId: masterRef.calendarProviderId,
      providerId: `${splitProviderId(masterRef.providerId).name}#${keyOf(originalStart)}`,
    });
  }

  function nameForUid(uid: string): string {
    const safe = uid.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 200);
    return `${safe}.ics`;
  }

  async function findByClientId(
    calendarUrl: string,
    clientId: string,
  ): Promise<ProviderEvent | null> {
    const ours = (event: ProviderEvent) => event.clientId === clientId && !event.seriesProviderId;
    // Our creates are named after the client id: one GET.
    const uid = googleEventIdForClientId(clientId);
    const resource = uid ? await get(calendarUrl, nameForUid(uid)) : null;
    if (resource) {
      const found = eventsOf(resource.calendar, await readContext(resource)).find(ours);
      if (found) return found;
    }
    // Otherwise a query on our property (a server that ignores the filter answers with more;
    // the match is checked here either way).
    const body =
      `${XML_HEAD}<c:calendar-query ${NS_DECL}><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">` +
      `<c:prop-filter name="${CLIENT_ID_PROPERTY}"><c:text-match collation="i;octet">${escapeXml(clientId)}</c:text-match></c:prop-filter>` +
      `</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const reply = await http.request('REPORT', collectionUrl(calendarUrl), {
      headers: { depth: '1' },
      body,
    });
    if (reply.status !== 207) return null;
    for (const response of multistatus(parseXml(reply.body)).responses) {
      const data = textOf(child(response.props, NS.caldav, 'calendar-data'));
      if (!data || !data.includes(clientId)) continue;
      try {
        const context = await readContext({
          name: nameOf(response.href),
          etag: textOf(child(response.props, NS.dav, 'getetag')),
        });
        const found = eventsOf(parseCalendarObject(data), context).find(ours);
        if (found) return found;
      } catch {
        // Unreadable: not ours.
      }
    }
    return null;
  }

  async function insert(
    calendarUrl: string,
    input: ProviderEventInput,
    insertOptions: InsertOptions,
  ): Promise<InsertResult> {
    // The module chose the resource name (`<id>.ics`); the UID is the name without it.
    const uid =
      insertOptions.providerEventId?.replace(/\.ics$/, '') ??
      googleEventIdForClientId(insertOptions.clientId) ??
      randomUUID();
    const name = nameForUid(uid);
    const calendar = newCalendarObject(uid, input, insertOptions.clientId, writeContext);
    const written = await put(resourceUrl(calendarUrl, name), calendar, { ifNoneMatch: true });
    if (written.ok) {
      const [event] = await afterWrite(calendarUrl, name, calendar, written.etag);
      return { event: event!, created: true };
    }
    // Already there: our own earlier create (a lost response) or a clash with another event.
    const resource = await get(calendarUrl, name);
    const existing = resource
      ? eventsOf(resource.calendar, await readContext(resource)).find(
          (event) => event.clientId === insertOptions.clientId && !event.seriesProviderId,
        )
      : undefined;
    if (existing) return { event: existing, created: false };
    throw new ProviderError('invalid_request', 'An event with this id exists already', null, {
      status: 412,
    });
  }

  /** Reads, edits and writes back a resource under its ETag. */
  async function edit(
    ref: ProviderEventRef,
    ifMatch: string | undefined,
    change: (resource: Resource, events: ProviderEvent[]) => boolean,
  ): Promise<
    | { status: 'ok'; events: ProviderEvent[] }
    | { status: 'precondition_failed' }
    | { status: 'gone' }
  > {
    const { name } = splitProviderId(ref.providerId);
    const resource = await get(ref.calendarProviderId, name);
    if (!resource) return { status: 'gone' };
    if (ifMatch && resource.etag && ifMatch !== resource.etag)
      return { status: 'precondition_failed' };
    const events = eventsOf(resource.calendar, await readContext(resource));
    if (!change(resource, events)) return { status: 'gone' };
    const condition = resource.etag ? { ifMatch: resource.etag } : { ifMatch: '*' };
    const written = await put(resource.href, resource.calendar, condition);
    if (!written.ok)
      return written.status === 412 ? { status: 'precondition_failed' } : { status: 'gone' };
    return {
      status: 'ok',
      events: await afterWrite(ref.calendarProviderId, name, resource.calendar, written.etag),
    };
  }

  function pick(events: ProviderEvent[], providerId: string): ProviderEvent | null {
    return events.find((event) => event.providerId === providerId) ?? null;
  }

  async function patch(
    ref: ProviderEventRef,
    fields: ProviderEventPatch,
    patchOptions: { ifMatch?: string },
  ): Promise<PatchResult> {
    const { key } = splitProviderId(ref.providerId);
    const outcome = await edit(ref, patchOptions.ifMatch, (resource, events) => {
      const { master } = partsOf(resource.calendar);
      if (key === null) {
        if (!master) return false;
        applyPatch(master, fields, writeContext);
        if (fields.recurrence !== undefined || fields.start !== undefined) {
          const masterEvent = eventsOf(
            { ...resource.calendar },
            { name: resource.name, etag: null, self: () => false },
          )[0];
          if (masterEvent?.kind === 'master') dropStrayOverrides(resource.calendar, masterEvent);
        }
        return true;
      }
      const target = events.find((e) => e.providerId === ref.providerId);
      const seriesMaster = events.find((e) => e.kind === 'master');
      const occurrence = target ?? (seriesMaster ? occurrenceAt(seriesMaster, key) : null);
      if (!occurrence) return false;
      const override = overrideFor(resource.calendar, key, occurrence, writeContext);
      applyPatch(override, fields, writeContext);
      return true;
    });
    if (outcome.status !== 'ok') return outcome;
    const event = pick(outcome.events, ref.providerId);
    if (!event) throw new ProviderError('provider', 'The edited event is missing after the write');
    return { status: 'ok', event };
  }

  async function remove(ref: ProviderEventRef): Promise<DeleteResult> {
    const { name, key } = splitProviderId(ref.providerId);
    if (key === null) {
      const reply = await http.request('DELETE', resourceUrl(ref.calendarProviderId, name));
      if (reply.status === 404 || reply.status === 410) return { status: 'gone' };
      if (reply.status >= 200 && reply.status < 300) return { status: 'deleted' };
      throw unexpected(reply, 'DELETE');
    }
    const outcome = await edit(ref, undefined, (resource, events) => {
      const master = events.find((e) => e.kind === 'master');
      const live =
        events.some((e) => e.providerId === ref.providerId && e.status !== 'cancelled') ||
        (master ? occurrenceAt(master, key) !== null : false);
      return live && excludeOccurrence(resource.calendar, key, writeContext);
    });
    if (outcome.status === 'precondition_failed') return remove(ref);
    return outcome.status === 'ok' ? { status: 'deleted' } : { status: 'gone' };
  }

  async function respond(ref: ProviderEventRef, response: RsvpResponse): Promise<ProviderEvent> {
    const { key } = splitProviderId(ref.providerId);
    const self = await selfCheck();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let invited = true;
      const outcome = await edit(ref, undefined, (resource, events) => {
        const vevents =
          key === null
            ? resource.calendar.components.filter((c) => c.name === 'VEVENT')
            : (() => {
                const seriesMaster = events.find((e) => e.kind === 'master');
                const occurrence =
                  events.find((e) => e.providerId === ref.providerId) ??
                  (seriesMaster ? occurrenceAt(seriesMaster, key) : null);
                return occurrence
                  ? [overrideFor(resource.calendar, key, occurrence, writeContext)]
                  : [];
              })();
        if (vevents.length === 0) return false;
        invited = setOwnResponse(vevents, self, response, writeContext);
        return invited;
      });
      if (!invited)
        throw new ProviderError('invalid_request', 'This account is not invited to the event');
      if (outcome.status === 'gone') throw new ProviderError('not_found', 'Event not found');
      if (outcome.status === 'precondition_failed') continue;
      const event = pick(outcome.events, ref.providerId);
      if (event) return event;
      throw new ProviderError('provider', 'The answered event is missing after the write');
    }
    throw new ProviderError('provider', 'The event kept changing while answering');
  }

  async function importIcs(calendarUrl: string, ics: string): Promise<ProviderEvent> {
    let calendar: Component;
    try {
      calendar = parseCalendarObject(ics);
    } catch {
      throw new ProviderError('invalid_request', 'Unreadable invitation');
    }
    // An iTIP REQUEST is stored as a plain calendar object.
    calendar.properties = calendar.properties.filter((entry) => entry.name !== 'METHOD');
    // Our own markers come only from our creates: an invitation carrying them is not ours.
    for (const component of calendar.components) {
      component.properties = component.properties.filter(
        (entry) => !entry.name.startsWith('X-COPHRASE-'),
      );
    }
    const uid = calendar.components
      .find((c) => c.name === 'VEVENT')
      ?.properties.find((p) => p.name === 'UID')
      ?.value.trim();
    if (!uid) throw new ProviderError('invalid_request', 'The invitation has no UID');
    const organizer = organizerOf(calendar);
    // The readable name first; a name taken by another event (sanitizing can collide) falls
    // back to one derived from the whole UID, which no other UID shares.
    const names = [
      nameForUid(uid),
      `${createHash('sha256').update(uid).digest('hex').slice(0, 40)}.ics`,
    ];
    for (const name of names) {
      const href = resourceUrl(calendarUrl, name);
      let written = await put(href, calendar, { ifNoneMatch: true });
      if (!written.ok && written.status === 412) {
        const existing = await get(calendarUrl, name);
        // An update of the same invitation replaces it: the same UID from the same organizer.
        // Anything else at that name is another event and is never overwritten.
        if (!existing || !sameInvitation(existing.calendar, uid, organizer)) continue;
        written = await put(href, calendar, { ifMatch: existing.etag ?? '*' });
      }
      if (!written.ok) break;
      const events = await afterWrite(calendarUrl, name, calendar, written.etag);
      return events[0]!;
    }
    throw new ProviderError('provider', 'The invitation could not be added');
  }

  function organizerOf(calendar: Component): string | null {
    const line = calendar.components
      .find((c) => c.name === 'VEVENT')
      ?.properties.find((p) => p.name === 'ORGANIZER');
    return line ? (calAddress(line.value)?.toLowerCase() ?? null) : null;
  }

  function sameInvitation(calendar: Component, uid: string, organizer: string | null): boolean {
    const vevents = calendar.components.filter((c) => c.name === 'VEVENT');
    if (vevents.length === 0) return false;
    const uids = vevents.map((c) => c.properties.find((p) => p.name === 'UID')?.value.trim());
    return uids.every((value) => value === uid) && organizerOf(calendar) === organizer;
  }

  async function instancesInRange(
    calendar: ProviderCalendar,
    from: Date,
    to: Date,
  ): Promise<ProviderEvent[]> {
    const stampOf = (date: Date) =>
      date
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');
    const body =
      `${XML_HEAD}<c:calendar-query ${NS_DECL}><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">` +
      `<c:time-range start="${stampOf(from)}" end="${stampOf(to)}"/></c:comp-filter></c:comp-filter></c:filter>` +
      `</c:calendar-query>`;
    const reply = await http.request('REPORT', collectionUrl(calendar.providerId), {
      headers: { depth: '1' },
      body,
    });
    if (reply.status !== 207) throw unexpected(reply, 'calendar-query');
    const out: ProviderEvent[] = [];
    const startOf = (time: ProviderEventTime) =>
      'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
    const overlaps = (event: ProviderEvent) =>
      startOf(event.start) < to.getTime() && startOf(event.end) > from.getTime();
    for (const response of multistatus(parseXml(reply.body)).responses) {
      const data = textOf(child(response.props, NS.caldav, 'calendar-data'));
      if (!data) continue;
      let events: ProviderEvent[];
      try {
        events = eventsOf(
          parseCalendarObject(data),
          await readContext({
            name: nameOf(response.href),
            etag: textOf(child(response.props, NS.dav, 'getetag')),
          }),
        );
      } catch {
        continue;
      }
      const master = events.find((e) => e.kind === 'master');
      if (!master) {
        out.push(...events.filter(overlaps));
        continue;
      }
      const overrides = new Map(
        events.filter((e) => e.seriesProviderId).map((e) => [keyOf(e.originalStart!), e]),
      );
      for (const occurrence of occurrencesOf(
        master,
        new Date(from.getTime() - 86_400_000),
        new Date(to.getTime() + 86_400_000),
      ) ?? []) {
        const override = overrides.get(occurrence.key);
        overrides.delete(occurrence.key);
        const event = override ?? {
          ...master,
          providerId: memberId(master.providerId, occurrence.start),
          kind: 'occurrence' as const,
          recurrence: null,
          seriesProviderId: master.providerId,
          originalStart: occurrence.start,
          start: occurrence.start,
          end: occurrence.end,
        };
        if (overlaps(event)) out.push(event);
      }
      // Overrides moved into the range from an occurrence outside it.
      for (const override of overrides.values()) if (overlaps(override)) out.push(override);
    }
    return out;
  }

  async function listCalendars(): Promise<ProviderCalendar[]> {
    const { home } = await account();
    const members = await propfind(
      home,
      1,
      '<d:resourcetype/><d:displayname/><a:calendar-color/><a:calendar-order/>' +
        '<c:supported-calendar-component-set/><d:current-user-privilege-set/><c:calendar-timezone/>',
    );
    const found: Array<ProviderCalendar & { order: number }> = [];
    for (const member of members) {
      const types = child(member.props, NS.dav, 'resourcetype');
      if (!child(types, NS.caldav, 'calendar')) continue;
      const components = children(
        child(member.props, NS.caldav, 'supported-calendar-component-set'),
        NS.caldav,
        'comp',
      ).map((c) => c.attrs.get('name')?.toUpperCase());
      if (components.length > 0 && !components.includes('VEVENT')) continue;
      const privileges = children(
        child(member.props, NS.dav, 'current-user-privilege-set'),
        NS.dav,
        'privilege',
      ).flatMap((p) => p.children.map((c) => c.name));
      const writable =
        privileges.length === 0 ||
        privileges.some((p) => p === 'all' || p === 'write' || p === 'write-content');
      const shared = !!child(types, NS.cs, 'shared');
      const order = Number(
        textOf(child(member.props, NS.apple, 'calendar-order')) ?? Number.MAX_SAFE_INTEGER,
      );
      found.push({
        providerId: collectionUrl(member.href),
        name: textOf(child(member.props, NS.dav, 'displayname')) ?? nameOf(member.href),
        color: hexColor(textOf(child(member.props, NS.apple, 'calendar-color'))),
        timeZone: zoneOfCalendarTimezone(
          textOf(child(member.props, NS.caldav, 'calendar-timezone')),
        ),
        accessRole: writable ? (shared ? 'writer' : 'owner') : 'reader',
        isPrimary: false,
        conferenceTypes: [],
        defaultReminders: [...CALDAV_DEFAULT_REMINDERS],
        order: Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER,
      });
    }
    // The first calendar the account owns (the server's order, then its address) is primary.
    const owned = found
      .filter((c) => c.accessRole === 'owner')
      .sort((a, b) => a.order - b.order || a.providerId.localeCompare(b.providerId));
    if (owned[0]) owned[0].isPrimary = true;
    return found.map(({ order: _order, ...calendar }) => calendar);
  }

  const capabilities: CalendarProviderCapabilities = {
    conference: null,
    sendUpdatesChoice: false,
    ifMatch: true,
    windowed: false,
    importIcs: true,
  };

  return {
    provider: 'caldav',
    account,
    listCalendars,
    sync,
    getEvent,
    getSeries,
    resolveInstance,
    findByClientId,
    insert,
    patch: (ref, fields, patchOptions) => patch(ref, fields, patchOptions),
    delete: (ref) => remove(ref),
    respond: (ref, response) => respond(ref, response),
    importIcs,
    instancesInRange,
    capabilities: () => capabilities,
    close: () => Promise.resolve(),
  };
}

export { CLIENT_ID_PROPERTY };
