// SPDX-License-Identifier: AGPL-3.0-only

// Snooze wakes. Providers have no snooze, so a snooze is local state (`thread_states`) plus an
// archive. One `mail.snooze_wake` job per organization runs at the earliest `snoozed_until`; it
// wakes due threads in small batches: clears the snooze, stamps `woke_at` (the thread's sort key
// jumps to the top), unarchives through write-back, notifies, and schedules itself for the next
// due snooze. A job left queued in the past while the app was closed runs at startup, so overdue
// wakes happen then; the scheduler re-creates the job if it went missing.
import type { Database, ScopeOrganizationId, Transaction } from '@cophrase/db';
import { writeBatch, latestSeq, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { asc, eq, isNotNull, lte, min, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import { threadStates, threads } from '../schema.ts';
import { ensureKeyedJobTx, SNOOZE_WAKE_JOB } from '../sync/schedule.ts';
import type { WritebackNotifier } from '../writeback/notify.ts';
import { planArchive } from './plan.ts';
import { mailboxGate, TriageRun } from './run.ts';
import { delegatedMailboxIds } from '../access-hooks.ts';

/** Change-log actor for snooze wakes. */
export const WAKE_ACTOR = 'system:mail-snooze';

/** Threads woken per transaction. */
const WAKE_BATCH = 50;

/** Makes sure the organization's wake job runs no later than `runAt`. */
export function ensureSnoozeWakeTx(
  tx: Transaction,
  organizationId: Id<'org'>,
  runAt: Date,
  options: { exceptJobId?: Id<'job'> } = {},
): Promise<void> {
  return ensureKeyedJobTx(
    tx,
    SNOOZE_WAKE_JOB,
    { field: 'organizationId', value: organizationId },
    organizationId,
    { runAt, ...options },
  );
}

export interface WakeOptions {
  now: () => number;
  notifier: WritebackNotifier;
  signal?: AbortSignal;
  notify?: (organizationId: Id<'org'>, seq: string) => void;
}

/**
 * Wakes the organization's due snoozes. Returns the next `snoozed_until` still in the future
 * (when the job should run again), or null when nothing is snoozed.
 */
export async function wakeSnoozes(
  db: Database,
  /** The wake job's own workspace (its job row's). */
  organizationId: ScopeOrganizationId,
  options: WakeOptions,
): Promise<Date | null> {
  for (;;) {
    options.signal?.throwIfAborted();
    const now = new Date(options.now());
    const woke = await writeBatch(
      db,
      async (tx) => {
        const due = await tx
          .select({
            userId: threadStates.userId,
            threadId: threadStates.threadId,
            mailboxId: threadStates.mailboxId,
          })
          .from(threadStates)
          .where(
            organizationScope(organizationId).where(
              threadStates,
              isNotNull(threadStates.snoozedUntil),
              lte(threadStates.snoozedUntil, now),
            ),
          )
          .orderBy(asc(threadStates.snoozedUntil), asc(threadStates.threadId))
          .limit(WAKE_BATCH);
        if (due.length === 0) return 0;
        const byUser = new Map<Id<'usr'>, typeof due>();
        for (const row of due) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
        let count = 0;
        for (const [userId, rows] of byUser) {
          count += await wakeBatch(tx, organizationId, userId, rows, now, options.notifier);
        }
        return Math.max(count, 1);
      },
      { label: 'mail.snooze_wake' },
    );
    if (woke === 0) break;
    if (options.notify) options.notify(organizationId, await latestSeq(db, organizationId));
  }
  const [next] = await db
    .select({ at: min(threadStates.snoozedUntil) })
    .from(threadStates)
    .where(
      organizationScope(organizationId).where(threadStates, isNotNull(threadStates.snoozedUntil)),
    );
  return next?.at ? new Date(next.at) : null;
}

async function wakeBatch(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  userId: Id<'usr'>,
  due: { threadId: Id<'thr'>; mailboxId: Id<'mbx'> }[],
  now: Date,
  notifier: WritebackNotifier,
): Promise<number> {
  const changes = new ChangeBuffer(organizationId, WAKE_ACTOR);
  const run = new TriageRun(tx, {
    organizationId,
    userId,
    commandId: null,
    commandAt: now,
    // Woken mail should be back at the provider promptly; nothing will cancel it.
    dueAt: now,
    changes,
  });
  const threadIds = due.map((row) => row.threadId);
  await run.lock({ threadIds });
  // A snooze on a delegated mailbox was the caller's own (it archived nothing): waking it
  // touches neither the provider nor the thread's sort order the other members see.
  const delegated = await delegatedMailboxIds(tx, organizationId, [
    ...new Set(due.map((row) => row.mailboxId)),
  ]);
  let woken = 0;
  for (const row of due) {
    const state = run.threadStates.get(row.threadId);
    // Re-checked under the lock: a command or the reconciler may have cleared it meanwhile.
    if (!state?.snoozedUntil || state.snoozedUntil > now) continue;
    const mailbox = run.mailboxes.get(row.mailboxId);
    await run.setThreadState(
      { id: row.threadId, mailboxId: row.mailboxId },
      { snoozedUntil: null, wokeAt: now },
    );
    const personal = delegated.has(row.mailboxId);
    // The sort key: `sort_at = greatest(last_message_at, woke_at)` on the thread and its labels.
    if (!personal) {
      await tx
        .update(threads)
        .set({ wokeAt: now })
        .where(organizationScope(organizationId).where(threads, eq(threads.id, row.threadId)));
    }
    // Without write access (lost since) the thread still wakes locally; it stays archived.
    if (!personal && mailbox && !mailboxGate(mailbox, { move: true })) {
      for (const intent of planArchive(run, row.threadId, mailbox, false).intents) {
        await run.stage(intent);
      }
    }
    run.outbox.threads.add(row.threadId);
    woken += 1;
    const [thread] = await tx
      .select({ subject: threads.subject })
      .from(threads)
      .where(organizationScope(organizationId).where(threads, eq(threads.id, row.threadId)));
    await notifier(tx, {
      organizationId,
      userId,
      data: { kind: 'snooze_wake', threadId: row.threadId, subject: thread?.subject ?? '' },
    });
  }
  await run.finish();
  await changes.flush(tx);
  return woken;
}

/** Organizations with snoozes but no wake job (scheduler self-heal), with their next wake. */
export async function orphanedSnoozes(
  db: Database,
): Promise<{ organizationId: Id<'org'>; at: Date }[]> {
  const result: unknown = await db.execute(sql`
    select s.organization_id as "organizationId", min(s.snoozed_until) as at
    from mail.thread_states s
    where s.snoozed_until is not null
      and not exists (select 1 from public.jobs j where j.kind = ${SNOOZE_WAKE_JOB}
        and j.payload->>'organizationId' = s.organization_id and j.status in ('queued', 'running'))
    group by s.organization_id`);
  const rows = (result as { rows: { organizationId: Id<'org'>; at: string | Date }[] }).rows;
  return rows.map((row) => ({ organizationId: row.organizationId, at: new Date(row.at) }));
}
