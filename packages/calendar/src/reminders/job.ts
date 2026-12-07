// SPDX-License-Identifier: AGPL-3.0-only

// The `calendar.reminders:<organizationId>` job: writes `event_reminder` notifications (claimed
// by one device through `notification.claim`, desktop also with windows closed) for the
// organization's users, each exactly once per instance and offset.
//
// A run reads the user's instances from now (minus the missed-reminder grace) to the horizon
// plus the longest reminder lead through the instance read path (recurring series expand
// there), fires what is due, and schedules itself at the next fire time inside the horizon,
// and at the latest in an hour. Sync runs and the scheduler wake it after changes.
//
// Exactly once: the `reminder_log` primary key (user, event, instance start, offset) is
// inserted in the same transaction as the notification, so two runners, a restart or a retry
// meet the key and the second writes nothing. The row is re-read `for share` first, so a
// change (declined, moved, cancelled, reminders edited) that landed since the read defers the
// reminder to the next run instead of notifying about stale data.
//
// Rules:
// - A missed reminder (the app was closed) shows only while the event has not started more
//   than 10 minutes ago; instances that started earlier are not considered at all.
// - Several offsets due together notify once, for the closest one; all are logged. A newly
//   added earlier offset stays silent when a closer one already fired.
// - Declined, cancelled and free/busy-only instances never remind; a calendar whose
//   preference says `notifications: off`, and calendars being purged, are skipped.
// - Quiet hours (`notifications.quietHours`) silence reminders only when
//   `calendar.remindDuringQuietHours` is off; a silenced reminder is logged, not postponed.
import { type CalendarInstance, type NotificationData } from '@cophrase/contracts';
import { writeBatch, type Database, type Transaction, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  accessibleMailboxes,
  CALENDAR_JOBS,
  ensureKeyedJobTx,
  inQuietHours,
  noLiveJob,
  readUserSetting,
  type OrphanedJob,
} from '@cophrase/mail';
import { createNotificationIn, type JobContext } from '@cophrase/server';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { liveCalendars } from '../entities.ts';
import { readInstances, type ReadDeps } from '../read/instances.ts';
import { calendarSettings, calendarTimeZone } from '../read/settings.ts';
import { calendarPreferences, events, reminderLog } from '../schema.ts';
import {
  candidatesFor,
  logStart,
  popupOffsets,
  remindsAtAll,
  startDate,
  startInstant,
} from './due.ts';
import { CALENDAR_CAPABLE_SQL } from '../sync/providers.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Reminders inside this look-ahead are scheduled exactly; later ones wait for a recompute. */
export const REMINDER_HORIZON_MS = 48 * HOUR_MS;
/** A missed reminder shows only while its event started no more than this long ago. */
export const MISSED_GRACE_MS = 10 * MINUTE_MS;
/** The longest the job sleeps (events change without a sync noticing, settings change). */
export const REMINDER_RECHECK_MS = HOUR_MS;
/** A reminder deferred by a concurrent change looks again this soon. */
const RETRY_SOON_MS = 5_000;
/** After a user's pass failed: look again after this. */
const FAILED_RETRY_MS = 60_000;
/** `reminder_log` rows are kept this long. */
export const REMINDER_LOG_RETENTION_MS = 2 * DAY_MS;

export interface CalendarRemindersOptions {
  /**
   * The read path's caches (the module's); reminders read stored rows only, no provider.
   * `readThrough` is required by `readInstances` but never used without a provider reader.
   */
  deps: Pick<ReadDeps, 'expansions' | 'readThrough'>;
  now?: () => number;
  /** A user's pass failed (the others still run and the job still reschedules). */
  onError?: (error: unknown, context: { organizationId: Id<'org'>; userId: Id<'usr'> }) => void;
}

export interface RunOptions {
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  onError?: CalendarRemindersOptions['onError'];
}

export interface CalendarReminders {
  handle: (ctx: JobContext) => Promise<void>;
  orphaned: (db: Database, now: Date) => Promise<OrphanedJob[]>;
  /** One pass for an organization (tests and hosts that drive jobs directly). */
  run: (
    db: Database,
    organizationId: Id<'org'>,
    options?: RunOptions,
  ) => Promise<ReminderRunResult>;
}

export interface ReminderRunResult {
  /** When the job should run next: the earliest fire time inside the horizon, at most an hour. */
  next: Date;
  /** Reminders notified in this pass. */
  notified: number;
}

function organizationOf(value: unknown): Id<'org'> {
  const organizationId = (value as { organizationId?: unknown } | null)?.organizationId;
  if (typeof organizationId !== 'string' || !organizationId.startsWith('org_')) {
    throw new Error('calendar.reminders job without an organization id');
  }
  return organizationId as Id<'org'>;
}

/** Makes sure the organization's reminders job runs no later than `runAt` (also beside a running one). */
export function ensureRemindersTx(
  tx: Transaction,
  organizationId: Id<'org'>,
  runAt: Date = new Date(),
  options: { exceptJobId?: Id<'job'>; besideRunning?: boolean } = {},
): Promise<void> {
  return ensureKeyedJobTx(
    tx,
    CALENDAR_JOBS.reminders,
    { field: 'organizationId', value: organizationId },
    organizationId,
    { runAt, ...options },
  );
}

/** {@link ensureRemindersTx} in its own transaction. */
export function ensureReminders(
  db: Database,
  organizationId: Id<'org'>,
  runAt?: Date,
): Promise<void> {
  return writeBatch(
    db,
    (tx) => ensureRemindersTx(tx, organizationId, runAt, { besideRunning: true }),
    { label: 'calendar.reminders.schedule' },
  );
}

/** Control and bidi characters out, whitespace collapsed, capped (a title is provider text). */
function cleanSummary(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300)
  );
}

function joinUrlOf(instance: CalendarInstance): string | undefined {
  const url = instance.conference?.joinUrl;
  if (!url) return undefined;
  try {
    return new URL(url).protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

interface UserRun {
  next: number | null;
  notified: number;
  retrySoon: boolean;
  seq: string | undefined;
}

export function createCalendarReminders(options: CalendarRemindersOptions): CalendarReminders {
  const now = options.now ?? Date.now;

  async function runUser(
    db: Database,
    organizationId: Id<'org'>,
    userId: Id<'usr'>,
    at: number,
  ): Promise<UserRun> {
    const out: UserRun = { next: null, notified: 0, retrySoon: false, seq: undefined };
    const ctx = { organizationId, userId };
    const settings = await calendarSettings(db, ctx);
    const zone = calendarTimeZone(settings);
    // Quiet hours are the person's (kept in their home when the server registers one).
    const { quietHours } = await readUserSetting(db, ctx, 'notifications');
    const silenced =
      !settings.calendar.remindDuringQuietHours && inQuietHours(new Date(at), quietHours);

    const mailboxes = await accessibleMailboxes(ctx, db);
    const calendars = await liveCalendars(
      db,
      organizationId,
      mailboxes.map((mailbox) => mailbox.id),
    );
    if (calendars.length === 0) return out;
    const preferences = await db
      .select({
        calendarId: calendarPreferences.calendarId,
        notifications: calendarPreferences.notifications,
      })
      .from(calendarPreferences)
      .where(
        organizationScope(ctx).where(
          calendarPreferences,
          and(
            eq(calendarPreferences.userId, userId),
            inArray(
              calendarPreferences.calendarId,
              calendars.map((calendar) => calendar.id),
            ),
          ),
        ),
      );
    const off = new Set(
      preferences.filter((pref) => pref.notifications === 'off').map((pref) => pref.calendarId),
    );
    const remind = calendars.filter((calendar) => !off.has(calendar.id));
    if (remind.length === 0) return out;
    const byCalendar = new Map(remind.map((calendar) => [calendar.id, calendar]));

    const from = new Date(at - MISSED_GRACE_MS);
    const horizon = at + REMINDER_HORIZON_MS;
    // The window reaches as far past the horizon as the longest popup reminder in use.
    const remindIds = remind.map((calendar) => sql`${calendar.id}`);
    const leadResult: unknown = await db.execute(sql`
      select coalesce(max((o->>'minutes')::int), 0) as minutes
      from calendar.events e, jsonb_array_elements(e.reminders->'overrides') o
      where e.calendar_id in (${sql.join(remindIds, sql`, `)}) and o->>'method' = 'popup'
        and (e.kind = 'master'
          or coalesce(e.end_at, e.end_date::timestamptz) >= ${from.toISOString()}::timestamptz)`);
    const overrideLead = Number(
      (leadResult as { rows: { minutes: number | string }[] }).rows[0]?.minutes ?? 0,
    );
    const defaultLead = Math.max(
      0,
      ...remind.flatMap((calendar) =>
        calendar.defaultReminders.filter((r) => r.method === 'popup').map((r) => r.minutes),
      ),
    );
    const read = await readInstances(
      db,
      ctx,
      {
        from,
        to: new Date(horizon + Math.max(overrideLead, defaultLead) * MINUTE_MS),
        calendarIds: remind.map((calendar) => calendar.id),
      },
      { ...options.deps },
    );
    const items = read.items.filter(
      (item) => remindsAtAll(item.instance) && byCalendar.has(item.instance.calendarId),
    );
    if (items.length === 0) return out;

    const eventIds = [...new Set(items.map((item) => item.instance.eventId))];
    const rows = await db
      .select({ id: events.id, reminders: events.reminders })
      .from(events)
      .where(organizationScope(ctx).where(events, inArray(events.id, eventIds)));
    const remindersOf = new Map(rows.map((row) => [row.id, row.reminders]));
    const logged = await db
      .select({
        eventId: reminderLog.eventId,
        instanceStart: reminderLog.instanceStart,
        offsetMinutes: reminderLog.offsetMinutes,
      })
      .from(reminderLog)
      .where(
        organizationScope(ctx).where(
          reminderLog,
          and(eq(reminderLog.userId, userId), inArray(reminderLog.eventId, eventIds)),
        ),
      );
    const loggedOffsets = new Map<string, number[]>();
    for (const row of logged) {
      const key = `${row.eventId}\u0000${row.instanceStart.getTime()}`;
      // (`reminder_log.instance_start` is `logStart`: the instant, or UTC midnight of an all-day date.)
      loggedOffsets.set(key, [...(loggedOffsets.get(key) ?? []), row.offsetMinutes]);
    }

    for (const item of items) {
      const { instance } = item;
      const reminders = remindersOf.get(instance.eventId);
      if (!reminders) continue; // Deleted since the read.
      const calendar = byCalendar.get(instance.calendarId)!;
      const startMs = startInstant(instance, zone).getTime();
      // Started more than the grace ago: a missed reminder is no longer news.
      if (startMs < at - MISSED_GRACE_MS) continue;
      const candidates = candidatesFor(startMs, popupOffsets(reminders, calendar.defaultReminders));
      const keyMs = logStart(instance, startMs);
      const already = loggedOffsets.get(`${instance.eventId}\u0000${keyMs}`) ?? [];
      const due = candidates.filter((c) => c.fireAtMs <= at && !already.includes(c.offsetMinutes));
      for (const c of candidates) {
        if (c.fireAtMs > at && c.fireAtMs <= horizon) {
          out.next = out.next === null ? c.fireAtMs : Math.min(out.next, c.fireAtMs);
        }
      }
      if (due.length === 0) continue;
      const closest = Math.min(...due.map((c) => c.offsetMinutes));
      // A closer reminder already fired: the newly due ones are history.
      const quiet = already.some((offset) => offset < closest) || silenced;
      const data: NotificationData = {
        kind: 'event_reminder',
        eventId: instance.eventId,
        instanceKey: instance.instanceKey,
        summary: cleanSummary(instance.summary),
        startsAt: new Date(startMs).toISOString(),
        date: startDate(instance, startMs, zone),
        ...(joinUrlOf(instance) ? { joinUrl: joinUrlOf(instance)! } : {}),
      };
      const fired = await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ revision: events.revision })
          .from(events)
          .where(organizationScope(ctx).where(events, eq(events.id, instance.eventId)))
          .for('share');
        if (!current || current.revision !== instance.revision) return 'changed' as const;
        const inserted = await tx
          .insert(reminderLog)
          .values(
            due.map((c) => ({
              userId,
              eventId: instance.eventId,
              instanceStart: new Date(keyMs),
              offsetMinutes: c.offsetMinutes,
              organizationId,
              notifiedAt: new Date(at),
            })),
          )
          .onConflictDoNothing()
          .returning({ offsetMinutes: reminderLog.offsetMinutes });
        // Another runner logged the closest one first: it notified, we stay silent.
        if (quiet || !inserted.some((row) => row.offsetMinutes === closest)) {
          return 'logged' as const;
        }
        const created = await createNotificationIn(tx, { organizationId, userId, data });
        return { seq: created.seq };
      });
      if (fired === 'changed') {
        out.retrySoon = true;
      } else if (fired !== 'logged') {
        out.notified += 1;
        if (fired.seq) out.seq = fired.seq;
      }
    }
    return out;
  }

  async function usersOf(db: Database, organizationId: Id<'org'>): Promise<Id<'usr'>[]> {
    const result: unknown = await db.execute(sql`
      select distinct m.owner_user_id as "userId" from mail.mailboxes m
      where m.organization_id = ${organizationId} and m.owner_type = 'user'
        and m.owner_user_id is not null and ${CALENDAR_CAPABLE_SQL}
        and m.status <> 'removing' and 'calendar' = any(m.services)
      order by 1`);
    return (result as { rows: { userId: Id<'usr'> }[] }).rows.map((row) => row.userId);
  }

  async function run(
    db: Database,
    organizationId: Id<'org'>,
    runOptions: RunOptions = {},
  ): Promise<ReminderRunResult> {
    const at = now();
    let next: number | null = null;
    let notified = 0;
    let retrySoon = false;
    let failed = false;
    for (const userId of await usersOf(db, organizationId)) {
      // One user's failure (their rows, their notification) never stops the others' reminders.
      let user: UserRun;
      try {
        user = await runUser(db, organizationId, userId, at);
      } catch (error) {
        failed = true;
        (runOptions.onError ?? options.onError)?.(error, { organizationId, userId });
        continue;
      }
      notified += user.notified;
      retrySoon ||= user.retrySoon;
      if (user.next !== null) next = next === null ? user.next : Math.min(next, user.next);
      if (user.seq) runOptions.notifyChanges?.(organizationId, user.seq);
    }
    await db
      .delete(reminderLog)
      .where(
        organizationScope(organizationId).where(
          reminderLog,
          lt(reminderLog.notifiedAt, new Date(at - REMINDER_LOG_RETENTION_MS)),
        ),
      );
    const recheck = at + REMINDER_RECHECK_MS;
    const wake = failed
      ? at + FAILED_RETRY_MS
      : retrySoon
        ? at + RETRY_SOON_MS
        : Math.min(next === null ? recheck : Math.max(next, at + 1_000), recheck);
    // A failed user is tried again soon, but never later than the next due reminder of the rest.
    const capped = failed && next !== null ? Math.min(wake, Math.max(next, at + 1_000)) : wake;
    return { next: new Date(capped), notified };
  }

  return {
    run,
    async handle(ctx) {
      const organizationId = organizationOf(ctx.job.payload);
      let next = new Date(now() + FAILED_RETRY_MS);
      const reschedule = () =>
        writeBatch(
          ctx.db,
          (tx) =>
            ensureRemindersTx(tx, organizationId, next, {
              exceptJobId: ctx.job.id,
              besideRunning: true,
            }),
          { label: 'calendar.reminders.reschedule' },
        );
      try {
        const result = await run(ctx.db, organizationId, {
          notifyChanges: ctx.notifyChanges,
          onError: (error, who) => ctx.log.warn({ ...who, error }, 'calendar reminders failed'),
        });
        next = result.next;
      } catch (error) {
        // A pass that threw still leaves a successor, or the org's reminders would stop until
        // the scheduler's self-heal; the pass's own error is the one that surfaces.
        await reschedule().catch((rescheduleError: unknown) =>
          ctx.log.warn(
            { organizationId, error: rescheduleError },
            'calendar reminders reschedule failed',
          ),
        );
        throw error;
      }
      // Beside a running job, as the sync's wake-ups are.
      await reschedule();
    },
    async orphaned(db) {
      const result: unknown = await db.execute(sql`
        select distinct m.organization_id as "organizationId" from mail.mailboxes m
        where ${CALENDAR_CAPABLE_SQL} and m.status <> 'removing'
          and 'calendar' = any(m.services)
          and ${noLiveJob(CALENDAR_JOBS.reminders, 'organizationId', sql`m.organization_id`)}`);
      return (result as { rows: { organizationId: Id<'org'> }[] }).rows.map((row) => ({
        key: { field: 'organizationId', value: row.organizationId },
        organizationId: row.organizationId,
      }));
    },
  };
}
