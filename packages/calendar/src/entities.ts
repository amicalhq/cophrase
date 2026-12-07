// SPDX-License-Identifier: AGPL-3.0-only

// Feed entities of the calendar module (scope `mailbox`): `calendar` and `calendar_event`, their
// public row mappers, and `canEdit`. Snapshot readers answer only calendars that are live: not
// removed from the provider's list, of a mailbox whose calendar service is on and not purging.
import { organizationScope } from '@cophrase/db';
import {
  CALENDAR_ENTITIES,
  Calendar,
  CalendarEvent,
  EventConference,
  type EventTime,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { mailboxes } from '@cophrase/mail/schema';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { accountStates, calendars, events } from './schema.ts';

export type CalendarRow = typeof calendars.$inferSelect;
export type EventRow = typeof events.$inferSelect;

export const ENTITY = CALENDAR_ENTITIES;

const EMPTY: SnapshotPage = { rows: [], hasMore: false };

export function toCalendar(row: CalendarRow): Calendar {
  return {
    id: row.id,
    mailboxId: row.mailboxId,
    providerCalendarId: row.providerCalendarId,
    name: row.name,
    providerColor: row.providerColor,
    timeZone: row.timeZone,
    accessRole: row.accessRole,
    isPrimary: row.isPrimary,
    conferenceTypes: row.conferenceTypes,
    defaultReminders: row.defaultReminders,
    status: row.status,
    errorCode: row.errorCode,
    revision: row.revision,
  };
}

/** Event types whose provider refuses edits here (WP-G's table). */
const READ_ONLY_TYPES = new Set(['birthday', 'fromGmail']);

/**
 * Whether the user may edit the event's fields here: the calendar is `owner` or `writer`, the
 * user organizes it (or Google `guestsCanModify`), the event type allows patches, and it is not
 * an unsent Outlook draft. Otherwise only respond, reminders and remove.
 */
export function canEdit(
  row: Pick<EventRow, 'eventType' | 'organizer' | 'guestsCanModify' | 'providerDraft' | 'kind'>,
  calendar: Pick<CalendarRow, 'accessRole'>,
): boolean {
  if (calendar.accessRole !== 'owner' && calendar.accessRole !== 'writer') return false;
  if (READ_ONLY_TYPES.has(row.eventType) || row.providerDraft) return false;
  if (row.kind === 'cancelled') return false;
  return row.organizer === null || row.organizer.self || row.guestsCanModify;
}

export function startOf(row: Pick<EventRow, 'startAt' | 'startDate' | 'timeZone'>): EventTime {
  return row.startDate !== null
    ? { date: row.startDate }
    : { instant: row.startAt!.toISOString(), timeZone: row.timeZone };
}

export function endOf(row: Pick<EventRow, 'endAt' | 'endDate' | 'timeZone'>): EventTime {
  return row.endDate !== null
    ? { date: row.endDate }
    : { instant: row.endAt!.toISOString(), timeZone: row.timeZone };
}

export function originalStartOf(
  row: Pick<EventRow, 'originalStartAt' | 'originalStartDate' | 'timeZone'>,
): EventTime | null {
  if (row.originalStartDate !== null) return { date: row.originalStartDate };
  if (row.originalStartAt !== null) {
    return { instant: row.originalStartAt.toISOString(), timeZone: row.timeZone };
  }
  return null;
}

/** A stored conference, only when it still passes the contract (https join URLs). */
export function conferenceOf(row: Pick<EventRow, 'conference'>): EventConference | null {
  if (!row.conference) return null;
  const parsed = EventConference.safeParse(row.conference);
  return parsed.success ? parsed.data : { ...row.conference, joinUrl: null };
}

/** A `freeBusyReader` calendar shows busy blocks without details. */
export function busyOnly(calendar: Pick<CalendarRow, 'accessRole'>): boolean {
  return calendar.accessRole === 'freeBusyReader';
}

export function toCalendarEvent(row: EventRow, calendar: CalendarRow): CalendarEvent {
  const hidden = busyOnly(calendar);
  return {
    id: row.id,
    calendarId: row.calendarId,
    mailboxId: row.mailboxId,
    kind: row.kind,
    eventType: row.eventType,
    providerEventId: row.providerEventId,
    icalUid: hidden ? null : row.icalUid,
    status: row.status,
    summary: hidden ? '' : row.summary,
    location: hidden ? null : row.location,
    start: startOf(row),
    end: endOf(row),
    recurrence: row.kind === 'master' ? (row.recurrence ?? []) : null,
    recurringEventId: row.recurringEventId,
    originalStart: originalStartOf(row),
    organizer: hidden ? null : row.organizer,
    attendees: hidden ? [] : row.attendees,
    selfResponse: row.selfResponse,
    conference: hidden ? null : conferenceOf(row),
    reminders: row.reminders,
    visibility: row.visibility,
    transparency: row.transparency,
    providerDraft: row.providerDraft,
    canEdit: canEdit(row, calendar),
    pendingFields: row.pendingFields,
    revision: row.revision,
  };
}

/**
 * Calendars whose rows are served: not removed from the provider's list, in a mailbox whose
 * calendar service is on, not removing, and not being purged.
 */
export function liveCalendarCondition() {
  return and(
    isNull(calendars.removedAt),
    sql`exists (select 1 from ${mailboxes} m where m.id = ${calendars.mailboxId}
      and m.status <> 'removing' and 'calendar' = any(m.services))`,
    sql`not exists (select 1 from ${accountStates} a where a.mailbox_id = ${calendars.mailboxId}
      and a.purge_requested_at is not null)`,
  );
}

export async function liveCalendars(
  db: Executor,
  organizationId: ScopeOrganizationId,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<CalendarRow[]> {
  if (mailboxIds.length === 0) return [];
  return db
    .select()
    .from(calendars)
    .where(
      organizationScope(organizationId).where(
        calendars,
        inArray(calendars.mailboxId, [...mailboxIds]),
        liveCalendarCondition(),
      ),
    )
    .orderBy(asc(calendars.id));
}

export const calendarEntity = defineEntity({
  name: ENTITY.calendar,
  schema: Calendar,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'mailbox') return EMPTY;
    const rows = await tx
      .select()
      .from(calendars)
      .where(
        organizationScope(ctx.organizationId).where(
          calendars,
          eq(calendars.mailboxId, scope.id as Id<'mbx'>),
          liveCalendarCondition(),
          cursor ? gt(calendars.id, cursor as Id<'cal'>) : undefined,
        ),
      )
      .orderBy(asc(calendars.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toCalendar(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

export const calendarEventEntity = defineEntity({
  name: ENTITY.calendarEvent,
  schema: CalendarEvent,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'mailbox') return EMPTY;
    const live = await liveCalendars(tx, ctx.organizationId, [scope.id as Id<'mbx'>]);
    if (live.length === 0) return EMPTY;
    const byId = new Map(live.map((calendar) => [calendar.id, calendar]));
    const rows = await tx
      .select()
      .from(events)
      .where(
        organizationScope(ctx.organizationId).where(
          events,
          eq(events.mailboxId, scope.id as Id<'mbx'>),
          inArray(events.calendarId, [...byId.keys()]),
          cursor ? gt(events.id, cursor as Id<'cev'>) : undefined,
        ),
      )
      .orderBy(asc(events.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toCalendarEvent(row, byId.get(row.calendarId)!),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

export const calendarEntities = [calendarEntity, calendarEventEntity] as const;
