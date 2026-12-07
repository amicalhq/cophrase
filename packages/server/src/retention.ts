// SPDX-License-Identifier: AGPL-3.0-only

// Retention: a daily job deletes
// changes older than CHANGES_RETENTION_DAYS and records `pruned_through_seq` (older cursors get
// `410 cursor_expired`), and deletes command idempotency records of the same age: a retry older
// than the change log cannot be replayed. The period is read from the job's clock
// (`JobContext.now`) unless the job was built with its own.
import { commands, pruneChanges, type Database } from '@cophrase/db';
import { inArray, lt } from 'drizzle-orm';
import type { JobDefinition } from './jobs.ts';

export const PRUNE_CHANGES_JOB = 'core.prune-changes';
export const DAY_MS = 86_400_000;

/** Deletes command records created before `olderThan`, `batchSize` rows per statement. */
export async function pruneCommands(
  db: Database,
  olderThan: Date,
  options: { batchSize?: number } = {},
): Promise<number> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 5000));
  let total = 0;
  for (;;) {
    const batch = db
      .select({ id: commands.id })
      .from(commands)
      .where(lt(commands.createdAt, olderThan))
      .limit(batchSize);
    const deleted = await db
      .delete(commands)
      .where(inArray(commands.id, batch))
      .returning({ id: commands.id });
    total += deleted.length;
    if (deleted.length < batchSize) return total;
  }
}

export function pruneChangesJob(
  retentionDays: number,
  now?: () => number,
  options: { batchSize?: number } = {},
): JobDefinition {
  return {
    schedule: { everyMs: DAY_MS },
    async handle(ctx) {
      const { db, log } = ctx;
      const cutoff = new Date((now ?? ctx.now)() - retentionDays * DAY_MS);
      const results = await pruneChanges(db, cutoff, options);
      const deleted = results.reduce((sum, result) => sum + result.deleted, 0);
      const commandsDeleted = await pruneCommands(db, cutoff, options);
      log.info(
        { organizations: results.length, deleted, commands: commandsDeleted },
        'pruned change log and command records',
      );
    },
  };
}
