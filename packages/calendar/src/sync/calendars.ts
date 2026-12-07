// SPDX-License-Identifier: AGPL-3.0-only

// The calendar list of a mailbox (Google `calendarList`, Graph `/me/calendars`), refreshed every
// 30 minutes and when the mailbox has none yet. A calendar missing from the list is marked
// removed in the same transaction: its queued ops are cancelled, clients drop it, and the sync
// job purges its rows in chunks. One that comes back before that finished is synced again from a
// full listing.
import { organizationScope } from '@cophrase/db';
import type { Database, Transaction } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { ChangeBuffer } from '@cophrase/mail';
import type { ProviderCalendar } from '@cophrase/mail-providers/calendar';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { ENTITY, toCalendar, type CalendarRow } from '../entities.ts';
import { accountStates, calendars } from '../schema.ts';
import { resolveTimeZone } from '../time/index.ts';
import { cancelQueuedOps, holdAccount, type MailboxRef } from './account.ts';

/** The calendar list is refreshed this often. */
export const LIST_REFRESH_MS = 30 * 60_000;

export function providerCalendarOf(row: CalendarRow): ProviderCalendar {
  return {
    providerId: row.providerCalendarId,
    name: row.name,
    color: row.providerColor,
    timeZone: row.timeZone,
    accessRole: row.accessRole,
    isPrimary: row.isPrimary,
    conferenceTypes: row.conferenceTypes,
    defaultReminders: row.defaultReminders,
    ...(row.status === 'unavailable' ? { unavailable: true } : {}),
  };
}

function pushCalendar(changes: ChangeBuffer, row: CalendarRow, op: 'upsert' | 'delete') {
  changes.push({
    scopeType: 'mailbox',
    scopeId: row.mailboxId,
    entity: ENTITY.calendar,
    entityId: row.id,
    op,
    revision: op === 'delete' ? row.revision + 1 : row.revision,
    ...(op === 'upsert' ? { data: toCalendar(row) } : {}),
  });
}

/** Columns the provider list owns. */
function listed(calendar: ProviderCalendar) {
  return {
    name: calendar.name,
    providerColor: calendar.color,
    timeZone: resolveTimeZone(calendar.timeZone),
    accessRole: calendar.accessRole,
    isPrimary: calendar.isPrimary,
    conferenceTypes: [...calendar.conferenceTypes],
    defaultReminders: [...calendar.defaultReminders],
  };
}

function sameListing(row: CalendarRow, next: ReturnType<typeof listed>, unavailable: boolean) {
  return (
    row.name === next.name &&
    row.providerColor === next.providerColor &&
    row.timeZone === next.timeZone &&
    row.accessRole === next.accessRole &&
    row.isPrimary === next.isPrimary &&
    JSON.stringify(row.conferenceTypes) === JSON.stringify(next.conferenceTypes) &&
    JSON.stringify(row.defaultReminders) === JSON.stringify(next.defaultReminders) &&
    (row.status === 'unavailable') === unavailable
  );
}

/**
 * Applies a fresh calendar list in one transaction (lists are short). Returns the calendars
 * removed by this refresh, or null when an empty list was refused: an account always has its
 * primary calendar, so an empty answer while calendars are stored is taken as a provider fault,
 * nothing is removed and `list_synced_at` stays, so the next run lists again.
 */
export async function applyCalendarList(
  tx: Transaction,
  mailbox: MailboxRef,
  list: readonly ProviderCalendar[],
  changes: ChangeBuffer,
  now: Date,
  /** `list_requested_at` as read before the provider's list was fetched. */
  requested: Date | null = null,
): Promise<CalendarRow[] | null> {
  await holdAccount(tx, mailbox.id);
  const existing = await tx
    .select()
    .from(calendars)
    .where(eq(calendars.mailboxId, mailbox.id))
    .orderBy(asc(calendars.id))
    .for('update');
  if (list.length === 0 && existing.some((row) => row.removedAt === null)) return null;
  const byProvider = new Map(existing.map((row) => [row.providerCalendarId, row]));
  const seen = new Set<string>();
  for (const calendar of list) {
    if (seen.has(calendar.providerId)) continue;
    seen.add(calendar.providerId);
    const values = listed(calendar);
    const unavailable = calendar.unavailable === true;
    const row = byProvider.get(calendar.providerId);
    if (!row) {
      const [inserted] = await tx
        .insert(calendars)
        .values(
          organizationScope(mailbox.organizationId).values({
            id: newId('cal'),
            mailboxId: mailbox.id,
            providerCalendarId: calendar.providerId,
            ...values,
            status: unavailable ? 'unavailable' : 'syncing',
            revision: 1,
          }),
        )
        .returning();
      if (inserted) pushCalendar(changes, inserted, 'upsert');
      continue;
    }
    const back = row.removedAt !== null;
    if (!back && sameListing(row, values, unavailable)) continue;
    const [updated] = await tx
      .update(calendars)
      .set({
        ...values,
        ...(unavailable
          ? { status: 'unavailable' as const }
          : row.status === 'unavailable' || back
            ? { status: 'syncing' as const }
            : {}),
        // Back in the list before its purge finished: a full listing re-syncs what is left.
        ...(back
          ? { removedAt: null, syncCursor: null, pageCursor: null, roundStartedAt: null }
          : {}),
        revision: sql`${calendars.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(calendars.id, row.id))
      .returning();
    if (updated) pushCalendar(changes, updated, 'upsert');
  }
  const removed: CalendarRow[] = [];
  for (const row of existing) {
    if (seen.has(row.providerCalendarId) || row.removedAt !== null) continue;
    const [updated] = await tx
      .update(calendars)
      .set({
        removedAt: sql`now()`,
        revision: sql`${calendars.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(calendars.id, row.id))
      .returning();
    if (!updated) continue;
    await cancelQueuedOps(tx, { mailboxId: mailbox.id, calendarId: row.id });
    pushCalendar(changes, row, 'delete');
    removed.push(updated);
  }
  // A request made after the list was read (a calendar made or deleted meanwhile) keeps the
  // list due: it is not stamped, and the run lists again at once (job.ts).
  await tx
    .update(accountStates)
    .set({ listSyncedAt: now, listRequestedAt: null, updatedAt: sql`now()` })
    .where(
      and(
        eq(accountStates.mailboxId, mailbox.id),
        requested
          ? eq(accountStates.listRequestedAt, requested)
          : isNull(accountStates.listRequestedAt),
      ),
    );
  return removed;
}

/** The account's `list_requested_at` (null when no list re-read was asked for). */
export async function listRequest(db: Database, mailbox: MailboxRef): Promise<Date | null> {
  const [state] = await db
    .select({ listRequestedAt: accountStates.listRequestedAt })
    .from(accountStates)
    .where(eq(accountStates.mailboxId, mailbox.id));
  return state?.listRequestedAt ?? null;
}

/**
 * Whether the list is due: never listed, a re-read asked for, older than the refresh interval, or
 * no calendars.
 */
export async function listDue(db: Database, mailbox: MailboxRef, now: number): Promise<boolean> {
  const [state] = await db
    .select({
      listSyncedAt: accountStates.listSyncedAt,
      listRequestedAt: accountStates.listRequestedAt,
    })
    .from(accountStates)
    .where(eq(accountStates.mailboxId, mailbox.id));
  if (!state?.listSyncedAt || state.listRequestedAt) return true;
  if (now - state.listSyncedAt.getTime() >= LIST_REFRESH_MS) return true;
  const [any] = await db
    .select({ id: calendars.id })
    .from(calendars)
    .where(and(eq(calendars.mailboxId, mailbox.id)))
    .limit(1);
  return !any;
}
