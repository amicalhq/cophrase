// SPDX-License-Identifier: AGPL-3.0-only

// Follow-up reminders end when someone answers (src/hooks.ts `onInbound`): newly synced mail on
// the thread, from anyone but one of the user's own addresses (the mailbox's and its send-as
// aliases), dated after the message the reminder waits on (`remind_after_message_id`) clears the
// thread's `remind_at`. Reminders set with `remind_if_no_reply = false` fire regardless.
import { organizationScope } from '@cophrase/db';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { IngestEvent } from '../hooks.ts';
import { messages, sendAsAliases, threadStates } from '../schema.ts';
import { writeReminder } from './reminder.ts';

/** Change-log actor for reminders cleared by a reply. */
const REPLY_ACTOR = 'system:mail-follow-up';

export async function clearAnsweredReminders(tx: Transaction, event: IngestEvent): Promise<void> {
  const threadIds = [
    ...new Set(event.messages.map((m) => m.threadId).filter((id): id is Id<'thr'> => id !== null)),
  ];
  if (threadIds.length === 0) return;
  const { organizationId } = event.mailbox;
  // Cheap first: most threads carry no reminder.
  const states = await tx
    .select()
    .from(threadStates)
    .where(
      organizationScope(organizationId).where(
        threadStates,
        eq(threadStates.userId, event.userId),
        inArray(threadStates.threadId, threadIds),
        isNotNull(threadStates.remindAt),
        eq(threadStates.remindIfNoReply, true),
      ),
    );
  if (states.length === 0) return;
  const aliases = await tx
    .select({ address: sendAsAliases.address })
    .from(sendAsAliases)
    .where(
      organizationScope(organizationId).where(
        sendAsAliases,
        eq(sendAsAliases.mailboxId, event.mailbox.id),
      ),
    );
  const own = new Set([event.self, ...aliases.map((a) => a.address.toLowerCase())]);
  const afterIds = states
    .map((state) => state.remindAfterMessageId)
    .filter((id): id is Id<'msg'> => id !== null);
  const afterDates = new Map<Id<'msg'>, Date>();
  if (afterIds.length > 0) {
    const rows = await tx
      .select({ id: messages.id, internalDate: messages.internalDate })
      .from(messages)
      .where(organizationScope(organizationId).where(messages, inArray(messages.id, afterIds)));
    for (const row of rows) afterDates.set(row.id, row.internalDate);
  }
  const changes = new ChangeBuffer(organizationId, REPLY_ACTOR);
  for (const state of states) {
    const after = state.remindAfterMessageId ? afterDates.get(state.remindAfterMessageId) : null;
    const answered = event.messages.some(
      (message) =>
        message.threadId === state.threadId &&
        message.messageId !== state.remindAfterMessageId &&
        !own.has(message.from?.email.toLowerCase() ?? '') &&
        (!after || message.internalDate > after),
    );
    if (!answered) continue;
    // Locked before writing (the follow-up job and commands lock the same row).
    const [current] = await tx
      .select()
      .from(threadStates)
      .where(and(eq(threadStates.userId, state.userId), eq(threadStates.threadId, state.threadId)))
      .for('update');
    if (!current?.remindAt) continue;
    await writeReminder(
      tx,
      changes,
      {
        userId: state.userId,
        threadId: state.threadId,
        mailboxId: state.mailboxId,
        organizationId,
      },
      current,
      { remindAt: null },
    );
  }
  await changes.flush(tx);
}
