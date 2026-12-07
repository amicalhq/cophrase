// SPDX-License-Identifier: AGPL-3.0-only

// Job queue primitives on the `jobs` table. A claim is one short statement (select a due job
// with FOR UPDATE SKIP LOCKED, set its lease, commit). Handlers run outside any transaction,
// renew their lease while running and finish with `completeJob` or `failJob`. Every claim gets
// a random `lease_token` and every later update checks it, so a handler whose lease expired
// cannot touch a newer attempt, even one claimed again by the same worker.
import type { Id } from '@cophrase/ids';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Database, Executor } from './database.ts';
import { jobs } from './schema/platform.ts';

export type Job = typeof jobs.$inferSelect;

/** What a handler needs to act on its claim: pass the `Job` returned by `claimJob`. */
export type JobLease = Pick<Job, 'id' | 'leaseToken' | 'attempts'>;

export interface EnqueueJob {
  kind: string;
  payload?: unknown;
  organizationId?: Id<'org'> | null;
  /** Earliest run time; defaults to now. */
  runAt?: Date;
  maxAttempts?: number;
  /**
   * Deduplicates pending work: while a job of this `kind` with this `key` is queued (not yet
   * claimed), enqueueing another returns the queued job's id and changes nothing, so repeated
   * triggers run the work once. A running job doesn't count: work enqueued while it runs queues
   * again, so changes it may have missed are still seen. Unkeyed jobs are never deduplicated.
   */
  key?: string;
}

/** Matches the partial unique index `jobs_queued_key_idx`. */
const queuedWithKey = sql`${jobs.status} = 'queued' and ${jobs.key} is not null`;

/** Queues a job and returns its id (with `key`, the already queued job's id when there is one). */
export async function enqueueJob(db: Executor, job: EnqueueJob): Promise<Id<'job'>> {
  const values = {
    kind: job.kind,
    payload: job.payload ?? {},
    organizationId: job.organizationId ?? null,
    ...(job.runAt ? { runAt: job.runAt } : {}),
    ...(job.maxAttempts ? { maxAttempts: job.maxAttempts } : {}),
  };
  if (job.key === undefined) {
    const [row] = await db.insert(jobs).values(values).returning({ id: jobs.id });
    return row!.id;
  }
  // The queued job may be claimed between the insert and the read; a few tries settle it.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [inserted] = await db
      .insert(jobs)
      .values({ ...values, key: job.key })
      .onConflictDoNothing({ target: [jobs.kind, jobs.key], where: queuedWithKey })
      .returning({ id: jobs.id });
    if (inserted) return inserted.id;
    const [queued] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.kind, job.kind), eq(jobs.key, job.key), eq(jobs.status, 'queued')));
    if (queued) return queued.id;
  }
  throw new Error(`Could not enqueue keyed job ${job.kind}`);
}

const leaseExpiry = (leaseMs: number) =>
  sql`now() + ${Math.max(1, Math.trunc(leaseMs))} * interval '1 millisecond'`;

export interface ClaimOptions {
  /**
   * Organizations whose jobs are held: a query selecting one column of organization ids (for
   * example organizations being exported or deleted). A held organization's jobs are not claimed, except
   * kinds in `kindsRunWhileHeld`. Default none.
   */
  heldOrganizations?: SQL;
  /** Kinds still claimed in a held organization (the work that holds it, for example). */
  kindsRunWhileHeld?: readonly string[];
}

/**
 * Claims one due job of `kinds` for `workerId`: a queued job whose `run_at` has passed, or a
 * running job whose lease expired (its worker died). Returns undefined when none is due.
 * Increments `attempts`. Expired jobs that already used all attempts are marked failed. Jobs of
 * a held organization are skipped (see `ClaimOptions`).
 */
export async function claimJob(
  db: Database,
  workerId: string,
  kinds: readonly string[],
  leaseMs: number,
  options: ClaimOptions = {},
): Promise<Job | undefined> {
  if (kinds.length === 0) return undefined;
  const allowed = options.kindsRunWhileHeld ?? [];
  const notHeld = options.heldOrganizations
    ? or(
        isNull(jobs.organizationId),
        allowed.length > 0 ? inArray(jobs.kind, [...allowed]) : undefined,
        sql`not exists (select 1 from (${options.heldOrganizations}) as held (organization_id)
          where held.organization_id = ${jobs.organizationId})`,
      )
    : undefined;
  return db.transaction(async (tx) => {
    await tx
      .update(jobs)
      .set({
        status: 'failed',
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: sql`coalesce(${jobs.lastError}, 'lease expired')`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          inArray(jobs.kind, [...kinds]),
          eq(jobs.status, 'running'),
          lt(jobs.leaseExpiresAt, sql`now()`),
          sql`${jobs.attempts} >= ${jobs.maxAttempts}`,
        ),
      );
    const due = tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          inArray(jobs.kind, [...kinds]),
          or(
            and(eq(jobs.status, 'queued'), sql`${jobs.runAt} <= now()`),
            and(eq(jobs.status, 'running'), lt(jobs.leaseExpiresAt, sql`now()`)),
          ),
          notHeld,
        ),
      )
      .orderBy(asc(jobs.runAt), asc(jobs.id))
      .limit(1)
      .for('update', { skipLocked: true });
    const [claimed] = await tx
      .update(jobs)
      .set({
        status: 'running',
        leaseOwner: workerId,
        leaseToken: randomUUID(),
        leaseExpiresAt: leaseExpiry(leaseMs),
        attempts: sql`${jobs.attempts} + 1`,
        updatedAt: sql`now()`,
      })
      .where(inArray(jobs.id, due))
      .returning();
    return claimed;
  });
}

const ownedBy = (lease: JobLease) =>
  and(
    eq(jobs.id, lease.id),
    eq(jobs.status, 'running'),
    eq(jobs.leaseToken, lease.leaseToken ?? ''),
  );

/** Extends the lease. Returns false when this claim no longer owns the job; stop working then. */
export async function renewLease(db: Executor, lease: JobLease, leaseMs: number): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ leaseExpiresAt: leaseExpiry(leaseMs), updatedAt: sql`now()` })
    .where(ownedBy(lease))
    .returning({ id: jobs.id });
  return rows.length === 1;
}

/** Marks the job succeeded. Returns false when this claim no longer owns it. */
export async function completeJob(db: Executor, lease: JobLease): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({
      status: 'succeeded',
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: sql`now()`,
    })
    .where(ownedBy(lease))
    .returning({ id: jobs.id });
  return rows.length === 1;
}

/**
 * Gives a claimed job back without consuming an attempt (the worker is shutting down, not
 * failing): queued again, due now, with the claim's attempt undone. Returns false when this
 * claim no longer owns the job.
 */
export async function releaseJob(db: Executor, lease: JobLease): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({
      status: 'queued',
      attempts: sql`greatest(${jobs.attempts} - 1, 0)`,
      runAt: sql`now()`,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: sql`now()`,
    })
    .where(ownedBy(lease))
    .returning({ id: jobs.id });
  return rows.length === 1;
}

/** Exponential backoff: 1 s, 2 s, 4 s, ... capped at one hour. */
export function defaultBackoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
}

export interface FailJobOptions {
  /** Delay before the next attempt, from the attempt number just failed. */
  backoffMs?: (attempt: number) => number;
  /** Fail permanently even if attempts remain. */
  permanent?: boolean;
}

export type FailJobResult = 'retrying' | 'failed' | 'lost';

/**
 * Records a failed attempt in one statement. Requeues with backoff while attempts remain,
 * otherwise marks the job failed. Returns `lost` when this claim no longer owns it.
 */
export async function failJob(
  db: Executor,
  lease: JobLease,
  error: unknown,
  options: FailJobOptions = {},
): Promise<FailJobResult> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 4000);
  const delay = Math.max(0, Math.trunc((options.backoffMs ?? defaultBackoffMs)(lease.attempts)));
  const retry = options.permanent ? sql`false` : sql`${jobs.attempts} < ${jobs.maxAttempts}`;
  const [row] = await db
    .update(jobs)
    .set({
      status: sql`case when ${retry} then 'queued' else 'failed' end`,
      runAt: sql`case when ${retry} then now() + ${delay} * interval '1 millisecond' else ${jobs.runAt} end`,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: message,
      updatedAt: sql`now()`,
    })
    .where(ownedBy(lease))
    .returning({ status: jobs.status });
  if (!row) return 'lost';
  return row.status === 'queued' ? 'retrying' : 'failed';
}
