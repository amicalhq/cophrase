// SPDX-License-Identifier: AGPL-3.0-only

// Returns an organization's threads with a due follow-up reminder to the Inbox
// (`mail.follow_up:<organizationId>`, like snooze wakes): clears the reminder, ends a snooze or
// done mark, stamps `woke_at` (the thread's sort key jumps to the top), unarchives through
// write-back, writes a `follow_up` notification, and schedules itself at the next reminder. A
// job left queued in the past while the app was closed runs at startup, so overdue reminders fire
// then; the scheduler recreates the job if it went missing.
import type { Database, Transaction } from '@cophrase/db';
import { latestSeq, writeBatch, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { asc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { ComposeJobDeps } from '../compose.ts';
import { threadStates, threads } from '../schema.ts';
import {
  FOLLOW_UP_JOB,
  noLiveJob,
  type OrphanedJob,
  type SelfHealingJob,
} from '../sync/schedule.ts';
import { planArchive } from '../triage/plan.ts';
import { mailboxGate, TriageRun } from '../triage/run.ts';
import type { WritebackNotifier } from '../writeback/notify.ts';
import { ensureFollowUpTx, nextReminder, writeReminder } from './reminder.ts';

/** Change-log actor for follow-ups. */
export const FOLLOW_UP_ACTOR = 'system:mail-follow-up';

/** Threads returned per transaction. */
const BATCH = 50;

export interface FollowUpOptions {
  now: () => number;
  notifier: WritebackNotifier;
  signal?: AbortSignal;
  notify?: (organizationId: Id<'org'>, seq: string) => void;
}

/**
 * Returns the organization's due reminders to the Inbox. Returns the next reminder still in the
 * future (when the job should run again), or null when none is set.
 */
export async function runFollowUps(
  db: Database,
  organizationId: Id<'org'>,
  options: FollowUpOptions,
): Promise<Date | null> {
  for (;;) {
    options.signal?.throwIfAborted();
    const now = new Date(options.now());
    const done = await writeBatch(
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
              isNotNull(threadStates.remindAt),
              lte(threadStates.remindAt, now),
            ),
          )
          .orderBy(asc(threadStates.remindAt), asc(threadStates.threadId))
          .limit(BATCH);
        if (due.length === 0) return 0;
        const byUser = new Map<Id<'usr'>, typeof due>();
        for (const row of due) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
        for (const [userId, rows] of byUser) {
          await returnBatch(tx, organizationId, userId, rows, now, options.notifier);
        }
        return due.length;
      },
      { label: 'mail.follow_up' },
    );
    if (done === 0) break;
    if (options.notify) options.notify(organizationId, await latestSeq(db, organizationId));
  }
  return nextReminder(db, organizationId);
}

async function returnBatch(
  tx: Transaction,
  organizationId: Id<'org'>,
  userId: Id<'usr'>,
  due: { threadId: Id<'thr'>; mailboxId: Id<'mbx'> }[],
  now: Date,
  notifier: WritebackNotifier,
): Promise<void> {
  const changes = new ChangeBuffer(organizationId, FOLLOW_UP_ACTOR);
  const run = new TriageRun(tx, {
    organizationId,
    userId,
    commandId: null,
    commandAt: now,
    dueAt: now,
    changes,
  });
  await run.lock({ threadIds: due.map((row) => row.threadId) });
  for (const row of due) {
    const state = run.threadStates.get(row.threadId);
    // Re-checked under the lock: a reply or the user may have cleared it meanwhile.
    if (!state?.remindAt || state.remindAt > now) continue;
    const thread = { id: row.threadId, mailboxId: row.mailboxId };
    // Back in the Inbox: a snooze or done mark would keep it out.
    await run.setThreadState(thread, { snoozedUntil: null, doneAt: null, wokeAt: now });
    const after = await writeReminder(
      tx,
      changes,
      { userId, threadId: row.threadId, mailboxId: row.mailboxId, organizationId },
      run.threadStates.get(row.threadId),
      { remindAt: null },
    );
    if (after) run.threadStates.set(row.threadId, after);
    // The sort key: `sort_at = greatest(last_message_at, woke_at)` on the thread and its labels.
    await tx.update(threads).set({ wokeAt: now }).where(eq(threads.id, row.threadId));
    const mailbox = run.mailboxes.get(row.mailboxId);
    // Without write access (lost since) the thread still comes back locally; it stays archived.
    if (mailbox && !mailboxGate(mailbox, { move: true })) {
      for (const intent of planArchive(run, row.threadId, mailbox, false).intents) {
        await run.stage(intent);
      }
    }
    run.outbox.threads.add(row.threadId);
    const [subject] = await tx
      .select({ subject: threads.subject })
      .from(threads)
      .where(eq(threads.id, row.threadId));
    await notifier(tx, {
      organizationId,
      userId,
      data: { kind: 'follow_up', threadId: row.threadId, subject: subject?.subject ?? '' },
    });
  }
  await run.finish();
  await changes.flush(tx);
}

/** Organizations with reminders but no follow-up job (scheduler self-heal), at their next one. */
async function orphanedFollowUps(db: Database): Promise<OrphanedJob[]> {
  const result: unknown = await db.execute(sql`
    select s.organization_id as "organizationId", min(s.remind_at) as at
    from mail.thread_states s
    where s.remind_at is not null
      and ${noLiveJob(FOLLOW_UP_JOB, 'organizationId', sql`s.organization_id`)}
    group by s.organization_id`);
  const rows = (result as { rows: { organizationId: Id<'org'>; at: string | Date }[] }).rows;
  return rows.map((row) => ({
    key: { field: 'organizationId', value: row.organizationId },
    organizationId: row.organizationId,
    runAt: new Date(row.at),
  }));
}

function organizationOf(value: unknown): Id<'org'> {
  const organizationId = (value as { organizationId?: unknown } | null)?.organizationId;
  if (typeof organizationId !== 'string' || !organizationId.startsWith('org_')) {
    throw new Error('follow-up job without an organization id');
  }
  return organizationId as Id<'org'>;
}

export function createFollowUpJob(deps: ComposeJobDeps): SelfHealingJob {
  return {
    kind: FOLLOW_UP_JOB,
    definition: {
      maxAttempts: 20,
      async handle({ db, job, signal, notifyChanges }) {
        const organizationId = organizationOf(job.payload);
        const next = await runFollowUps(db, organizationId, {
          now: deps.now,
          notifier: deps.notifier,
          signal,
          notify: notifyChanges,
        });
        if (next) {
          await db.transaction((tx) =>
            ensureFollowUpTx(tx, organizationId, next, { exceptJobId: job.id }),
          );
        }
      },
    },
    orphaned: (db) => orphanedFollowUps(db),
  };
}
