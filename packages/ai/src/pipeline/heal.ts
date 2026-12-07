// SPDX-License-Identifier: AGPL-3.0-only

// Self-healing (`ai.heal`, every 5 minutes; the mail module's own list does not know AI kinds):
// recreates a lost drain for every mailbox with pending events, a lost scheduler for every
// organization with scheduled automations, and a backfill whose job failed for good (at most
// `BACKFILL_HEAL_LIMIT` times per backfill); wakes events waiting for a body that has since been
// stored; then deletes settled domain events older than 7 days. Recreated jobs go through `ensureKeyedJobTx` (organization lock, then the job's key).
import { enqueueJob, jobs, type Database } from '@cophrase/db';
import { ensureMailboxJobTx } from '@cophrase/mail';
import type { JobDefinition } from '@cophrase/server';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { AI_PIPELINE_JOB } from '../ids.ts';
import { AI_BACKFILL_JOB } from '../labeling/backfill.ts';
import { ensureSchedulerTx, orphanedSchedulers } from '../scheduler/job.ts';
import { orphanedDrains, pruneSettledEvents, wakeBodyWaits } from './events.ts';

export const HEAL_EVERY_MS = 300_000;
/** A backfill whose job failed is queued again at most this many times. */
export const BACKFILL_HEAL_LIMIT = 3;
const BACKFILL_HEAL_WINDOW_MS = 86_400_000;

export interface HealResult {
  drains: number;
  schedulers: number;
  backfills: number;
  pruned: number;
}

/** Backfills whose newest job failed (not cancelled) within the last day, with none live. */
async function healBackfills(db: Database, now: Date): Promise<number> {
  const failed = await db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, AI_BACKFILL_JOB),
        eq(jobs.status, 'failed'),
        gt(jobs.updatedAt, new Date(now.getTime() - BACKFILL_HEAL_WINDOW_MS)),
        sql`coalesce((${jobs.payload} ->> 'cancelled')::boolean, false) is false`,
        sql`coalesce((${jobs.payload} ->> 'healed')::int, 0) < ${BACKFILL_HEAL_LIMIT}`,
      ),
    )
    .orderBy(desc(jobs.updatedAt));
  let healed = 0;
  const seen = new Set<string>();
  for (const job of failed) {
    const payload = job.payload as { labelId?: string; userId?: string; healed?: number };
    if (!payload.labelId || !payload.userId) continue;
    const key = `${payload.labelId}:${payload.userId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const requeued = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${AI_BACKFILL_JOB}:${key}`}, 0))`,
      );
      const [newer] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, AI_BACKFILL_JOB),
            sql`${jobs.payload} ->> 'labelId' = ${payload.labelId!}`,
            sql`${jobs.payload} ->> 'userId' = ${payload.userId!}`,
            sql`(${jobs.status} in ('queued', 'running') or ${jobs.createdAt} > ${job.createdAt.toISOString()}::timestamptz)`,
          ),
        )
        .limit(1);
      if (newer) return false;
      await enqueueJob(tx, {
        kind: AI_BACKFILL_JOB,
        organizationId: job.organizationId,
        payload: { ...payload, healed: (payload.healed ?? 0) + 1 },
        maxAttempts: job.maxAttempts,
      });
      return true;
    });
    if (requeued) healed += 1;
  }
  return healed;
}

export async function heal(db: Database, now: Date): Promise<HealResult> {
  // A drain already queued for their retry time is moved up to now.
  for (const { mailboxId, organizationId } of await wakeBodyWaits(db, now)) {
    await db.transaction((tx) =>
      ensureMailboxJobTx(tx, AI_PIPELINE_JOB, { id: mailboxId, organizationId }),
    );
  }
  const drains = await orphanedDrains(db);
  for (const { mailboxId, organizationId } of drains) {
    await db.transaction((tx) =>
      ensureMailboxJobTx(tx, AI_PIPELINE_JOB, { id: mailboxId, organizationId }),
    );
  }
  const schedulers = await orphanedSchedulers(db);
  for (const { organizationId, at } of schedulers) {
    await db.transaction((tx) => ensureSchedulerTx(tx, organizationId, at < now ? now : at));
  }
  const backfills = await healBackfills(db, now);
  const pruned = await pruneSettledEvents(db, now);
  return { drains: drains.length, schedulers: schedulers.length, backfills, pruned };
}

export function healJob(deps: AiDeps): JobDefinition {
  return {
    schedule: { everyMs: HEAL_EVERY_MS },
    async handle(ctx) {
      await heal(ctx.db, new Date(deps.now()));
    },
  };
}
