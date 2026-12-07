// SPDX-License-Identifier: AGPL-3.0-only

// Per-calendar preferences: the `calendar_preference` entity (scope `user`, entity id the
// calendar id) and `calendar.preference.set`. One snapshot row per live calendar of the user's
// mailboxes, with the defaults (revision 0) where nothing was ever set: visible, no color
// override, notifications from the provider, in Today, and available only when the user owns
// the calendar. The row is written on the first change and removed with its calendar.
import { organizationScope } from '@cophrase/db';
import {
  CALENDAR_COMMANDS,
  CALENDAR_ENTITIES,
  CalendarPreference,
  SetCalendarPreferencePayload,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { defineCommand, defineEntity, ServerError, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { liveCalendarCondition, type CalendarRow } from '../entities.ts';
import { ensureRemindersTx } from '../reminders/job.ts';
import { calendarPreferences, calendars } from '../schema.ts';

type PreferenceRow = typeof calendarPreferences.$inferSelect;

const EMPTY: SnapshotPage = { rows: [], hasMore: false };

/** What a calendar has before the user sets anything. */
export function defaultPreference(calendar: Pick<CalendarRow, 'accessRole'>) {
  return {
    visible: true,
    color: null,
    notifications: 'provider' as const,
    includeInToday: true,
    useForAvailability: calendar.accessRole === 'owner',
  };
}

export function toCalendarPreference(
  calendar: Pick<CalendarRow, 'id' | 'accessRole'>,
  userId: Id<'usr'>,
  row: PreferenceRow | undefined,
): CalendarPreference {
  const defaults = defaultPreference(calendar);
  return {
    calendarId: calendar.id,
    userId,
    visible: row?.visible ?? defaults.visible,
    color: row ? row.color : defaults.color,
    notifications: row?.notifications ?? defaults.notifications,
    includeInToday: row?.includeInToday ?? defaults.includeInToday,
    useForAvailability: row?.useForAvailability ?? defaults.useForAvailability,
    revision: row?.revision ?? 0,
  };
}

/** The live calendars of the user's mailboxes (ascending id, after `cursor`). */
async function userCalendars(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  cursor: string | undefined,
  limit: number,
): Promise<CalendarRow[]> {
  const mailboxes = await accessibleMailboxes(ctx, db);
  if (mailboxes.length === 0) return [];
  return db
    .select()
    .from(calendars)
    .where(
      organizationScope(ctx.organizationId).where(
        calendars,
        inArray(
          calendars.mailboxId,
          mailboxes.map((mailbox) => mailbox.id),
        ),
        liveCalendarCondition(),
        cursor ? gt(calendars.id, cursor as Id<'cal'>) : undefined,
      ),
    )
    .orderBy(asc(calendars.id))
    .limit(limit);
}

export const calendarPreferenceEntity = defineEntity({
  name: CALENDAR_ENTITIES.calendarPreference,
  schema: CalendarPreference,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const rows = await userCalendars(tx, ctx, cursor, limit + 1);
    if (rows.length === 0) return EMPTY;
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    const stored = await tx
      .select()
      .from(calendarPreferences)
      .where(
        organizationScope(ctx).where(
          calendarPreferences,
          and(
            eq(calendarPreferences.userId, ctx.userId),
            inArray(
              calendarPreferences.calendarId,
              kept.map((row) => row.id),
            ),
          ),
        ),
      );
    const byCalendar = new Map(stored.map((row) => [row.calendarId, row]));
    return {
      rows: kept.map((calendar) => {
        const data = toCalendarPreference(calendar, ctx.userId, byCalendar.get(calendar.id));
        return { entityId: calendar.id, revision: data.revision, data };
      }),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

/**
 * `calendar.preference.set`: changes the caller's preferences for one calendar; omitted fields
 * keep their value, a change that alters nothing writes nothing. A `notifications` change also
 * wakes the reminders job, so turning a calendar's reminders on takes effect at once.
 */
export const setCalendarPreference = defineCommand({
  type: CALENDAR_COMMANDS.setPreference,
  apiScope: 'settings',
  payload: SetCalendarPreferencePayload,
  async handle(ctx, payload, tx): Promise<CalendarPreference> {
    const mailboxes = await accessibleMailboxes(ctx, tx);
    // Held until commit: the calendar cannot be deleted under the new preference row.
    const [calendar] = await tx
      .select()
      .from(calendars)
      .where(
        organizationScope(ctx.organizationId).where(
          calendars,
          eq(calendars.id, payload.calendarId),
          liveCalendarCondition(),
        ),
      )
      .for('share');
    if (!calendar || !mailboxes.some((mailbox) => mailbox.id === calendar.mailboxId)) {
      throw new ServerError('not_found', 'Calendar not found', { calendarId: payload.calendarId });
    }
    const [current] = await tx
      .select()
      .from(calendarPreferences)
      .where(
        organizationScope(ctx).where(
          calendarPreferences,
          and(
            eq(calendarPreferences.userId, ctx.userId),
            eq(calendarPreferences.calendarId, calendar.id),
          ),
        ),
      )
      .for('update');
    const before = toCalendarPreference(calendar, ctx.userId, current);
    const next = {
      visible: payload.visible ?? before.visible,
      color: payload.color !== undefined ? payload.color : before.color,
      notifications: payload.notifications ?? before.notifications,
      includeInToday: payload.includeInToday ?? before.includeInToday,
      useForAvailability: payload.useForAvailability ?? before.useForAvailability,
    };
    // Nothing changes, not even a first row for a calendar that stays at its defaults.
    if (
      before.visible === next.visible &&
      before.color === next.color &&
      before.notifications === next.notifications &&
      before.includeInToday === next.includeInToday &&
      before.useForAvailability === next.useForAvailability
    ) {
      return before;
    }
    const [row] = await tx
      .insert(calendarPreferences)
      .values(
        organizationScope(ctx.organizationId).values({
          userId: ctx.userId,
          calendarId: calendar.id,
          ...next,
          revision: 1,
        }),
      )
      .onConflictDoUpdate({
        target: [calendarPreferences.userId, calendarPreferences.calendarId],
        set: {
          ...next,
          revision: sql`${calendarPreferences.revision} + 1`,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    const preference = toCalendarPreference(calendar, ctx.userId, row);
    ctx.recordChange({
      scopeType: 'user',
      scopeId: ctx.userId,
      entity: CALENDAR_ENTITIES.calendarPreference,
      entityId: calendar.id,
      op: 'upsert',
      revision: preference.revision,
      data: preference,
    });
    if (before.notifications !== next.notifications) {
      await ensureRemindersTx(tx, ctx.organizationId, new Date(), { besideRunning: true });
    }
    return preference;
  },
});
