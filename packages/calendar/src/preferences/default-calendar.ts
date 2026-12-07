// SPDX-License-Identifier: AGPL-3.0-only

// The calendar new events go to: `user_settings.calendar.defaultCalendarId` while it is still a
// live, writable calendar of the user's, else their first writable primary calendar, else the
// first writable one (a stale choice, such as a calendar that left the provider's list or lost
// write access, falls back instead of failing).
import { organizationScope } from '@cophrase/db';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { inArray } from 'drizzle-orm';
import { liveCalendars, type CalendarRow } from '../entities.ts';
import { calendarSettings } from '../read/settings.ts';

const WRITABLE = new Set(['owner', 'writer']);

/** The calendar for a new event, or null when the user has no writable calendar. */
export async function defaultCalendar(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<CalendarRow | null> {
  const accessible = await accessibleMailboxes(ctx, db);
  if (accessible.length === 0) return null;
  const rows = await db
    .select({ id: mailboxes.id, capabilities: mailboxes.capabilities })
    .from(mailboxes)
    .where(
      organizationScope(ctx).where(
        mailboxes,
        inArray(
          mailboxes.id,
          accessible.map((mailbox) => mailbox.id),
        ),
      ),
    );
  // A mailbox whose grant is read-only cannot take new events.
  const writableMailboxes = rows
    .filter((row) => row.capabilities.calendar?.write)
    .map((row) => row.id);
  const live = (await liveCalendars(db, ctx.organizationId, writableMailboxes)).filter((calendar) =>
    WRITABLE.has(calendar.accessRole),
  );
  if (live.length === 0) return null;
  const { calendar } = await calendarSettings(db, ctx);
  return (
    live.find((row) => row.id === calendar.defaultCalendarId) ??
    live.find((row) => row.isPrimary) ??
    live[0]!
  );
}
