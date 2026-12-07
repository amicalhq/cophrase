// SPDX-License-Identifier: AGPL-3.0-only

// One `check_in` notification per check-in: when a scheduled check-in passes, the threads held
// since the previous one are released into the Inbox, and the user gets a single summary instead
// of one notification per message (decide.ts, row 8); "Check in now" counts, quiet hours skip it.
// Run from the mail scheduler (every minute);
// the row id is derived from the user and checkpoint, so a check-in never notifies twice. A
// check-in missed while the app was closed is summarised only within an hour of it.
import { checkpoint, HomeSetting, NotificationsSetting } from '@cophrase/contracts';
import { userSettings, type Database, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { notificationIdFor } from '../senders/ingest.ts';
import { rowsOf } from '../threads.ts';
import { inQuietHours } from './decide.ts';
import { homeWorkspace } from '../settings.ts';

const LATE_LIMIT_MS = 60 * 60_000;

/** Sends due summaries; returns where to signal clients (organization and change seq). */
export async function sendCheckInSummaries(
  db: Database,
  now: Date,
): Promise<{ organizationId: Id<'org'>; seq: string }[]> {
  const rows = await db
    .select({
      organizationId: userSettings.organizationId,
      userId: userSettings.userId,
      value: userSettings.value,
    })
    .from(userSettings)
    .where(
      and(
        eq(userSettings.key, 'home'),
        sql`${userSettings.value}->'checkIns'->>'enabled' = 'true'`,
      ),
    );
  const sent: { organizationId: Id<'org'>; seq: string }[] = [];
  for (const row of rows) {
    const home = HomeSetting.safeParse(row.value);
    if (!home.success) continue;
    const schedule = {
      enabled: home.data.checkIns.enabled,
      times: home.data.checkIns.times,
      timeZone: home.data.checkIns.timeZone,
      // "Check in now" is a check-in too: its summary goes out at the next scheduler tick.
      manualCheckInAt: home.data.manualCheckInAt,
    };
    const at = checkpoint(now, schedule);
    if (!at || now.getTime() - at.getTime() > LATE_LIMIT_MS) continue;
    const previous =
      checkpoint(new Date(at.getTime() - 1), schedule) ?? new Date(at.getTime() - 86_400_000);
    const [settingsRow] = await db
      .select({ value: userSettings.value })
      .from(userSettings)
      .where(
        organizationScope(row.organizationId).where(
          userSettings,
          eq(userSettings.userId, row.userId),
          eq(userSettings.key, 'notifications'),
        ),
      );
    const notifications = NotificationsSetting.safeParse(settingsRow?.value ?? {});
    if (notifications.success && !notifications.data.enabled) continue;
    // Quiet hours silence summaries like any notification.
    if (notifications.success && inQuietHours(now, notifications.data.quietHours)) continue;
    // With a home settings reader, `home` is kept in the person's home and the merged Inbox
    // spans every workspace: only the home's row counts, and it counts held threads in every
    // workspace the person is still a member of (and is written in the home). A row left in
    // another workspace is skipped. Without a reader, the row's own workspace only.
    const homeId = await homeWorkspace(db, row.userId);
    if (homeId && homeId !== row.organizationId) continue;
    const everywhere = homeId === row.organizationId;
    // Threads of mailboxes that are still there and in the person's unified Inbox.
    const counted = await db.execute(sql`
      select count(*)::int as count from mail.thread_states ts
        join mail.threads t on t.id = ts.thread_id and t.organization_id = ts.organization_id
        join mail.mailboxes mb on mb.id = t.mailbox_id and mb.organization_id = t.organization_id
      where ts.user_id = ${row.userId}
        ${everywhere ? sql`` : sql`and ts.organization_id = ${row.organizationId}`}
        and mb.status <> 'removing'
        and exists (select 1 from members m where m.organization_id = ts.organization_id
          and m.user_id = ts.user_id)
        and not exists (select 1 from mail.mailbox_preferences mp where mp.user_id = ts.user_id
          and mp.mailbox_id = mb.id and mp.include_in_unified = false)
        and ts.screen is null and ts.snoozed_until is null
        and ts.done_at is null
        and ts.held_since > ${previous.toISOString()}::timestamptz
        and ts.held_since <= ${at.toISOString()}::timestamptz`);
    const count = rowsOf<{ count: number }>(counted)[0]?.count ?? 0;
    if (count === 0) continue;
    const created = await db.transaction((tx) =>
      createNotificationIn(tx, {
        id: notificationIdFor(`check_in:${row.organizationId}:${row.userId}:${at.toISOString()}`),
        organizationId: row.organizationId,
        userId: row.userId,
        data: { kind: 'check_in', count, checkpoint: at.toISOString() },
      }),
    );
    if (created.seq) sent.push({ organizationId: row.organizationId, seq: created.seq });
  }
  return sent;
}
