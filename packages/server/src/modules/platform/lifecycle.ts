// SPDX-License-Identifier: AGPL-3.0-only

// The platform module's part of account removal (`dataLifecycle.purge`): the user's settings,
// notifications and uploads, their user-scoped change-log rows and command records (both can
// carry their data), queued jobs that name them, and any secret still owned by them once the
// other modules purged theirs (platform loads first, so it purges last). Org-scoped changes the
// user made stay for other members' feeds, with the actor replaced. Upload parts and owned blobs
// left unreferenced go through blob collection.
import {
  blobs,
  changes,
  commands,
  jobs,
  notifications,
  secrets,
  uploads,
  userSettings,
  type Database,
  organizationScope,
} from '@cophrase/db';
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { actorFor } from '../../context.ts';
import type { DataLifecycle, LifecycleScope, PurgeResult } from '../../lifecycle.ts';

/** Rows per table per purge call. */
export const PURGE_BATCH = 500;

/** The actor left on organization-scoped changes a removed person made. */
export const REMOVED_USER_ACTOR = 'system:removed-user';

/** The account removal job's kind; its own row is never purged. */
export const ACCOUNT_REMOVAL_JOB_KIND = 'workspace.remove-account';

/**
 * Deletes up to `limit` rows of `table` matching `where`, by `key`. Returns true when fewer than
 * `limit` matched (nothing left).
 */
export async function deleteBatch(
  db: Database,
  table: PgTable,
  key: PgColumn,
  where: SQL | undefined,
  limit = PURGE_BATCH,
): Promise<boolean> {
  const deleted = await db
    .delete(table)
    .where(inArray(key, db.select({ key }).from(table).where(where).limit(limit)))
    .returning({ key });
  return deleted.length < limit;
}

async function purgePlatform(ctx: LifecycleScope): Promise<PurgeResult> {
  const { db, organizationId, userId } = ctx;
  const actor = actorFor(userId);
  let done = true;
  const step = async (finished: Promise<boolean>) => {
    if (!(await finished)) done = false;
  };
  await db
    .delete(userSettings)
    .where(organizationScope(organizationId).where(userSettings, eq(userSettings.userId, userId)));
  await step(
    deleteBatch(
      db,
      notifications,
      notifications.id,
      and(eq(notifications.organizationId, organizationId), eq(notifications.userId, userId)),
    ),
  );
  await step(
    deleteBatch(
      db,
      uploads,
      uploads.id,
      and(eq(uploads.organizationId, organizationId), eq(uploads.userId, userId)),
    ),
  );
  await step(
    deleteBatch(
      db,
      changes,
      changes.seq,
      and(
        eq(changes.organizationId, organizationId),
        eq(changes.scopeType, 'user'),
        eq(changes.scopeId, userId),
      ),
    ),
  );
  await step(
    deleteBatch(
      db,
      commands,
      commands.id,
      and(eq(commands.organizationId, organizationId), eq(commands.actor, actor)),
    ),
  );
  await db
    .update(changes)
    .set({ actor: REMOVED_USER_ACTOR })
    .where(organizationScope(organizationId).where(changes, eq(changes.actor, actor)));
  // Organization-scoped rows whose data names them (a shared template they wrote, as it was):
  // the entities are gone or no longer theirs, and clients resnapshot past a gap.
  await step(
    deleteBatch(
      db,
      changes,
      changes.seq,
      and(
        eq(changes.organizationId, organizationId),
        eq(changes.scopeType, 'organization'),
        sql`${changes.data}::text like ${`%${userId}%`}`,
      ),
    ),
  );
  // Blobs they stored stay for whatever still references them, without naming them.
  await db
    .update(blobs)
    .set({ createdBy: null })
    .where(organizationScope(organizationId).where(blobs, eq(blobs.createdBy, userId)));
  // Queued work for the user (AI and mail jobs carry `userId` in their payload).
  await db
    .delete(jobs)
    .where(
      organizationScope(organizationId).where(
        jobs,
        ne(jobs.kind, ACCOUNT_REMOVAL_JOB_KIND),
        ne(jobs.status, 'running'),
        sql`${jobs.payload} ->> 'userId' = ${userId}`,
      ),
    );
  await db
    .delete(secrets)
    .where(organizationScope(organizationId).where(secrets, eq(secrets.owner, userId)));
  return { done };
}

export const platformLifecycle: DataLifecycle = {
  entities: [],
  purge: purgePlatform,
};
