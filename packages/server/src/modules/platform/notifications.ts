// SPDX-License-Identifier: AGPL-3.0-only

// In-app notifications: the `notification` feed entity (scope `user`), `notification.claim`
// and `notification.dismiss`, the internal `createNotification` API other modules call, and
// pruning. Notification content is chosen by the caller and validated against
// `NotificationData`; this module never builds text.
import type { ClaimNotificationsResult } from '@cophrase/contracts';
import {
  ClaimNotificationsPayload,
  DismissNotificationsPayload,
  NOTIFICATION_COMMANDS,
  NOTIFICATION_ENTITIES,
  Notification,
  NotificationData,
} from '@cophrase/contracts';
import {
  appendChanges,
  notifications,
  type Database,
  type NewChange,
  type Transaction,
  organizationScope,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { asc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  defineCommand,
  defineEntity,
  type CommandContext,
  type SnapshotPage,
} from '../../module.ts';
import type { JobDefinition } from '../../jobs.ts';
import { notificationHooks, queueNotificationHook } from '../../notification-hooks.ts';

type NotificationRow = typeof notifications.$inferSelect;

/** Rows older than this are deleted by the prune job. */
export const NOTIFICATION_RETENTION_DAYS = 7;
/** Per user, the newest this many rows are kept; older ones are deleted by the prune job. */
export const NOTIFICATION_MAX_PER_USER = 200;
export const PRUNE_NOTIFICATIONS_JOB = 'platform.prune-notifications';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SYSTEM_ACTOR = 'system:notifications';

export function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    userId: row.userId,
    data: row.data as NotificationData,
    claimedBy: row.claimedBy,
    dismissedAt: row.dismissedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision,
  };
}

function upsertChange(row: NotificationRow, commandActor?: string): NewChange {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: NOTIFICATION_ENTITIES.notification,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    actor: commandActor ?? SYSTEM_ACTOR,
    data: toNotification(row),
  };
}

export interface CreateNotificationInput {
  organizationId: Id<'org'>;
  /** Recipient. Notifications are per user; the feed delivers them to this user only. */
  userId: Id<'usr'>;
  /** One of the `NotificationData` kinds (`new_mail`, `check_in`, `snooze_wake`, `write_failed`). */
  data: NotificationData;
  /**
   * Optional caller-chosen id (`newId('ntf')`) that makes the call idempotent: a second call
   * with the same id creates nothing and returns the existing row.
   */
  id?: Id<'ntf'>;
}

export interface CreatedNotification {
  notification: Notification;
  /** False when `id` already existed. */
  created: boolean;
  /**
   * The change-log seq of the new row, to pass to `notifyChanges` / `events.notifyChanges`
   * after the transaction commits so connected clients pull; undefined when nothing was created.
   */
  seq: string | undefined;
}

/**
 * Creates a notification inside the caller's transaction and appends it to the user's change
 * feed. This is the internal API other modules call (mail write-back failures, new-mail
 * decisions, snooze wakes); it is not a command, so clients cannot create notifications.
 * Call `events.notifyChanges(organizationId, seq)` (or the job context's `notifyChanges`)
 * after commit.
 */
export async function createNotificationIn(
  tx: Transaction,
  input: CreateNotificationInput,
): Promise<CreatedNotification> {
  const data = NotificationData.parse(input.data);
  const [row] = await tx
    .insert(notifications)
    .values(
      organizationScope(input.organizationId).values({
        id: input.id ?? newId('ntf'),
        userId: input.userId,
        data,
      }),
    )
    .onConflictDoNothing({ target: notifications.id })
    .returning();
  if (!row) {
    const [existing] = await tx
      .select()
      .from(notifications)
      .where(
        organizationScope(input.organizationId).where(
          notifications,
          eq(notifications.id, input.id!),
        ),
      );
    if (!existing) throw new Error(`Notification id ${input.id} belongs to another organization`);
    return { notification: toNotification(existing), created: false, seq: undefined };
  }
  const [seq] = await appendChanges(tx, input.organizationId, [upsertChange(row)]);
  await queueNotificationHook(tx, input.organizationId, {
    event: 'created',
    rows: [{ id: row.id, userId: row.userId, organizationId: row.organizationId }],
  });
  return { notification: toNotification(row), created: true, seq };
}

/** {@link createNotificationIn} in its own transaction, for callers without one open. */
export function createNotification(
  db: Database,
  input: CreateNotificationInput,
): Promise<CreatedNotification> {
  return db.transaction((tx) => createNotificationIn(tx, input));
}

function ownedRowsLocked(tx: Transaction, ctx: CommandContext, ids: readonly Id<'ntf'>[]) {
  // Locked in id order so concurrent multi-row claims cannot deadlock.
  return tx
    .select()
    .from(notifications)
    .where(
      organizationScope(ctx.organizationId).where(
        notifications,
        inArray(notifications.id, [...new Set(ids)]),
        eq(notifications.userId, ctx.userId),
      ),
    )
    .orderBy(asc(notifications.id))
    .for('update');
}

const bump = () => ({ revision: sql`${notifications.revision} + 1` });

/**
 * First claim wins: a row is claimed by the first device whose claim reaches it while it is
 * unclaimed and not dismissed. Result: the ids this device now holds (a repeated claim by the
 * same device still lists the row). The row lock makes two simultaneous claims serialize.
 * Notification hooks hear of every row the device holds, with whether its user was active there.
 */
export const claimNotifications = defineCommand({
  type: NOTIFICATION_COMMANDS.claim,
  apiScope: 'read',
  payload: ClaimNotificationsPayload,
  async handle(ctx, payload, tx): Promise<z.infer<typeof ClaimNotificationsResult>> {
    const rows = await ownedRowsLocked(tx, ctx, payload.ids);
    const claimed: Id<'ntf'>[] = [];
    for (const row of rows) {
      if (row.dismissedAt) continue;
      if (row.claimedBy === payload.deviceId) {
        claimed.push(row.id);
        continue;
      }
      if (row.claimedBy !== null) continue;
      const [updated] = await tx
        .update(notifications)
        .set({ claimedBy: payload.deviceId, ...bump() })
        .where(organizationScope(ctx).where(notifications, eq(notifications.id, row.id)))
        .returning();
      ctx.recordChange(upsertChange(updated!, ctx.actor));
      claimed.push(row.id);
    }
    return { claimed };
  },
  afterCommit(ctx, payload, result) {
    for (const notificationId of result.claimed) {
      void notificationHooks.claimed({
        notificationId,
        userId: ctx.userId,
        deviceId: payload.deviceId,
        active: payload.active,
      });
    }
  },
});

/** Marks notifications read and dismissed; already dismissed or unknown ids are ignored. */
export const dismissNotifications = defineCommand({
  type: NOTIFICATION_COMMANDS.dismiss,
  apiScope: 'triage',
  payload: DismissNotificationsPayload,
  async handle(ctx, payload, tx) {
    const rows = await ownedRowsLocked(tx, ctx, payload.ids);
    const dismissed: Id<'ntf'>[] = [];
    for (const row of rows) {
      if (row.dismissedAt) continue;
      const [updated] = await tx
        .update(notifications)
        .set({ dismissedAt: sql`now()`, ...bump() })
        .where(organizationScope(ctx).where(notifications, eq(notifications.id, row.id)))
        .returning();
      ctx.recordChange(upsertChange(updated!, ctx.actor));
      dismissed.push(row.id);
    }
    return { dismissed };
  },
  afterCommit(ctx, _payload, result) {
    void notificationHooks.cleared(result.dismissed.map((id) => ({ id, userId: ctx.userId })));
  },
});

export const notificationEntity = defineEntity({
  name: NOTIFICATION_ENTITIES.notification,
  schema: Notification,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(notifications)
      .where(
        organizationScope(ctx.organizationId).where(
          notifications,
          eq(notifications.userId, ctx.userId),
          cursor ? gt(notifications.id, cursor as Id<'ntf'>) : undefined,
        ),
      )
      .orderBy(asc(notifications.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toNotification(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

export interface PruneNotificationsOptions {
  /** Delete rows created before `now - maxAgeMs`. Default 7 days. */
  maxAgeMs?: number;
  /** Keep this many newest rows per user. Default 200. */
  maxPerUser?: number;
  now?: () => number;
  /** Rows deleted per statement. Default 500. */
  batchSize?: number;
}

export interface PruneNotificationsResult {
  deleted: number;
  /** Highest change seq appended per organization (to signal clients). */
  seqs: Map<Id<'org'>, string>;
}

/**
 * Deletes expired notifications and those beyond the per-user cap, and appends a `delete`
 * change for each so clients drop them too.
 */
export async function pruneNotifications(
  db: Database,
  options: PruneNotificationsOptions = {},
): Promise<PruneNotificationsResult> {
  const maxAgeMs = options.maxAgeMs ?? NOTIFICATION_RETENTION_DAYS * DAY_MS;
  const maxPerUser = Math.max(0, Math.trunc(options.maxPerUser ?? NOTIFICATION_MAX_PER_USER));
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 500));
  const cutoff = new Date((options.now ?? Date.now)() - maxAgeMs);
  const result: PruneNotificationsResult = { deleted: 0, seqs: new Map() };

  const ranked = db
    .select({
      id: notifications.id,
      rank: sql<number>`row_number() over (partition by ${notifications.organizationId}, ${notifications.userId} order by ${notifications.id} desc)`.as(
        'rank',
      ),
    })
    .from(notifications)
    .as('ranked');

  const pass = async (pick: () => Promise<{ id: Id<'ntf'> }[]>) => {
    for (;;) {
      const picked = await pick();
      if (picked.length === 0) return;
      const ids = picked.map((row) => row.id);
      await db.transaction(async (tx) => {
        const deleted = await tx
          .delete(notifications)
          .where(inArray(notifications.id, ids))
          .returning();
        const byOrganization = Map.groupBy(deleted, (row) => row.organizationId);
        for (const [organizationId, rows] of byOrganization) {
          const seqs = await appendChanges(
            tx,
            organizationId,
            rows.map((row): NewChange => ({
              scopeType: 'user',
              scopeId: row.userId,
              entity: NOTIFICATION_ENTITIES.notification,
              entityId: row.id,
              op: 'delete',
              revision: row.revision + 1,
              actor: SYSTEM_ACTOR,
            })),
          );
          const last = seqs.at(-1);
          if (last) result.seqs.set(organizationId, last);
        }
        result.deleted += deleted.length;
      });
      if (picked.length < batchSize) return;
    }
  };

  await pass(() =>
    db
      .select({ id: notifications.id })
      .from(notifications)
      .where(lt(notifications.createdAt, cutoff))
      .limit(batchSize),
  );
  await pass(() =>
    db
      .select({ id: ranked.id })
      .from(ranked)
      .where(sql`${ranked.rank} > ${maxPerUser}`)
      .limit(batchSize),
  );
  return result;
}

export function pruneNotificationsJob(options: PruneNotificationsOptions = {}): JobDefinition {
  return {
    schedule: { everyMs: HOUR_MS },
    async handle({ db, log, notifyChanges }) {
      const { deleted, seqs } = await pruneNotifications(db, options);
      for (const [organizationId, seq] of seqs) notifyChanges(organizationId, seq);
      if (deleted > 0) log.info({ deleted }, 'pruned notifications');
    },
  };
}
