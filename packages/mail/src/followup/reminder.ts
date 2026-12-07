// SPDX-License-Identifier: AGPL-3.0-only

// Follow-up reminders on `thread_states`: set when a draft with `remind` is sent or by
// `mail.thread.set_reminder`, cleared by an answer (src/followup/reply.ts) or when the
// follow-up job returns the thread to the Inbox (src/followup/job.ts). Who set it: `user`, or
// `ai` when an AI run or automation set it (`mail.thread.set_reminder` issued in process).
import { organizationScope } from '@cophrase/db';
import type { Executor, Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { desc, eq, isNull, min, sql } from 'drizzle-orm';
import type { ChangeBuffer } from '../change-buffer.ts';
import type { ThreadStateRow } from '../mappers.ts';
import { messages, threadStates } from '../schema.ts';
import { ensureKeyedJobTx, FOLLOW_UP_JOB } from '../sync/schedule.ts';
import { pushThreadState } from '../triage/thread-state.ts';

export interface ReminderPatch {
  remindAt: Date | null;
  remindIfNoReply?: boolean;
  remindAfterMessageId?: Id<'msg'> | null;
  /** Who sets it (default `user`). */
  remindSetBy?: 'user' | 'ai';
}

/**
 * Sets or clears the reminder on one thread state, bumping its revision and recording the
 * change. A patch that changes nothing writes nothing. Returns the row as stored.
 */
export async function writeReminder(
  tx: Transaction,
  changes: ChangeBuffer,
  key: {
    userId: Id<'usr'>;
    threadId: Id<'thr'>;
    mailboxId: Id<'mbx'>;
    organizationId: ScopeOrganizationId;
  },
  current: ThreadStateRow | undefined,
  patch: ReminderPatch,
): Promise<ThreadStateRow | undefined> {
  const next = {
    remindAt: patch.remindAt,
    remindIfNoReply: patch.remindIfNoReply ?? current?.remindIfNoReply ?? true,
    remindAfterMessageId:
      patch.remindAfterMessageId !== undefined
        ? patch.remindAfterMessageId
        : (current?.remindAfterMessageId ?? null),
    remindSetBy: patch.remindSetBy ?? ('user' as const),
  };
  if (patch.remindAt === null) next.remindAfterMessageId = null;
  if (
    current &&
    (current.remindAt?.getTime() ?? null) === (next.remindAt?.getTime() ?? null) &&
    current.remindIfNoReply === next.remindIfNoReply &&
    current.remindAfterMessageId === next.remindAfterMessageId
  ) {
    return current;
  }
  if (!current && next.remindAt === null) return undefined;
  const revision = (current?.revision ?? 0) + 1;
  const [row] = await tx
    .insert(threadStates)
    .values({ ...key, ...next, revision })
    .onConflictDoUpdate({
      target: [threadStates.userId, threadStates.threadId],
      set: { ...next, revision, updatedAt: sql`now()` },
    })
    .returning();
  pushThreadState(changes, row!);
  if (next.remindAt) await ensureFollowUpTx(tx, key.organizationId, next.remindAt);
  return row;
}

/** Makes sure the organization's follow-up job runs no later than `runAt`. */
export function ensureFollowUpTx(
  tx: Transaction,
  organizationId: Id<'org'>,
  runAt: Date,
  options: { exceptJobId?: Id<'job'> } = {},
): Promise<void> {
  return ensureKeyedJobTx(
    tx,
    FOLLOW_UP_JOB,
    { field: 'organizationId', value: organizationId },
    organizationId,
    { runAt, ...options },
  );
}

/** The thread's newest live message (what a reminder set now waits on a reply to), or null. */
export async function latestMessageOf(
  db: Executor,
  organizationId: Id<'org'>,
  threadId: Id<'thr'>,
): Promise<Id<'msg'> | null> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      organizationScope(organizationId).where(
        messages,
        eq(messages.threadId, threadId),
        isNull(messages.deletedAt),
        eq(messages.draft, false),
      ),
    )
    .orderBy(desc(messages.internalDate), desc(messages.id))
    .limit(1);
  return row?.id ?? null;
}

/** The organization's earliest reminder, or null. */
export async function nextReminder(db: Executor, organizationId: Id<'org'>): Promise<Date | null> {
  const [row] = await db
    .select({ at: min(threadStates.remindAt) })
    .from(threadStates)
    .where(organizationScope(organizationId).where(threadStates));
  return row?.at ? new Date(row.at) : null;
}
