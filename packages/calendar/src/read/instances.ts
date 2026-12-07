// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/calendar/instances`: the instances of a window (≤ 400 days) over the caller's live
// calendars (all visible ones, or the given ids).
//
// - Google (all-time storage): singles and exceptions overlapping the window, plus each master
//   whose series reaches it (`series_end_at`) expanded locally, minus exceptions and cancelled
//   occurrences keyed by original start; exceptions whose original start is no occurrence of the
//   series (orphans) show as standalone events. A read loads only the ids and versions of those
//   masters; their rows, expansions and built instances come from the series cache (keyed by
//   master version), and only the members (exceptions, cancellations) that can touch the window
//   are read: shown in it, or with an original start in it. A series local expansion refuses
//   (`invalid_recurrence`, `unsupported_rule`, `iteration_cap`) reads the window's instances from
//   the provider (cached like read-through); offline it shows its first instance marked not
//   editable and the answer is `partial`.
// - Graph (window storage): stored singles, occurrences and exceptions; the parts of the range
//   outside the stored window are read from the provider (`instancesInRange`, not stored, cached
//   for the session, deduped by provider id against stored rows so an event that moved never
//   shows twice); offline those parts are missing and the answer is `partial`.
// - `workingLocation` events are left out unless the user shows them; `freeBusyReader` calendars
//   serve busy blocks without details.
import { organizationScope, trustedScope } from '@cophrase/db';
import { createHash } from 'node:crypto';
import type {
  CalendarInstance,
  CalendarInstancesResponse,
  EventAttendee,
  EventPerson,
  EventTime,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import { idFromUuid, type Id } from '@cophrase/ids';
import { accessibleMailboxes, type MailboxRow } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import type { ProviderEvent, ProviderEventTime } from '@cophrase/mail-providers/calendar';
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  busyOnly,
  canEdit,
  conferenceOf,
  endOf,
  liveCalendars,
  originalStartOf,
  startOf,
  type CalendarRow,
  type EventRow,
} from '../entities.ts';
import { providerValues } from '../reconcile.ts';
import { calendarPreferences, events } from '../schema.ts';
import { providerCalendarOf } from '../sync/calendars.ts';
import {
  originalStartKey,
  overlapsWindow,
  overlayExceptions,
  type ExceptionInput,
  type ExpandWindow,
  type SeriesInput,
  type Occurrence,
} from '../time/index.ts';
import { addDays } from '../time/local.ts';
import type { ExpansionCache, ReadThroughCache, SeriesKey } from './cache.ts';
import { calendarSettings } from './settings.ts';

/** Reasons local expansion refuses a valid-looking series: read its window from the provider. */
const PROVIDER_REASONS = new Set(['invalid_recurrence', 'unsupported_rule', 'iteration_cap']);

/** Reads from the provider; throws (or rejects) when it cannot be reached. */
export interface ProviderReader {
  instancesInRange(
    mailbox: MailboxRow,
    calendar: CalendarRow,
    from: Date,
    to: Date,
  ): Promise<ProviderEvent[]>;
  /** A series' instances in a range (Google: the calendar's expanded listing, filtered). */
  seriesInstances(
    mailbox: MailboxRow,
    calendar: CalendarRow,
    masterProviderId: string,
    from: Date,
    to: Date,
  ): Promise<ProviderEvent[]>;
}

export interface ReadDeps {
  expansions: ExpansionCache;
  readThrough: ReadThroughCache;
  provider?: ProviderReader;
}

export interface InstanceQuery {
  from: Date;
  to: Date;
  calendarIds?: readonly Id<'cal'>[];
  /** Calendars set to `includeInToday` only (today's agenda); default all visible. */
  todayOnly?: boolean;
  /** Calendars set to `useForAvailability` only. */
  availabilityOnly?: boolean;
}

/** An instance with the details the context and availability reads use. */
export interface InstanceItem {
  instance: CalendarInstance;
  attendees: readonly EventAttendee[];
  organizer: EventPerson | null;
  icalUid: string | null;
  /** The row's own status and response (busy-only instances hide neither). */
  selfResponse: CalendarInstance['selfResponse'];
}

export interface InstanceRead {
  items: InstanceItem[];
  partial: boolean;
}

/** A stable `cev_` id for a read-through event (it has no local row). */
export function readThroughId(calendarId: string, providerId: string): Id<'cev'> {
  const hex = createHash('sha256').update(`${calendarId}\u0000${providerId}`).digest('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return idFromUuid('cev', uuid);
}

function instantMs(time: EventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

/** The columns the read path uses (no description, provider state or sync bookkeeping). */
const READ_FIELDS = [
  'id',
  'calendarId',
  'kind',
  'eventType',
  'status',
  'summary',
  'location',
  'organizer',
  'selfResponse',
  'attendees',
  'conference',
  'transparency',
  'visibility',
  'pendingFields',
  'revision',
  'guestsCanModify',
  'providerDraft',
  'icalUid',
  'providerEventId',
  'providerSeriesId',
  'recurringEventId',
  'recurrence',
  'startAt',
  'endAt',
  'startDate',
  'endDate',
  'timeZone',
  'originalStartAt',
  'originalStartDate',
] as const satisfies readonly (keyof EventRow)[];

/** An event row as the read path loads it. */
export type ReadRow = Pick<EventRow, (typeof READ_FIELDS)[number]>;

const readColumns = Object.fromEntries(READ_FIELDS.map((field) => [field, events[field]])) as {
  [K in (typeof READ_FIELDS)[number]]: (typeof events)[K];
};

/** A master's cache version: its revision and its pending fields (recomputed without one). */
function versionOf(row: Pick<EventRow, 'revision' | 'pendingFields'>): string {
  return `${row.revision}:${row.pendingFields.join(',')}`;
}

/**
 * An instance with its start in epoch ms (sort key) and, once serialized, its JSON. Entries of
 * series occurrences are shared through the series cache; the item never changes, so the JSON
 * is reused by every later read of the same master version and window.
 */
interface Entry {
  item: InstanceItem;
  at: number;
  /** `instance.instanceKey` (sort tie-break and dedupe). */
  key: string;
  json?: string;
}

function entryOf(item: InstanceItem): Entry {
  return { item, at: instantMs(item.instance.start), key: item.instance.instanceKey };
}

/** Ids per query when loading rows by id (bounded bind parameters). */
const ID_CHUNK = 500;

interface BuildInput {
  key: string;
  eventId: Id<'cev'>;
  row: Pick<
    EventRow,
    | 'eventType'
    | 'status'
    | 'summary'
    | 'location'
    | 'organizer'
    | 'selfResponse'
    | 'attendees'
    | 'conference'
    | 'transparency'
    | 'visibility'
    | 'pendingFields'
    | 'revision'
    | 'guestsCanModify'
    | 'providerDraft'
    | 'kind'
    | 'icalUid'
  >;
  calendar: CalendarRow;
  start: EventTime;
  end: EventTime;
  originalStart: EventTime | null;
  recurring: boolean;
  seriesEditable: boolean;
  readThrough: boolean;
}

function build(input: BuildInput): InstanceItem {
  const { row, calendar } = input;
  const hidden = busyOnly(calendar);
  const instance: CalendarInstance = {
    instanceKey: input.key,
    eventId: input.eventId,
    calendarId: calendar.id,
    mailboxId: calendar.mailboxId,
    eventType: row.eventType,
    status: row.status,
    summary: hidden ? '' : row.summary,
    location: hidden ? null : row.location,
    start: input.start,
    end: input.end,
    originalStart: input.originalStart,
    recurring: input.recurring,
    seriesEditable: input.seriesEditable,
    organizer: hidden ? null : row.organizer,
    selfResponse: row.selfResponse,
    attendeeCount: hidden ? 0 : row.attendees.length,
    conference: hidden ? null : conferenceOf(row),
    transparency: row.transparency,
    visibility: row.visibility,
    busyOnly: hidden,
    readThrough: input.readThrough,
    canEdit: !input.readThrough && canEdit(row, calendar),
    pendingFields: input.readThrough ? [] : row.pendingFields,
    revision: row.revision,
  };
  return {
    instance,
    attendees: row.attendees,
    organizer: row.organizer,
    icalUid: row.icalUid,
    selfResponse: row.selfResponse,
  };
}

function memberKey(row: ReadRow): string {
  const original = originalStartOf(row);
  const base = row.recurringEventId ?? row.id;
  return original ? `${base}:${originalStartKey(original)}` : row.id;
}

/** A stored single, exception or occurrence as an instance. */
function fromRow(row: ReadRow, calendar: CalendarRow): InstanceItem {
  return build({
    key: row.kind === 'single' ? row.id : memberKey(row),
    eventId: row.id,
    row,
    calendar,
    start: startOf(row),
    end: endOf(row),
    originalStart: originalStartOf(row),
    recurring: row.kind !== 'single',
    seriesEditable: row.kind !== 'single',
    readThrough: false,
  });
}

function occurrenceTimes(
  occurrence: Occurrence,
  zone: string | null,
): { start: EventTime; end: EventTime } {
  return occurrence.kind === 'date'
    ? { start: { date: occurrence.start }, end: { date: occurrence.end } }
    : {
        start: { instant: occurrence.start.toISOString(), timeZone: zone },
        end: { instant: occurrence.end.toISOString(), timeZone: zone },
      };
}

function providerTime(time: ProviderEventTime, zone: string | null): EventTime {
  return 'date' in time
    ? { date: time.date }
    : { instant: new Date(time.instant).toISOString(), timeZone: zone };
}

/** A provider event read through (not stored) as an instance. */
function fromProvider(
  event: ProviderEvent,
  calendar: CalendarRow,
  master: ReadRow | undefined,
  seriesEditable: boolean,
): InstanceItem {
  const values = providerValues(event);
  const original = event.originalStart ? providerTime(event.originalStart, values.timeZone) : null;
  const eventId = master?.id ?? readThroughId(calendar.id, event.providerId);
  const key = original ? `${eventId}:${originalStartKey(original)}` : eventId;
  return build({
    key,
    eventId,
    row: { ...values, pendingFields: [], revision: master?.revision ?? 0 },
    calendar,
    start: providerTime(event.start, values.timeZone),
    end: providerTime(event.end, values.timeZone),
    originalStart: original,
    recurring: event.seriesProviderId !== null || event.kind !== 'single',
    seriesEditable,
    readThrough: true,
  });
}

/** Rows (not masters) overlapping a window: timed by instants, all-day by dates with a day of slack. */
function overlapping(calendarIds: Id<'cal'>[], window: ExpandWindow) {
  const fromDate = addDays(window.from.toISOString().slice(0, 10), -1);
  const toDate = addDays(window.to.toISOString().slice(0, 10), 1);
  return and(
    inArray(events.calendarId, calendarIds),
    ne(events.kind, 'master'),
    ne(events.kind, 'cancelled'),
    ne(events.status, 'cancelled'),
    or(
      and(
        isNotNull(events.startAt),
        lt(events.startAt, window.to),
        or(gt(events.endAt, window.from), gte(events.startAt, window.from)),
      ),
      and(isNotNull(events.startDate), lt(events.startDate, toDate), gt(events.endDate, fromDate)),
    ),
  );
}

/** Masters whose series may reach the window. */
function mastersReaching(calendarIds: Id<'cal'>[], window: ExpandWindow) {
  const toDate = addDays(window.to.toISOString().slice(0, 10), 1);
  return and(
    inArray(events.calendarId, calendarIds),
    eq(events.kind, 'master'),
    ne(events.status, 'cancelled'),
    or(isNull(events.seriesEndAt), gt(events.seriesEndAt, window.from)),
    or(lt(events.startAt, window.to), lte(events.startDate, toDate)),
  );
}

/**
 * Exceptions and cancellations whose original start may fall in the window or start an
 * occurrence that overlaps it (`span`: the longest series duration, plus slack for DST and
 * all-day zones). Members shown in the window by their own times come with the overlapping rows.
 */
function membersStartingNear(calendarIds: Id<'cal'>[], window: ExpandWindow, spanMs: number) {
  const slack = 2 * 86_400_000;
  const from = new Date(window.from.getTime() - spanMs - slack);
  const fromDate = from.toISOString().slice(0, 10);
  const toDate = addDays(window.to.toISOString().slice(0, 10), 2);
  return and(
    inArray(events.calendarId, calendarIds),
    inArray(events.kind, ['exception', 'cancelled']),
    isNotNull(events.providerSeriesId),
    or(
      and(gte(events.originalStartAt, from), lt(events.originalStartAt, window.to)),
      and(gte(events.originalStartDate, fromDate), lt(events.originalStartDate, toDate)),
    ),
  );
}

/** A series' duration in ms (all-day: whole days). */
function durationMs(row: ReadRow): number {
  if (row.startAt && row.endAt) return Math.max(0, row.endAt.getTime() - row.startAt.getTime());
  if (row.startDate && row.endDate) {
    return Math.max(
      0,
      Date.parse(`${row.endDate}T00:00:00Z`) - Date.parse(`${row.startDate}T00:00:00Z`),
    );
  }
  return 0;
}

const masterKey = (calendarId: string, providerId: string) => `${calendarId}\u0000${providerId}`;

interface ListedMaster {
  row: ReadRow;
  key: SeriesKey;
}

/**
 * The rows of the masters reaching a window: ids and versions from the database (one
 * aggregated value, `id:revision:pending,fields` per line), rows from the series cache, missing
 * or changed ones loaded (and kept under their own version).
 */
async function mastersOf(
  db: Executor,
  organizationId: ScopeOrganizationId,
  calendarIds: Id<'cal'>[],
  window: ExpandWindow,
  cache: ExpansionCache,
): Promise<ListedMaster[]> {
  const [listing] = await db
    .select({
      list: sql<
        string | null
      >`string_agg(${events.id} || ':' || ${events.revision} || ':' || array_to_string(${events.pendingFields}, ','), E'\n')`,
    })
    .from(events)
    .where(organizationScope(organizationId).where(events, mastersReaching(calendarIds, window)));
  const masters: ListedMaster[] = [];
  const missing: Id<'cev'>[] = [];
  for (const line of listing?.list ? listing.list.split('\n') : []) {
    const colon = line.indexOf(':');
    const key = { id: line.slice(0, colon), version: line.slice(colon + 1) };
    const row = cache.row<ReadRow>(key);
    if (row) masters.push({ row, key });
    else missing.push(key.id as Id<'cev'>);
  }
  for (let i = 0; i < missing.length; i += ID_CHUNK) {
    const loaded = await db
      .select(readColumns)
      .from(events)
      .where(
        organizationScope(organizationId).where(
          events,
          inArray(events.id, missing.slice(i, i + ID_CHUNK)),
          eq(events.kind, 'master'),
          ne(events.status, 'cancelled'),
        ),
      );
    for (const row of loaded) {
      // Keyed by the loaded row's own version (it may be newer than the listed one).
      const key = { id: row.id, version: versionOf(row) };
      cache.keepRow(key, row);
      masters.push({ row, key });
    }
  }
  return masters;
}

async function visibleCalendars(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  query: InstanceQuery,
): Promise<{ calendars: CalendarRow[]; mailboxes: Map<Id<'mbx'>, MailboxRow> }> {
  const accessible = await accessibleMailboxes(ctx, db);
  const ids = accessible.map((mailbox) => mailbox.id);
  let rows = await liveCalendars(db, ctx.organizationId, ids);
  if (query.calendarIds) {
    const wanted = new Set(query.calendarIds);
    rows = rows.filter((row) => wanted.has(row.id));
  }
  if (rows.length > 0) {
    const prefs = await db
      .select()
      .from(calendarPreferences)
      .where(
        organizationScope(ctx).where(
          calendarPreferences,
          and(
            eq(calendarPreferences.userId, ctx.userId),
            inArray(
              calendarPreferences.calendarId,
              rows.map((row) => row.id),
            ),
          ),
        ),
      );
    const byCalendar = new Map(prefs.map((pref) => [pref.calendarId, pref]));
    rows = rows.filter((row) => {
      const pref = byCalendar.get(row.id);
      if (query.availabilityOnly) return pref?.useForAvailability ?? row.accessRole === 'owner';
      if (query.todayOnly && pref && !pref.includeInToday) return false;
      // Explicit ids answer even hidden calendars; otherwise only visible ones.
      return query.calendarIds ? true : (pref?.visible ?? true);
    });
  }
  const mailboxRows =
    rows.length === 0
      ? []
      : await db
          .select()
          .from(mailboxes)
          .where(
            organizationScope(ctx).where(
              mailboxes,
              inArray(mailboxes.id, [...new Set(rows.map((row) => row.mailboxId))]),
            ),
          );
  return { calendars: rows, mailboxes: new Map(mailboxRows.map((row) => [row.id, row])) };
}

/** The instances of a window with their details (the endpoint, context and availability). */
export async function readInstances(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  query: InstanceQuery,
  deps: ReadDeps,
): Promise<InstanceRead> {
  const read = await readEntries(db, ctx, query, deps);
  return { items: read.entries.map((entry) => entry.item), partial: read.partial };
}

async function readEntries(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  query: InstanceQuery,
  deps: ReadDeps,
): Promise<{ entries: Entry[]; partial: boolean }> {
  const window: ExpandWindow = { from: query.from, to: query.to };
  const { calendars, mailboxes: mailboxRows } = await visibleCalendars(db, ctx, query);
  if (calendars.length === 0) return { entries: [], partial: false };
  const settings = await calendarSettings(db, ctx);
  const items: Entry[] = [];
  let partial = false;
  const byId = new Map(calendars.map((calendar) => [calendar.id, calendar]));
  // Google and CalDAV calendars store masters and expand them here.
  const google = calendars.filter((c) => mailboxRows.get(c.mailboxId)?.provider !== 'microsoft');
  const graph = calendars.filter((c) => mailboxRows.get(c.mailboxId)?.provider === 'microsoft');

  if (google.length > 0) {
    const ids = google.map((c) => c.id);
    const plain = await db
      .select(readColumns)
      .from(events)
      .where(organizationScope(ctx).where(events, overlapping(ids, window)));
    const masters = await mastersOf(db, ctx.organizationId, ids, window, deps.expansions);
    // Built on first use: most windows have no members to place.
    let byMasterKey: Set<string> | undefined;
    const isListedMaster = (calendarId: string, providerId: string) =>
      (byMasterKey ??= new Set(
        masters.map(({ row: m }) => masterKey(m.calendarId, m.providerEventId ?? m.id)),
      )).has(masterKey(calendarId, providerId));
    // Members that can touch the window: shown in it (from the overlapping rows) or replacing
    // or cancelling one of its occurrences (original start near it). Others change nothing here.
    const membersOf = new Map<string, Map<Id<'cev'>, ReadRow>>();
    const addMember = (row: ReadRow) => {
      const key = masterKey(row.calendarId, row.providerSeriesId!);
      let own = membersOf.get(key);
      if (!own) membersOf.set(key, (own = new Map<Id<'cev'>, ReadRow>()));
      own.set(row.id, row);
    };
    for (const row of plain) {
      if (row.providerSeriesId && isListedMaster(row.calendarId, row.providerSeriesId)) {
        if (row.kind === 'exception') addMember(row);
        continue; // Laid over its series below.
      }
      if (overlapsWindow(startOf(row), endOf(row), window))
        items.push(entryOf(fromRow(row, byId.get(row.calendarId)!)));
    }
    if (masters.length > 0) {
      const span = masters.reduce((longest, m) => Math.max(longest, durationMs(m.row)), 0);
      const near = await db
        .select(readColumns)
        .from(events)
        .where(organizationScope(ctx).where(events, membersStartingNear(ids, window, span)));
      for (const row of near) {
        if (isListedMaster(row.calendarId, row.providerSeriesId!)) addMember(row);
      }
    }
    for (const { row: master, key } of masters) {
      const calendar = byId.get(master.calendarId)!;
      const own =
        membersOf.size === 0
          ? undefined
          : membersOf.get(masterKey(master.calendarId, master.providerEventId ?? master.id));
      const expanded = expandMaster(
        master,
        key,
        own ? [...own.values()] : [],
        calendar,
        window,
        deps,
        mailboxRows,
      );
      // Only a series read from the provider waits (most answer from the cache synchronously).
      const outcome = expanded instanceof Promise ? await expanded : expanded;
      for (const entry of outcome.items) items.push(entry);
      partial ||= outcome.partial;
    }
  }

  for (const calendar of graph) {
    const rows = await db
      .select(readColumns)
      .from(events)
      .where(organizationScope(ctx).where(events, overlapping([calendar.id], window)));
    const stored = rows.filter((row) => overlapsWindow(startOf(row), endOf(row), window));
    for (const row of stored) items.push(entryOf(fromRow(row, calendar)));
    const outside = outsideParts(window, calendar);
    if (outside.length === 0) continue;
    const mailbox = mailboxRows.get(calendar.mailboxId)!;
    const reader = deps.provider;
    if (!reader) {
      partial = true;
      continue;
    }
    for (const part of outside) {
      let fetched: ProviderEvent[];
      try {
        fetched = await deps.readThrough.get(
          `${calendar.id}:range:${part.from.getTime()}:${part.to.getTime()}`,
          () => reader.instancesInRange(mailbox, calendar, part.from, part.to),
        );
      } catch {
        partial = true;
        continue;
      }
      for (const item of await readThroughItems(db, calendar, fetched, part)) {
        items.push(entryOf(item));
      }
    }
  }

  const shown = settings.calendar.showWorkingLocation
    ? items
    : items.filter((entry) => entry.item.instance.eventType !== 'workingLocation');
  shown.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
  return { entries: dedupeKeys(shown), partial };
}

/** One instance per key (a stored row wins over a provider read). */
function dedupeKeys(entries: Entry[]): Entry[] {
  const seen = new Set<string>();
  const out: Entry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

/** The parts of `window` outside a Graph calendar's stored window (all of it before the first round). */
export function outsideParts(window: ExpandWindow, calendar: CalendarRow): ExpandWindow[] {
  if (!calendar.windowStart || !calendar.windowEnd) return [{ from: window.from, to: window.to }];
  const parts: ExpandWindow[] = [];
  if (window.from < calendar.windowStart) {
    parts.push({
      from: window.from,
      to: new Date(Math.min(window.to.getTime(), calendar.windowStart.getTime())),
    });
  }
  if (window.to > calendar.windowEnd) {
    parts.push({
      from: new Date(Math.max(window.from.getTime(), calendar.windowEnd.getTime())),
      to: window.to,
    });
  }
  return parts.filter((part) => part.from < part.to);
}

/** Provider rows of a read-through range, minus those stored (by provider id) and cancelled. */
async function readThroughItems(
  db: Executor,
  calendar: CalendarRow,
  fetched: readonly ProviderEvent[],
  window: ExpandWindow,
): Promise<InstanceItem[]> {
  const candidates = fetched.filter(
    (event) =>
      event.status !== 'cancelled' &&
      overlapsWindow(providerTime(event.start, null), providerTime(event.end, null), window),
  );
  if (candidates.length === 0) return [];
  const ids = [
    ...new Set(
      candidates.flatMap((event) =>
        [event.providerId, event.seriesProviderId].filter((v): v is string => !!v),
      ),
    ),
  ];
  const stored = await db
    .select(readColumns)
    .from(events)
    .where(
      // A calendar the caller may read (`visibleCalendars`, in the request's workspace).
      organizationScope(trustedScope(calendar.organizationId)).where(
        events,
        eq(events.calendarId, calendar.id),
        inArray(events.providerEventId, ids),
      ),
    );
  const byProvider = new Map(stored.map((row) => [row.providerEventId!, row]));
  const out: InstanceItem[] = [];
  for (const event of candidates) {
    if (byProvider.has(event.providerId)) continue; // Stored: shown from the row (never twice).
    const master = event.seriesProviderId ? byProvider.get(event.seriesProviderId) : undefined;
    out.push(fromProvider(event, calendar, master?.kind === 'master' ? master : undefined, false));
  }
  return out;
}

interface MasterOutcome {
  items: Entry[];
  partial: boolean;
}

/** A Google master's instances in the window: local expansion with its exceptions laid over. */
function expandMaster(
  master: ReadRow,
  key: SeriesKey,
  members: readonly ReadRow[],
  calendar: CalendarRow,
  window: ExpandWindow,
  deps: ReadDeps,
  mailboxRows: Map<Id<'mbx'>, MailboxRow>,
): MasterOutcome | Promise<MasterOutcome> {
  let input: SeriesInput | undefined;
  const series = (): SeriesInput =>
    (input ??= { start: startOf(master), end: endOf(master), recurrence: master.recurrence ?? [] });
  const expanded = deps.expansions.expand(key, series, window);
  if (expanded.ok) {
    // The series' instances in this window, built and zoned once per master version, window and
    // calendar access (shared, never mutated).
    const built = deps.expansions.derive(
      key,
      window,
      calendar.accessRole,
      () =>
        expanded.occurrences.map((occurrence) => {
          const times = occurrenceTimes(occurrence, master.timeZone);
          const item = build({
            key: `${master.id}:${occurrence.key}`,
            eventId: master.id,
            row: master,
            calendar,
            ...times,
            originalStart: times.start,
            recurring: true,
            seriesEditable: true,
            readThrough: false,
          });
          const at =
            occurrence.kind === 'timed'
              ? occurrence.start.getTime()
              : Date.parse(`${occurrence.start}T00:00:00Z`);
          return { item, at, key: item.instance.instanceKey };
        }),
      (entries) => entries.length,
    );
    if (members.length === 0) return { items: built, partial: false };
    const exceptions: ExceptionInput<ReadRow>[] = [];
    const cancelled: EventTime[] = [];
    for (const row of members) {
      const original = originalStartOf(row);
      if (!original) continue;
      if (row.kind === 'cancelled' || row.status === 'cancelled') cancelled.push(original);
      else
        exceptions.push({
          originalStart: original,
          start: startOf(row),
          end: endOf(row),
          value: row,
        });
    }
    const overlay = overlayExceptions(expanded.occurrences, exceptions, cancelled, window, {
      series: series(),
    });
    const byKey = new Map(expanded.occurrences.map((occurrence, i) => [occurrence.key, built[i]!]));
    const items: Entry[] = [];
    for (const instance of overlay.instances) {
      if (instance.kind === 'exception') items.push(entryOf(fromRow(instance.value, calendar)));
      else items.push(byKey.get(instance.occurrence.key)!);
    }
    // Orphaned exceptions show as standalone events, as Google does.
    for (const orphan of overlay.orphans) {
      const row = orphan.value;
      if (overlapsWindow(startOf(row), endOf(row), window)) {
        items.push(entryOf(fromRow(row, calendar)));
      }
    }
    return { items, partial: false };
  }
  const placeholder = (): Entry[] => {
    const times = occurrenceTimes(expanded.first, master.timeZone);
    if (!overlapsWindow(times.start, times.end, window)) return [];
    return [
      entryOf(
        build({
          key: master.id,
          eventId: master.id,
          row: master,
          calendar,
          ...times,
          originalStart: null,
          recurring: true,
          seriesEditable: false,
          readThrough: false,
        }),
      ),
    ];
  };
  if (!PROVIDER_REASONS.has(expanded.reason)) return { items: placeholder(), partial: false };
  // Not expandable here: the window's instances come from the provider.
  const mailbox = mailboxRows.get(calendar.mailboxId);
  if (!deps.provider || !mailbox || !master.providerEventId) {
    return { items: placeholder(), partial: true };
  }
  const reader = deps.provider;
  const providerId = master.providerEventId;
  return (async () => {
    try {
      const fetched = await deps.readThrough.get(
        `${calendar.id}:series:${providerId}:${master.revision}:${window.from.getTime()}:${window.to.getTime()}`,
        () => reader.seriesInstances(mailbox, calendar, providerId, window.from, window.to),
      );
      const items: Entry[] = [];
      for (const event of fetched) {
        if (event.status === 'cancelled') continue;
        items.push(entryOf(fromProvider(event, calendar, master, false)));
      }
      return { items, partial: false };
    } catch {
      return { items: placeholder(), partial: true };
    }
  })();
}

/** The endpoint's response. */
export async function calendarInstances(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  query: InstanceQuery,
  deps: ReadDeps,
): Promise<CalendarInstancesResponse> {
  const read = await readInstances(db, ctx, query, deps);
  return { instances: read.items.map((item) => item.instance), partial: read.partial };
}

/**
 * The endpoint's response as JSON text (`CalendarInstancesResponse`), joined from each
 * instance's JSON, which shared series entries keep across reads.
 */
export async function calendarInstancesJson(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  query: InstanceQuery,
  deps: ReadDeps,
): Promise<string> {
  const read = await readEntries(db, ctx, query, deps);
  const parts = read.entries.map((entry) => (entry.json ??= JSON.stringify(entry.item.instance)));
  return `{"instances":[${parts.join(',')}],"partial":${read.partial}}`;
}

/** A `ProviderReader` over per-mailbox adapters (built on demand, user lane). */
export function providerReader(
  adapterFor: (mailbox: MailboxRow) => Promise<{
    adapter: {
      instancesInRange: (
        c: ReturnType<typeof providerCalendarOf>,
        from: Date,
        to: Date,
      ) => Promise<ProviderEvent[]>;
    };
    seriesInstances?: (
      master: { calendarProviderId: string; providerId: string },
      from: Date,
      to: Date,
    ) => Promise<ProviderEvent[]>;
    close(): Promise<void>;
  }>,
): ProviderReader {
  return {
    async instancesInRange(mailbox, calendar, from, to) {
      const built = await adapterFor(mailbox);
      try {
        return await built.adapter.instancesInRange(providerCalendarOf(calendar), from, to);
      } finally {
        await built.close().catch(() => undefined);
      }
    },
    async seriesInstances(mailbox, calendar, masterProviderId, from, to) {
      const built = await adapterFor(mailbox);
      try {
        if (built.seriesInstances) {
          return await built.seriesInstances(
            { calendarProviderId: calendar.providerCalendarId, providerId: masterProviderId },
            from,
            to,
          );
        }
        const all = await built.adapter.instancesInRange(providerCalendarOf(calendar), from, to);
        return all.filter((event) => event.seriesProviderId === masterProviderId);
      } finally {
        await built.close().catch(() => undefined);
      }
    },
  };
}
