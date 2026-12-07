// SPDX-License-Identifier: AGPL-3.0-only

// What every calendar event command checks and resolves before it changes anything: the event,
// its calendar and mailbox (the caller's own), write access, the account gate, the target of an
// instance key ("this occurrence", the series, or a split point) and who may edit it.
//
// Refusals are `ServerError`s whose `details.reason` is a `CalendarErrorCode`.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { CalendarErrorCode, EventTime } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { accessibleMailboxes, type MailboxRow } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { ServerError, type CommandContext } from '@cophrase/server';
import { eq, inArray, or, sql } from 'drizzle-orm';
import { canEdit, type CalendarRow, type EventRow } from '../entities.ts';
import { calendars, events } from '../schema.ts';
import { addDays, daysBetween } from '../time/index.ts';
import { lockAccount, lockEvents } from '../writeback/outbox.ts';
import { hasCalendarProvider, type CalendarMailboxProvider } from '../sync/providers.ts';

export function refuse(
  code: 'forbidden' | 'not_found' | 'capability_unavailable' | 'bad_request' | 'conflict',
  reason: CalendarErrorCode | 'rule_needs_rewrite',
  message: string,
): never {
  throw new ServerError(code, message, { reason });
}

export interface CommandScope {
  mailbox: MailboxRow & { provider: CalendarMailboxProvider };
  calendar: CalendarRow;
}

/** The caller's mailbox, writable for calendar. */
export async function writableMailbox(
  ctx: CommandContext,
  tx: Transaction,
  mailboxId: Id<'mbx'>,
): Promise<CommandScope['mailbox']> {
  const accessible = await accessibleMailboxes(ctx, tx);
  if (!accessible.some((m) => m.id === mailboxId))
    refuse('not_found', 'not_found', 'Event not found');
  const [mailbox] = await tx
    .select()
    .from(mailboxes)
    .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, mailboxId)));
  if (!mailbox || !hasCalendarProvider(mailbox))
    refuse('not_found', 'not_found', 'Event not found');
  if (!mailbox.services.includes('calendar')) {
    refuse('capability_unavailable', 'calendar_unavailable', 'Calendar is off for this account');
  }
  if (mailbox.status === 'reconnect_required') {
    refuse('capability_unavailable', 'reconnect_required', 'The account needs to be reconnected');
  }
  if (!mailbox.capabilities.calendar?.write) {
    refuse('capability_unavailable', 'no_write_access', 'Calendar write access was not granted');
  }
  return mailbox;
}

/**
 * Takes the account gate (the account row FOR UPDATE: the op sequence) and the calendar row,
 * in the lock order, and checks both are live.
 */
export async function lockScope(
  tx: Transaction,
  mailbox: CommandScope['mailbox'],
  calendarId: Id<'cal'>,
): Promise<CalendarRow> {
  const state = await lockAccount(tx, mailbox);
  if (state.purgeRequestedAt) {
    refuse('capability_unavailable', 'calendar_unavailable', 'Calendar is being turned off');
  }
  const [calendar] = await tx
    .select()
    .from(calendars)
    .where(
      // The caller's mailbox (`writableMailbox`, read in the request's workspace).
      organizationScope(trustedScope(mailbox.organizationId)).where(
        calendars,
        eq(calendars.id, calendarId),
        eq(calendars.mailboxId, mailbox.id),
      ),
    )
    .for('share');
  if (!calendar || calendar.removedAt || calendar.status === 'unavailable') {
    refuse('capability_unavailable', 'calendar_unavailable', 'This calendar is not available');
  }
  return calendar;
}

/** An event of the caller's organization (unlocked; commands lock after the gate). */
export async function findEvent(
  ctx: CommandContext,
  tx: Transaction,
  eventId: Id<'cev'>,
): Promise<EventRow> {
  const [row] = await tx
    .select()
    .from(events)
    .where(organizationScope(ctx.organizationId).where(events, eq(events.id, eventId)));
  if (!row) refuse('not_found', 'not_found', 'Event not found');
  return row;
}

/** `cev_…` and, for an occurrence, its original start (`YYYY-MM-DD` or a UTC instant). */
export function parseInstanceKey(key: string | undefined): { original: string | null } {
  if (!key) return { original: null };
  const colon = key.indexOf(':');
  return { original: colon < 0 ? null : key.slice(colon + 1) };
}

function originalTime(original: string, master: EventRow): EventTime {
  return /^\d{4}-\d{2}-\d{2}$/.test(original)
    ? { date: original }
    : { instant: new Date(original).toISOString(), timeZone: master.timeZone };
}

/** The original start of a member row as an instance-key suffix. */
export function originalKeyOf(row: EventRow): string | null {
  if (row.originalStartDate) return row.originalStartDate;
  return row.originalStartAt ? row.originalStartAt.toISOString() : null;
}

export type Target =
  /** A stored row: a single, a series (master), or a stored occurrence or exception. */
  | { kind: 'row'; row: EventRow; master: EventRow | null; instanceKey: string | null }
  /** A Google occurrence without a row of its own (expanded from its master). */
  | { kind: 'virtual'; master: EventRow; originalStart: EventTime; instanceKey: string }
  /** "This and following" from an occurrence. */
  | { kind: 'split'; master: EventRow; originalStart: EventTime; instanceKey: string };

/** A series lives in one workspace: its member's (read in the request's workspace). */
function seriesScope(row: Pick<EventRow, 'organizationId'>) {
  return organizationScope(trustedScope(row.organizationId));
}

async function masterOf(tx: Transaction, row: EventRow): Promise<EventRow | null> {
  if (row.kind === 'master') return row;
  const scope = seriesScope(row);
  if (row.recurringEventId) {
    const [master] = await tx
      .select()
      .from(events)
      .where(scope.where(events, eq(events.id, row.recurringEventId)));
    if (master) return master;
  }
  if (!row.providerSeriesId) return null;
  const [master] = await tx
    .select()
    .from(events)
    .where(
      scope.where(
        events,
        eq(events.calendarId, row.calendarId),
        eq(events.kind, 'master'),
        eq(events.providerEventId, row.providerSeriesId),
      ),
    );
  return master ?? null;
}

/** A series' stored member at an original start. */
async function memberAt(
  tx: Transaction,
  master: EventRow,
  original: EventTime,
): Promise<EventRow | null> {
  const series = or(
    eq(events.recurringEventId, master.id),
    master.providerEventId ? eq(events.providerSeriesId, master.providerEventId) : undefined,
  );
  const at =
    'date' in original
      ? eq(events.originalStartDate, original.date)
      : eq(events.originalStartAt, new Date(original.instant));
  const [row] = await tx
    .select()
    .from(events)
    .where(
      seriesScope(master).where(
        events,
        eq(events.calendarId, master.calendarId),
        inArray(events.kind, ['exception', 'occurrence', 'cancelled']),
        series,
        at,
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Resolves what an event id, instance key and scope point at. */
export async function resolveTarget(
  tx: Transaction,
  provider: CalendarMailboxProvider,
  row: EventRow,
  instanceKey: string | undefined,
  scope: 'this' | 'following' | 'all',
): Promise<Target> {
  const { original } = parseInstanceKey(instanceKey);
  if (row.kind === 'single' || (original === null && scope !== 'all')) {
    return { kind: 'row', row, master: null, instanceKey: instanceKey ?? null };
  }
  const master = await masterOf(tx, row);
  if (scope === 'all') {
    if (row.kind === 'master') return { kind: 'row', row, master: null, instanceKey: null };
    if (!master) refuse('bad_request', 'series_not_editable', 'The series is not available here');
    return { kind: 'row', row: master, master: null, instanceKey: null };
  }
  if (original === null) {
    return { kind: 'row', row, master, instanceKey: instanceKey ?? null };
  }
  if (!master) {
    // A member whose master is not stored: only "this occurrence" on the row itself.
    if (scope === 'this' && row.kind !== 'master') {
      return { kind: 'row', row, master: null, instanceKey: instanceKey! };
    }
    refuse('bad_request', 'series_not_editable', 'The series is not available here');
  }
  const originalStart = originalTime(original, master);
  if (scope === 'following') {
    return { kind: 'split', master, originalStart, instanceKey: instanceKey! };
  }
  const member = row.kind !== 'master' ? row : await memberAt(tx, master, originalStart);
  if (member) {
    if (member.kind === 'cancelled') refuse('not_found', 'not_found', 'Occurrence not found');
    return { kind: 'row', row: member, master, instanceKey: instanceKey! };
  }
  if (provider === 'microsoft' || !master.providerEventId) {
    refuse('not_found', 'not_found', 'Occurrence not found');
  }
  return { kind: 'virtual', master, originalStart, instanceKey: instanceKey! };
}

/** Locks the target's rows (ascending ids) and re-reads them; refuses when one went. */
export async function lockTarget(
  tx: Transaction,
  target: Target,
  extra: Id<'cev'>[] = [],
): Promise<Target> {
  const ids =
    target.kind === 'row'
      ? [target.row.id, ...(target.master ? [target.master.id] : [])]
      : [target.master.id];
  const locked = await lockEvents(tx, [...ids, ...extra]);
  const byId = new Map(locked.map((row) => [row.id, row]));
  const again = (row: EventRow) => {
    const current = byId.get(row.id);
    if (!current) refuse('not_found', 'not_found', 'Event not found');
    return current;
  };
  if (target.kind === 'row') {
    return {
      ...target,
      row: again(target.row),
      master: target.master ? again(target.master) : null,
    };
  }
  return { ...target, master: again(target.master) };
}

/** Members (exceptions, occurrences, cancelled occurrences) of a series. */
export async function seriesMembers(tx: Transaction, master: EventRow): Promise<EventRow[]> {
  return tx
    .select()
    .from(events)
    .where(
      seriesScope(master).where(
        events,
        eq(events.calendarId, master.calendarId),
        sql`${events.kind} <> 'master'`,
        or(
          eq(events.recurringEventId, master.id),
          master.providerEventId ? eq(events.providerSeriesId, master.providerEventId) : undefined,
        ),
      ),
    );
}

/** May the user change these fields of the event? Reminders alone need only a writable calendar. */
export function checkEditable(
  row: EventRow,
  calendar: CalendarRow,
  fields: readonly string[],
): void {
  const writable = calendar.accessRole === 'owner' || calendar.accessRole === 'writer';
  if (!writable) refuse('forbidden', 'read_only', 'This calendar is read-only');
  if (fields.length > 0 && fields.every((field) => field === 'reminders')) return;
  if (canEdit(row, calendar)) return;
  const organizerElsewhere = row.organizer !== null && !row.organizer.self && !row.guestsCanModify;
  if (organizerElsewhere) refuse('forbidden', 'not_organizer', 'Only the organizer can change it');
  refuse('forbidden', 'read_only', 'This event cannot be changed here');
}

/**
 * A placeholder row for a Google occurrence that has no row yet ("this occurrence" edits,
 * responses and deletes): the master's values at the occurrence's time, linked to the series,
 * without a provider id until the write-back job resolves the instance.
 */
export async function insertPlaceholder(
  tx: Transaction,
  master: EventRow,
  originalStart: EventTime,
  kind: 'exception' | 'cancelled',
): Promise<EventRow> {
  let start: Pick<EventRow, 'startAt' | 'endAt' | 'startDate' | 'endDate'>;
  if ('date' in originalStart) {
    const days =
      master.startDate && master.endDate
        ? Math.max(1, daysBetween(master.startDate, master.endDate))
        : 1;
    start = {
      startAt: null,
      endAt: null,
      startDate: originalStart.date,
      endDate: addDays(originalStart.date, days),
    };
  } else {
    const duration =
      master.startAt && master.endAt ? master.endAt.getTime() - master.startAt.getTime() : 0;
    const at = new Date(originalStart.instant);
    start = {
      startAt: at,
      endAt: new Date(at.getTime() + duration),
      startDate: null,
      endDate: null,
    };
  }
  const [row] = await tx
    .insert(events)
    .values(
      seriesScope(master).values({
        id: newId('cev'),
        mailboxId: master.mailboxId,
        calendarId: master.calendarId,
        kind,
        eventType: master.eventType,
        providerEventId: null,
        icalUid: master.icalUid,
        status: kind === 'cancelled' ? 'cancelled' : master.status,
        summary: master.summary,
        location: master.location,
        description: master.description,
        descriptionType: master.descriptionType,
        ...start,
        timeZone: master.timeZone,
        providerTimeZone: master.providerTimeZone,
        providerSeriesId: master.providerEventId,
        recurringEventId: master.id,
        originalStartAt: 'date' in originalStart ? null : new Date(originalStart.instant),
        originalStartDate: 'date' in originalStart ? originalStart.date : null,
        organizer: master.organizer,
        attendees: master.attendees,
        selfResponse: master.selfResponse,
        conference: master.conference,
        reminders: master.reminders,
        visibility: master.visibility,
        transparency: master.transparency,
        guestsCanModify: master.guestsCanModify,
        revision: 1,
      }),
    )
    .returning();
  return row!;
}
