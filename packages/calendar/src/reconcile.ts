// SPDX-License-Identifier: AGPL-3.0-only

// The reconciler: maps provider events onto `calendar.events` inside the caller's transaction.
//
// - Merge per field: provider data is ignored for every field in `pending_fields` (a queued or
//   in-flight op targets it; this also swallows our own echo) and taken for every other one,
//   including the etag the write-back job sends at call time. `start` and `end` are one unit:
//   either pending keeps both. A pending `response` keeps the self attendee's stored answer.
// - Echo linking: Google creates carry the provider id we chose at command time, so they match by
//   it. A Graph create is linked by the `CoPhraseEventId` extended property (`clientId`) or by
//   `transactionId` to the local row that has no provider id yet.
// - Deletes (Google cancelled non-occurrences, Graph `@removed`) delete the row unless a field
//   of it is pending; those are handed back to the caller for a `getEvent` re-check.
// - Upserts of an event (or of a series' members) whose write-back `delete`, `cancel` or `remove`
//   op is queued or in flight are ignored: the row was already removed locally, and a page
//   fetched before the provider applied the delete must not bring it back.
// - Every row the provider lists is stamped with the calendar's current `sync_round`, which the
//   sweep after a full listing uses.
//
// Lock order (every writer): calendar.account_states → calendar.calendars → calendar.events (by
// ascending id, one locking statement per batch) → calendar.event_ops → the change log. The
// caller holds the account gate and the calendar row; this file locks events only.
import {
  MAX_ATTENDEES,
  type CalendarEventField,
  type EventAttendee,
  type EventPerson,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ChangeBuffer } from '@cophrase/mail';
import type {
  ProviderAttendee,
  ProviderEvent,
  ProviderEventDelete,
  ProviderEventTime,
  ProviderPerson,
  ProviderSeries,
} from '@cophrase/mail-providers/calendar';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ENTITY, toCalendarEvent, type CalendarRow, type EventRow } from './entities.ts';
import { eventOps, events } from './schema.ts';
import { graphToRrule, instantToZoned, resolveTimeZone } from './time/index.ts';
import { formatDate } from './time/local.ts';

/** Change-log actor for calendar sync writes. */
export const CALENDAR_SYNC_ACTOR = 'system:calendar-sync';

type NewEvent = typeof events.$inferInsert;

/** The provider-owned columns of an event row. */
export interface ProviderValues {
  kind: EventRow['kind'];
  eventType: EventRow['eventType'];
  providerEventId: string;
  icalUid: string | null;
  status: EventRow['status'];
  summary: string;
  location: string | null;
  description: string | null;
  descriptionType: EventRow['descriptionType'];
  startAt: Date | null;
  endAt: Date | null;
  startDate: string | null;
  endDate: string | null;
  timeZone: string | null;
  providerTimeZone: string | null;
  recurrence: string[] | null;
  providerSeriesId: string | null;
  originalStartAt: Date | null;
  originalStartDate: string | null;
  seriesEndAt: Date | null;
  organizer: EventPerson | null;
  attendees: EventAttendee[];
  selfResponse: EventRow['selfResponse'];
  conference: EventRow['conference'];
  reminders: EventRow['reminders'];
  visibility: EventRow['visibility'];
  transparency: EventRow['transparency'];
  guestsCanModify: boolean;
  providerDraft: boolean;
  etag: string | null;
  providerUpdatedAt: Date | null;
  clientId: string | null;
  transactionId: string | null;
  providerState: Record<string, unknown>;
}

/** Columns each command field owns; provider data never overwrites them while pending. */
const FIELD_COLUMNS: Record<CalendarEventField, readonly (keyof ProviderValues)[]> = {
  summary: ['summary'],
  location: ['location'],
  description: ['description', 'descriptionType'],
  start: ['startAt', 'startDate', 'timeZone', 'providerTimeZone'],
  end: ['endAt', 'endDate'],
  recurrence: ['recurrence', 'seriesEndAt'],
  attendees: ['attendees'],
  reminders: ['reminders'],
  visibility: ['visibility'],
  transparency: ['transparency'],
  conference: ['conference'],
  response: ['selfResponse'],
};

const truncate = (value: string | null, max: number) =>
  value === null ? null : value.length > max ? value.slice(0, max) : value;

function person(input: ProviderPerson): EventPerson {
  return {
    email: truncate(input.email, 320) ?? '',
    name: truncate(input.name, 200),
    self: input.self,
  };
}

function attendee(input: ProviderAttendee): EventAttendee {
  return {
    ...person(input),
    response: input.response,
    optional: input.optional,
    organizer: input.organizer,
    resource: input.resource,
    comment: truncate(input.comment, 1000),
  };
}

interface TimeColumns {
  at: Date | null;
  date: string | null;
  zone: string | null;
  providerZone: string | null;
}

function timeColumns(time: ProviderEventTime): TimeColumns {
  if ('date' in time) return { at: null, date: time.date, zone: null, providerZone: null };
  return {
    at: new Date(time.instant),
    date: null,
    zone: resolveTimeZone(time.zone),
    providerZone: time.zone,
  };
}

/** UNTIL of the first RRULE line as an instant (dates as UTC midnight), when present. */
function untilOf(lines: readonly string[]): Date | null {
  const rrule = lines.find((line) => line.toUpperCase().startsWith('RRULE:'));
  const match = rrule ? /UNTIL=(\d{8})(T(\d{6})Z?)?/i.exec(rrule) : null;
  if (!match) return null;
  const d = match[1]!;
  const t = match[3] ?? '235959';
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}Z`;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : new Date(at);
}

const DAY_MS = 86_400_000;

/**
 * A master's `series_end_at`: the end of its last occurrence when UNTIL bounds it (with two days
 * of slack for zones and floating UNTIL), else null (unbounded or COUNT: always read).
 */
export function seriesEnd(
  lines: readonly string[] | null,
  start: TimeColumns,
  end: TimeColumns,
): Date | null {
  if (!lines || lines.some((line) => /^RDATE/i.test(line))) return null;
  const until = untilOf(lines);
  if (!until) return null;
  const duration =
    start.at && end.at
      ? end.at.getTime() - start.at.getTime()
      : start.date && end.date
        ? Date.parse(`${end.date}T00:00:00Z`) - Date.parse(`${start.date}T00:00:00Z`)
        : 0;
  return new Date(until.getTime() + Math.max(0, duration) + 2 * DAY_MS);
}

/** Graph series: the pattern as RRULE lines (the pattern itself stays in `provider_state`). */
function graphRecurrenceLines(event: ProviderEvent, start: TimeColumns): string[] | null {
  if (event.recurrence?.kind !== 'graph') return null;
  const pattern = event.recurrence.pattern;
  const zone = resolveTimeZone(pattern.range.recurrenceTimeZone ?? null) ?? start.zone ?? 'UTC';
  const allDay = start.date !== null;
  let startDate = pattern.range.startDate;
  let startSecondOfDay = 0;
  if (!allDay && start.at) {
    const local = instantToZoned(start.at, zone);
    startDate = formatDate(local);
    startSecondOfDay = local.hour * 3600 + local.minute * 60 + local.second;
  }
  const converted = graphToRrule(pattern, {
    allDay,
    startDate,
    startSecondOfDay,
    timeZone: allDay ? null : zone,
  });
  return converted.ok ? [converted.rrule] : null;
}

/** Maps a provider event onto the provider-owned columns. */
export function providerValues(
  event: ProviderEvent,
  extra: { providerState?: Record<string, unknown> } = {},
): ProviderValues {
  let start = timeColumns(event.start);
  let end = timeColumns(event.end);
  // The row keeps both times of one kind (a provider mixing them is coerced).
  if (start.date !== null && end.date === null) {
    end = {
      at: null,
      date: end.at ? end.at.toISOString().slice(0, 10) : start.date,
      zone: null,
      providerZone: null,
    };
    if (end.date! <= start.date) end.date = start.date;
  } else if (start.at !== null && end.at === null) {
    end = { ...start };
  }
  if (start.date !== null && end.date !== null && end.date <= start.date) {
    end = { ...end, date: start.date };
  }
  const original = event.originalStart ? timeColumns(event.originalStart) : null;
  const recurrence =
    event.kind !== 'master'
      ? null
      : event.recurrence?.kind === 'rfc5545'
        ? [...event.recurrence.lines]
        : graphRecurrenceLines(event, start);
  const providerState: Record<string, unknown> = { ...extra.providerState };
  if (event.recurrence?.kind === 'graph') providerState.graphRecurrence = event.recurrence.pattern;
  start = { ...start };
  return {
    kind: event.kind,
    eventType: event.eventType,
    providerEventId: event.providerId,
    icalUid: event.icalUid,
    status: event.status,
    summary: event.summary,
    location: event.location,
    description: event.description?.content ?? null,
    descriptionType: event.description?.type ?? null,
    startAt: start.at,
    endAt: end.at,
    startDate: start.date,
    endDate: end.date,
    timeZone: start.zone,
    providerTimeZone: start.providerZone,
    recurrence,
    providerSeriesId: event.seriesProviderId,
    originalStartAt: original?.at ?? null,
    originalStartDate: original?.date ?? null,
    seriesEndAt: event.kind === 'master' ? seriesEnd(recurrence, start, end) : null,
    organizer: event.organizer ? person(event.organizer) : null,
    attendees: event.attendees.slice(0, MAX_ATTENDEES).map(attendee),
    selfResponse: event.selfResponse,
    conference: event.conference
      ? {
          provider: event.conference.provider,
          joinUrl: event.conference.joinUrl,
          pending: event.conference.pending,
        }
      : null,
    reminders: {
      useDefault: event.reminders.useDefault,
      overrides: event.reminders.overrides.slice(0, 5),
    },
    visibility: event.visibility,
    transparency: event.transparency,
    guestsCanModify: event.guestsCanModify,
    providerDraft: event.providerDraft,
    etag: event.etag,
    providerUpdatedAt: event.updatedAt ? new Date(event.updatedAt) : null,
    clientId: event.clientId,
    transactionId: event.transactionId,
    providerState,
  };
}

/** Provider values merged over a stored row, skipping pending fields. */
export function mergeProvider(
  row: Pick<EventRow, keyof ProviderValues | 'pendingFields'>,
  values: ProviderValues,
): ProviderValues {
  const pending = new Set<CalendarEventField>(row.pendingFields);
  if (pending.has('start') || pending.has('end')) {
    pending.add('start');
    pending.add('end');
  }
  const merged: ProviderValues = { ...values };
  const keep = <K extends keyof ProviderValues>(key: K) => {
    merged[key] = row[key] as ProviderValues[K];
  };
  for (const field of pending) for (const column of FIELD_COLUMNS[field]) keep(column);
  if (pending.has('response') && !pending.has('attendees')) {
    merged.attendees = values.attendees.map((entry) =>
      entry.self && row.selfResponse ? { ...entry, response: row.selfResponse } : entry,
    );
  }
  // Echo keys we stamped stay once known.
  merged.clientId = values.clientId ?? row.clientId;
  merged.transactionId = values.transactionId ?? row.transactionId;
  // A Graph master's fetched state survives occurrence-less updates. A live provider event
  // clears `removedWhilePending`: the provider lists it again, so it must not be deleted once
  // its op settles (every live apply, page and re-check alike, merges through here).
  const { removedWhilePending: _removed, ...kept } = row.providerState;
  merged.providerState = { ...kept, ...values.providerState };
  return merged;
}

const COMPARED: readonly (keyof ProviderValues)[] = [
  'kind',
  'eventType',
  'providerEventId',
  'icalUid',
  'status',
  'summary',
  'location',
  'description',
  'descriptionType',
  'startAt',
  'endAt',
  'startDate',
  'endDate',
  'timeZone',
  'providerTimeZone',
  'recurrence',
  'providerSeriesId',
  'originalStartAt',
  'originalStartDate',
  'seriesEndAt',
  'organizer',
  'attendees',
  'selfResponse',
  'conference',
  'reminders',
  'visibility',
  'transparency',
  'guestsCanModify',
  'providerDraft',
  'etag',
  'providerUpdatedAt',
  'clientId',
  'transactionId',
  'providerState',
];

function comparable(value: unknown): string {
  if (value instanceof Date) return `d:${value.getTime()}`;
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : inner,
  );
}

function changedColumns(row: Pick<EventRow, keyof ProviderValues>, next: ProviderValues) {
  return COMPARED.filter((key) => comparable(row[key]) !== comparable(next[key]));
}

export interface ApplyOptions {
  /** The calendar's current round; listed rows are stamped with it. */
  syncRound: number;
  changes: ChangeBuffer;
}

export interface ApplyResult {
  /** Rows inserted, updated or deleted. */
  changed: number;
  /** Deletes of rows with pending fields: re-check with `getEvent`. */
  recheck: ProviderEventDelete[];
  /** Series masters referenced by upserted members (Graph fetches them per round). */
  seriesIds: Set<string>;
}

/** Locks event rows by id, in ascending id order (one statement). */
async function lockRows(tx: Transaction, ids: readonly Id<'cev'>[]): Promise<EventRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(events)
    .where(inArray(events.id, [...ids]))
    .orderBy(asc(events.id))
    .for('update');
}

function pushUpsert(changes: ChangeBuffer, row: EventRow, calendar: CalendarRow) {
  changes.push({
    scopeType: 'mailbox',
    scopeId: row.mailboxId,
    entity: ENTITY.calendarEvent,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toCalendarEvent(row, calendar),
  });
}

export function pushDelete(
  changes: ChangeBuffer,
  row: Pick<EventRow, 'id' | 'mailboxId' | 'revision'>,
) {
  changes.push({
    scopeType: 'mailbox',
    scopeId: row.mailboxId,
    entity: ENTITY.calendarEvent,
    entityId: row.id,
    op: 'delete',
    revision: row.revision + 1,
  });
}

/**
 * Applies one batch of provider upserts and deletes (≤ 100 of each) to a calendar. The caller
 * holds the account gate and the calendar row lock in `tx`.
 */
export async function applyProviderBatch(
  tx: Transaction,
  calendar: CalendarRow,
  upserts: readonly ProviderEvent[],
  deletes: readonly ProviderEventDelete[],
  options: ApplyOptions,
): Promise<ApplyResult> {
  const result: ApplyResult = { changed: 0, recheck: [], seriesIds: new Set() };
  // The last word per provider id wins inside a batch.
  const latest = new Map<string, ProviderEvent>();
  for (const event of upserts) latest.set(event.providerId, event);
  const deleted = new Map(deletes.map((entry) => [entry.providerId, entry]));
  for (const id of deleted.keys()) latest.delete(id);
  // An event (or series) whose delete is queued or in flight was already removed locally: a page
  // fetched before the provider applied it must not bring it back.
  const tombstoneKeys = [
    ...new Set(
      [...latest.values()].flatMap((event) =>
        [event.providerId, event.seriesProviderId].filter((key): key is string => !!key),
      ),
    ),
  ];
  if (tombstoneKeys.length > 0) {
    const tombstones = await tx
      .select({ providerEventId: eventOps.providerEventId })
      .from(eventOps)
      .where(
        and(
          eq(eventOps.calendarId, calendar.id),
          inArray(eventOps.kind, ['delete', 'cancel', 'remove']),
          inArray(eventOps.providerEventId, tombstoneKeys),
        ),
      );
    const gone = new Set(tombstones.map((row) => row.providerEventId));
    for (const [id, event] of latest) {
      if (gone.has(id) || (event.seriesProviderId && gone.has(event.seriesProviderId))) {
        // A Google occurrence delete keeps its row as a cancelled occurrence: still protected.
        latest.delete(id);
      }
    }
  }
  const providerIds = [...latest.keys(), ...deleted.keys()];
  const echoKeys = [...latest.values()].flatMap((event) =>
    [event.clientId, event.transactionId].filter((key): key is string => !!key),
  );

  // Candidate rows (unlocked), then one locking statement in id order.
  const candidates = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        or(
          providerIds.length > 0 ? inArray(events.providerEventId, providerIds) : sql`false`,
          echoKeys.length > 0
            ? and(
                isNull(events.providerEventId),
                or(
                  inArray(events.clientId, echoKeys),
                  inArray(events.transactionId, echoKeys),
                  inArray(
                    events.id,
                    echoKeys.filter((key) => key.startsWith('cev_')) as Id<'cev'>[],
                  ),
                ),
              )
            : sql`false`,
        ),
      ),
    );
  const locked = await lockRows(
    tx,
    candidates.map((row) => row.id),
  );
  const byProvider = new Map<string, EventRow>();
  const unlinked: EventRow[] = [];
  for (const row of locked) {
    if (row.providerEventId !== null) byProvider.set(row.providerEventId, row);
    else unlinked.push(row);
  }
  const echoOf = (event: ProviderEvent): EventRow | undefined => {
    const keys = new Set([event.clientId, event.transactionId].filter(Boolean));
    if (keys.size === 0) return undefined;
    return unlinked.find(
      (row) =>
        keys.has(row.id) ||
        (row.clientId !== null && keys.has(row.clientId)) ||
        (row.transactionId !== null && keys.has(row.transactionId)),
    );
  };

  // Masters already stored, for linking members.
  const seriesIds = [
    ...new Set([...latest.values()].map((e) => e.seriesProviderId).filter(Boolean)),
  ];
  const masters = new Map<string, Id<'cev'>>();
  if (seriesIds.length > 0) {
    const rows = await tx
      .select({ id: events.id, providerEventId: events.providerEventId })
      .from(events)
      .where(
        and(
          eq(events.calendarId, calendar.id),
          eq(events.kind, 'master'),
          inArray(events.providerEventId, seriesIds as string[]),
        ),
      );
    for (const row of rows) masters.set(row.providerEventId!, row.id);
  }

  const inserts: NewEvent[] = [];
  for (const event of latest.values()) {
    if (event.seriesProviderId) result.seriesIds.add(event.seriesProviderId);
    const values = providerValues(event);
    const recurringEventId = event.seriesProviderId
      ? (masters.get(event.seriesProviderId) ?? null)
      : null;
    const existing = byProvider.get(event.providerId) ?? echoOf(event);
    if (!existing) {
      inserts.push({
        ...values,
        id: newId('cev'),
        organizationId: calendar.organizationId,
        mailboxId: calendar.mailboxId,
        calendarId: calendar.id,
        recurringEventId,
        syncRound: options.syncRound,
        revision: 1,
      });
      continue;
    }
    if (existing.providerEventId === null) {
      // Linked once: the next upsert of this id matches by provider id.
      unlinked.splice(unlinked.indexOf(existing), 1);
    }
    // Monotonic: a provider version strictly older than the stored one (a page fetched before a
    // write-back settle stored the post-write re-read) only counts as seen. Equal applies.
    const stale =
      values.providerUpdatedAt !== null &&
      existing.providerUpdatedAt !== null &&
      values.providerUpdatedAt.getTime() < existing.providerUpdatedAt.getTime();
    const merged = mergeProvider(existing, values);
    const link = recurringEventId ?? existing.recurringEventId;
    const changed = stale ? [] : changedColumns(existing, merged);
    if (changed.length === 0 && (stale || link === existing.recurringEventId)) {
      if (existing.syncRound !== options.syncRound) {
        await tx
          .update(events)
          .set({ syncRound: options.syncRound })
          .where(eq(events.id, existing.id));
      }
      continue;
    }
    const [updated] = await tx
      .update(events)
      .set({
        ...merged,
        recurringEventId: link,
        syncRound: options.syncRound,
        revision: sql`${events.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(events.id, existing.id))
      .returning();
    if (updated) {
      pushUpsert(options.changes, updated, calendar);
      result.changed += 1;
    }
  }
  if (inserts.length > 0) {
    // A concurrent link of the same provider id (the write-back job) wins; the next run merges.
    const inserted = await tx.insert(events).values(inserts).onConflictDoNothing().returning();
    for (const row of inserted) {
      pushUpsert(options.changes, row, calendar);
      result.changed += 1;
    }
  }

  // New masters: link their members (Google lists exceptions before or after the master).
  const newMasters = [
    ...byProvider.values(),
    ...(await mastersIn(tx, calendar, [...latest.keys()])),
  ].filter((row) => row.kind === 'master' && row.providerEventId !== null);
  for (const master of dedupe(newMasters)) {
    const linked = await tx
      .update(events)
      .set({
        recurringEventId: master.id,
        revision: sql`${events.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(events.calendarId, calendar.id),
          eq(events.providerSeriesId, master.providerEventId!),
          sql`${events.recurringEventId} is distinct from ${master.id}`,
        ),
      )
      .returning();
    for (const row of linked) pushUpsert(options.changes, row, calendar);
  }

  // Deletes.
  for (const entry of deleted.values()) {
    const row = byProvider.get(entry.providerId);
    if (!row) continue; // Unknown ids are no-ops.
    if (row.pendingFields.length > 0) {
      result.recheck.push(entry);
      continue;
    }
    await tx.delete(events).where(eq(events.id, row.id));
    pushDelete(options.changes, row);
    result.changed += 1;
    if (row.kind === 'master') result.changed += await deleteMembers(tx, calendar, row, options);
  }
  return result;
}

function dedupe(rows: EventRow[]): EventRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
}

async function mastersIn(
  tx: Transaction,
  calendar: CalendarRow,
  providerIds: string[],
): Promise<EventRow[]> {
  if (providerIds.length === 0) return [];
  return tx
    .select()
    .from(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        eq(events.kind, 'master'),
        inArray(events.providerEventId, providerIds),
      ),
    );
}

/** A deleted series' members without pending fields go with it. */
async function deleteMembers(
  tx: Transaction,
  calendar: CalendarRow,
  master: EventRow,
  options: ApplyOptions,
): Promise<number> {
  if (!master.providerEventId) return 0;
  const removed = await tx
    .delete(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        eq(events.providerSeriesId, master.providerEventId),
        sql`cardinality(${events.pendingFields}) = 0`,
      ),
    )
    .returning({ id: events.id, mailboxId: events.mailboxId, revision: events.revision });
  for (const row of removed) pushDelete(options.changes, row);
  return removed.length;
}

/**
 * Marks rows whose delete arrived while a field was pending and the re-check found them gone
 * (or outside the window): they are deleted once nothing is pending (`deleteSettledRemovals`).
 */
export async function markRemovedWhilePending(
  tx: Transaction,
  calendar: CalendarRow,
  providerIds: readonly string[],
): Promise<void> {
  if (providerIds.length === 0) return;
  await tx
    .update(events)
    .set({
      providerState: sql`${events.providerState} || '{"removedWhilePending": true}'::jsonb`,
    })
    .where(
      and(eq(events.calendarId, calendar.id), inArray(events.providerEventId, [...providerIds])),
    );
}

/** Deletes rows marked `removedWhilePending` whose fields are no longer pending. */
export async function deleteSettledRemovals(
  tx: Transaction,
  calendar: CalendarRow,
  changes: ChangeBuffer,
): Promise<number> {
  const removed = await tx
    .delete(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        sql`(${events.providerState}->>'removedWhilePending') = 'true'`,
        sql`cardinality(${events.pendingFields}) = 0`,
      ),
    )
    .returning({ id: events.id, mailboxId: events.mailboxId, revision: events.revision });
  for (const row of removed) pushDelete(changes, row);
  return removed.length;
}

/**
 * Stores a Graph series master fetched with `getSeries` (recurrence, cancelled occurrences),
 * stamped with the round it was fetched in. Members are linked to it.
 */
export async function applySeries(
  tx: Transaction,
  calendar: CalendarRow,
  series: ProviderSeries,
  options: ApplyOptions,
): Promise<void> {
  const master: ProviderEvent = { ...series.master, kind: 'master' };
  const state = {
    cancelledOccurrences: series.cancelledOccurrences,
    fetchedRound: options.syncRound,
  };
  await applyProviderBatch(tx, calendar, [master], [], options);
  await tx
    .update(events)
    .set({ providerState: sql`${events.providerState} || ${JSON.stringify(state)}::jsonb` })
    .where(and(eq(events.calendarId, calendar.id), eq(events.providerEventId, master.providerId)));
}

/** A Graph master no stored member refers to any more (its series left the window or went). */
export async function deleteOrphanMasters(
  tx: Transaction,
  calendar: CalendarRow,
  changes: ChangeBuffer,
): Promise<number> {
  const removed = await tx
    .delete(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        eq(events.kind, 'master'),
        sql`cardinality(${events.pendingFields}) = 0`,
        // Only masters sync fetched: a write-back create's master waits for its occurrences.
        sql`${events.providerEventId} is not null`,
        sql`${events.providerState} ? 'fetchedRound'`,
        sql`not exists (select 1 from ${events} m where m.calendar_id = ${calendar.id}
          and m.provider_series_id = ${events.providerEventId})`,
      ),
    )
    .returning({ id: events.id, mailboxId: events.mailboxId, revision: events.revision });
  for (const row of removed) pushDelete(changes, row);
  return removed.length;
}

export function newChangeBuffer(organizationId: Id<'org'>): ChangeBuffer {
  return new ChangeBuffer(organizationId, CALENDAR_SYNC_ACTOR);
}
