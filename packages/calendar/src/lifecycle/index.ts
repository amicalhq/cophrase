// SPDX-License-Identifier: AGPL-3.0-only

// What the calendar module puts in a data archive: the user's mailboxes' calendars (ids and provider identities, without sync cursors) and
// the user's calendar preferences. Events and pending writes stay behind: calendar sync lists the
// calendars again after the mailbox is re-linked, matching them by provider id, and re-reads the
// events, so preferences stay attached to the same calendars.
import { tableLifecycle, type DataLifecycle, type Owner, type TableSpec } from '@cophrase/server';
import { mailboxes } from '@cophrase/mail/schema';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { calendarPreferences, calendars } from '../schema.ts';

function userMailboxIds(owner: Owner): SQL {
  return sql`select ${mailboxes.id} from ${mailboxes} where ${mailboxes.organizationId} = ${owner.organizationId} and ${mailboxes.ownerType} = 'user' and ${mailboxes.ownerUserId} = ${owner.userId} and ${mailboxes.status} <> 'removing'`;
}

function userCalendarIds(owner: Owner): SQL {
  return sql`select ${calendars.id} from ${calendars} where ${calendars.organizationId} = ${owner.organizationId} and ${calendars.mailboxId} in (${userMailboxIds(owner)})`;
}

export const CALENDAR_TABLES: readonly TableSpec[] = [
  {
    entity: 'calendar',
    table: calendars,
    rows: (owner) =>
      and(
        eq(calendars.organizationId, owner.organizationId),
        sql`${calendars.mailboxId} in (${userMailboxIds(owner)})`,
      )!,
    // Sync positions of the source's last run; the target lists and reads afresh.
    omit: ['syncCursor', 'pageCursor', 'roundStartedAt', 'lastSyncedAt'],
    arrive(row) {
      row.syncRound = 0;
    },
    providerRef: (row) => ({
      mailboxId: row.mailboxId as `mbx_${string}`,
      providerId: row.providerCalendarId as string,
    }),
  },
  {
    entity: 'calendar_preference',
    table: calendarPreferences,
    rows: (owner) =>
      and(
        eq(calendarPreferences.organizationId, owner.organizationId),
        eq(calendarPreferences.userId, owner.userId),
        sql`${calendarPreferences.calendarId} in (${userCalendarIds(owner)})`,
      )!,
    userColumns: ['userId'],
    occupies: true,
  },
];

export const calendarArchiveLifecycle: DataLifecycle = tableLifecycle(CALENDAR_TABLES);
