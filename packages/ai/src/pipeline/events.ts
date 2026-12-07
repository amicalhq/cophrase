// SPDX-License-Identifier: AGPL-3.0-only

// The drain's reads and writes on `public.domain_events`, each its own short transaction (never
// held across a model call). Events of a mailbox share the key `mailbox:<id>` and are taken in id
// order (ids are time-ordered, so id order is write order). `occurred_at` is the message's date,
// not when the event was written, so it is never used for ordering or windows; age is
// `created_at`.
//
// An event whose message waits for its body stays `pending` under its own retry time
// (`subject.bodyWait`), which every claim honours: it holds up neither the mailbox nor later mail,
// and it needs no drain until then. `attempts` stays out of it: that counts failures of the event
// itself. The wait survives a restart with the event, and the drain job queued for the retry time
// (or the heal job) picks it up. Once a body is stored, the heal job makes the event due at once.
import { domainEvents, jobs, type Database, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { messageBodies } from '@cophrase/mail/schema';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { AI_PIPELINE_JOB } from '../ids.ts';

export type EventRow = typeof domainEvents.$inferSelect;

/** Events older than this are not processed (the same rule as after a pause). */
export const EVENT_MAX_AGE_MS = 3 * 86_400_000;
/** A mailbox keeps at most this many pending events; older ones are skipped as backlog. */
export const BACKLOG_MAX_PENDING = 500;
/** An event whose processing failed this many times is skipped (a poison event). */
export const EVENT_MAX_ATTEMPTS = 5;
/** Settled events are deleted after this. */
export const SETTLED_RETENTION_MS = 7 * 86_400_000;

/**
 * Delays between tries to read a message's body: about 17 hours in all, well inside
 * `EVENT_MAX_AGE_MS`. The try after the last delay is the last attempt; a body still missing
 * then is given up on.
 */
export const BODY_RETRY_DELAYS_MS = [
  60_000, 300_000, 900_000, 3_600_000, 14_400_000, 43_200_000,
] as const;

interface BodyWait {
  /** Tries so far. */
  attempts: number;
  retryAt: string;
}

export const bodyWaitOf = (event: Pick<EventRow, 'subject'>): BodyWait | undefined =>
  (event.subject as { bodyWait?: BodyWait }).bodyWait;

const RETRY_AT = sql`(${domainEvents.subject} #>> '{bodyWait,retryAt}')::timestamptz`;

export const mailboxKey = (mailboxId: Id<'mbx'>) => `mailbox:${mailboxId}`;

export interface ClaimResult {
  events: EventRow[];
  /** Events skipped by this claim (too old, beyond the backlog cap, failed too often). */
  skipped: number;
}

/**
 * Takes the next `limit` pending events of `key` in id order, row-locked only for this short
 * transaction (`for update skip locked`, served by the `(key, state, id)` index) so a concurrent
 * claimer skips them instead of waiting. Backlog is settled here: events written more than
 * `EVENT_MAX_AGE_MS` ago, pending events beyond the newest `BACKLOG_MAX_PENDING`, and events that
 * failed `EVENT_MAX_ATTEMPTS` times are marked `skipped` instead of returned. Events waiting for
 * a body are left out until their retry time.
 */
export async function claimEvents(
  db: Database,
  key: string,
  limit: number,
  now: Date,
): Promise<ClaimResult> {
  return db.transaction(async (tx) => {
    let skipped = 0;
    // Backlog beyond the cap: everything older than the newest BACKLOG_MAX_PENDING pending.
    const [cutoff] = await tx
      .select({ id: domainEvents.id })
      .from(domainEvents)
      .where(and(eq(domainEvents.key, key), eq(domainEvents.state, 'pending')))
      .orderBy(sql`${domainEvents.id} desc`)
      .offset(BACKLOG_MAX_PENDING)
      .limit(1);
    if (cutoff) {
      const capped = await tx
        .update(domainEvents)
        .set({ state: 'skipped', updatedAt: now })
        .where(
          and(
            eq(domainEvents.key, key),
            eq(domainEvents.state, 'pending'),
            sql`${domainEvents.id} <= ${cutoff.id}`,
          ),
        )
        .returning({ id: domainEvents.id });
      skipped += capped.length;
    }
    const rows = await tx
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.key, key),
          eq(domainEvents.state, 'pending'),
          sql`(${RETRY_AT} is null or ${RETRY_AT} <= ${now.toISOString()}::timestamptz)`,
        ),
      )
      .orderBy(asc(domainEvents.id))
      .limit(limit)
      .for('update', { skipLocked: true });
    const tooOld = (row: EventRow) => row.createdAt.getTime() < now.getTime() - EVENT_MAX_AGE_MS;
    const dead = rows.filter((row) => tooOld(row) || row.attempts >= EVENT_MAX_ATTEMPTS);
    if (dead.length > 0) {
      await tx
        .update(domainEvents)
        .set({ state: 'skipped', updatedAt: now })
        .where(
          inArray(
            domainEvents.id,
            dead.map((row) => row.id),
          ),
        );
      skipped += dead.length;
    }
    return { events: rows.filter((row) => !dead.includes(row)), skipped };
  });
}

type Lease = { jobId: Id<'job'>; leaseToken: string | null } | null;

async function holdsLease(tx: Transaction, lease: Lease): Promise<boolean> {
  if (!lease) return true;
  const [owned] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, lease.jobId),
        eq(jobs.status, 'running'),
        eq(jobs.leaseToken, lease.leaseToken ?? ''),
      ),
    )
    .for('share');
  return owned !== undefined;
}

/**
 * Settles events (`done` or `skipped`) that are still pending, but only while this job still
 * holds its lease (`leaseToken`): a drain whose lease was lost settles nothing (another claim
 * owns the mailbox now). Returns how many were still pending (an overlapping drain may have
 * settled them first), or false when the lease was lost. `onSettled` runs in the same
 * transaction with the ids this call moved from `pending` (the webhook subscriptions' deliveries
 * of a `done` event are queued there, so they commit with the settle, once).
 */
export async function settleEvents(
  db: Database,
  ids: readonly Id<'evt'>[],
  state: 'done' | 'skipped',
  now: Date,
  lease: Lease,
  onSettled?: (tx: Transaction, settled: readonly Id<'evt'>[]) => Promise<void>,
): Promise<number | false> {
  if (ids.length === 0) return 0;
  return db.transaction(async (tx) => {
    if (!(await holdsLease(tx, lease))) return false;
    const settled = await tx
      .update(domainEvents)
      .set({ state, updatedAt: now })
      .where(and(inArray(domainEvents.id, [...ids]), eq(domainEvents.state, 'pending')))
      .returning({ id: domainEvents.id });
    if (settled.length > 0 && onSettled) {
      await onSettled(
        tx,
        settled.map((row) => row.id),
      );
    }
    return settled.length;
  });
}

/** Leaves an event pending until its next try at the body (false when the lease was lost). */
export async function waitForBody(
  db: Database,
  event: EventRow,
  now: Date,
  lease: Lease,
): Promise<boolean> {
  const attempts = (bodyWaitOf(event)?.attempts ?? 0) + 1;
  const delay = BODY_RETRY_DELAYS_MS[attempts - 1] ?? BODY_RETRY_DELAYS_MS.at(-1)!;
  const bodyWait: BodyWait = { attempts, retryAt: new Date(now.getTime() + delay).toISOString() };
  return db.transaction(async (tx) => {
    if (!(await holdsLease(tx, lease))) return false;
    await tx
      .update(domainEvents)
      .set({ subject: { ...(event.subject as object), bodyWait }, updatedAt: now })
      .where(and(eq(domainEvents.id, event.id), eq(domainEvents.state, 'pending')));
    return true;
  });
}

/** Counts a failed attempt at an event (a poison event is skipped after `EVENT_MAX_ATTEMPTS`). */
export async function recordEventFailure(db: Database, id: Id<'evt'>, now: Date): Promise<void> {
  await db
    .update(domainEvents)
    .set({ attempts: sql`${domainEvents.attempts} + 1`, updatedAt: now })
    .where(and(eq(domainEvents.id, id), eq(domainEvents.state, 'pending')));
}

/** Whether the event is still pending (an overlapping drain may have settled it). */
export async function isPending(db: Database, id: Id<'evt'>): Promise<boolean> {
  const [row] = await db
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(and(eq(domainEvents.id, id), eq(domainEvents.state, 'pending')));
  return row !== undefined;
}

export interface PendingEvents {
  /** Some can be taken now. */
  due: boolean;
  /** The soonest retry among events waiting for a body. */
  nextRetryAt: Date | null;
}

export async function pendingEvents(db: Database, key: string, now: Date): Promise<PendingEvents> {
  const at = now.toISOString();
  const [row] = await db
    .select({
      due: sql<boolean>`coalesce(bool_or(${RETRY_AT} is null or ${RETRY_AT} <= ${at}::timestamptz), false)`,
      nextRetryAt: sql<string | null>`min(${RETRY_AT})`,
    })
    .from(domainEvents)
    .where(and(eq(domainEvents.key, key), eq(domainEvents.state, 'pending')));
  return {
    due: row?.due ?? false,
    nextRetryAt: row?.nextRetryAt ? new Date(row.nextRetryAt) : null,
  };
}

/**
 * Makes events waiting for a body due now if the body has since been stored (by prefetch, or the
 * user opening the message); returns their mailboxes, which need a drain.
 */
export async function wakeBodyWaits(
  db: Database,
  now: Date,
): Promise<{ mailboxId: Id<'mbx'>; organizationId: Id<'org'> }[]> {
  const at = now.toISOString();
  const woken = await db
    .update(domainEvents)
    .set({
      subject: sql`jsonb_set(${domainEvents.subject}, '{bodyWait,retryAt}', to_jsonb(${at}::text))`,
      updatedAt: now,
    })
    .where(
      and(
        eq(domainEvents.state, 'pending'),
        sql`${RETRY_AT} > ${at}::timestamptz`,
        sql`exists (select 1 from ${messageBodies} b
          where b.message_id = ${domainEvents.subject} ->> 'messageId')`,
      ),
    )
    .returning({ key: domainEvents.key, organizationId: domainEvents.organizationId });
  const byKey = new Map(woken.map((row) => [row.key, row.organizationId]));
  return [...byKey].map(([key, organizationId]) => ({
    mailboxId: key.slice('mailbox:'.length) as Id<'mbx'>,
    organizationId,
  }));
}

/** Deletes settled events older than the retention (the `domain_events_settled_idx`). */
export async function pruneSettledEvents(db: Database, now: Date): Promise<number> {
  const before = new Date(now.getTime() - SETTLED_RETENTION_MS);
  const removed = await db
    .delete(domainEvents)
    .where(and(sql`${domainEvents.state} <> 'pending'`, lt(domainEvents.updatedAt, before)))
    .returning({ id: domainEvents.id });
  return removed.length;
}

/** Mailbox keys with pending events and no queued or running drain. */
export async function orphanedDrains(
  db: Database,
): Promise<{ mailboxId: Id<'mbx'>; organizationId: Id<'org'> }[]> {
  const result = await db.execute(sql`
    select distinct e.key, e.organization_id
    from ${domainEvents} e
    where e.state = 'pending' and e.key like 'mailbox:%'
      and not exists (
        select 1 from ${jobs} j
        where j.kind = ${AI_PIPELINE_JOB}
          and j.payload ->> 'mailboxId' = substr(e.key, 9)
          and j.status in ('queued', 'running')
      )`);
  const rows = Array.isArray(result)
    ? (result as { key: string; organization_id: Id<'org'> }[])
    : ((result as { rows: { key: string; organization_id: Id<'org'> }[] }).rows ?? []);
  return rows.map((row) => ({
    mailboxId: row.key.slice('mailbox:'.length) as Id<'mbx'>,
    organizationId: row.organization_id,
  }));
}
