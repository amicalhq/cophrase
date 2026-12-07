// SPDX-License-Identifier: AGPL-3.0-only

// Usage retention: `ai_usage` rows (one per model call) are kept 13 months, long enough to
// answer a question about any month's usage a year later, then deleted by a daily job on the
// job's clock (`JobContext.now`). Server-wide: every workspace's rows age the same way.
import type { Database } from '@cophrase/db';
import type { JobDefinition } from '@cophrase/server';
import { inArray, lt } from 'drizzle-orm';
import { aiUsage } from '../schema.ts';

export const PRUNE_USAGE_JOB = 'ai.prune_usage';
export const USAGE_RETENTION_MONTHS = 13;

/** The start of the retention window: `now` less 13 calendar months (UTC). */
export function usageCutoff(now: number): Date {
  const date = new Date(now);
  const target = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() - USAGE_RETENTION_MONTHS,
      1,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
  // The same day of the month, or the month's last day when it is shorter.
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}

/** Deletes usage rows created before `olderThan`, `batchSize` per statement. Returns how many. */
export async function pruneUsage(
  db: Database,
  olderThan: Date,
  options: { batchSize?: number } = {},
): Promise<number> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 5000));
  let total = 0;
  for (;;) {
    const batch = db
      .select({ id: aiUsage.id })
      .from(aiUsage)
      .where(lt(aiUsage.createdAt, olderThan))
      .limit(batchSize);
    const deleted = await db
      .delete(aiUsage)
      .where(inArray(aiUsage.id, batch))
      .returning({ id: aiUsage.id });
    total += deleted.length;
    if (deleted.length < batchSize) return total;
  }
}

/** Daily: deletes usage rows older than `USAGE_RETENTION_MONTHS`. */
export function pruneUsageJob(options: { batchSize?: number } = {}): JobDefinition {
  return {
    schedule: { everyMs: 86_400_000 },
    async handle(ctx) {
      const deleted = await pruneUsage(ctx.db, usageCutoff(ctx.now()), options);
      if (deleted > 0) ctx.log.info({ deleted }, 'pruned ai usage rows');
    },
  };
}
