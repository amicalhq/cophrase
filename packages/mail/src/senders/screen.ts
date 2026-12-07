// SPDX-License-Identifier: AGPL-3.0-only

// Screener marks on `thread_states.screen`: `pending` hides a thread from Inbox and lists it in
// Screener; `blocked` hides it for good (and the thread is archived). Allow clears both.
import { organizationScope } from '@cophrase/db';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, inArray, sql } from 'drizzle-orm';
import type { ChangeBuffer } from '../change-buffer.ts';
import { threadStates } from '../schema.ts';
import { pushThreadState } from '../triage/thread-state.ts';

export type ScreenMark = 'pending' | 'blocked' | null;

/** Sets the mark of each thread (rows created as needed); unchanged ones write nothing. */
export async function setScreenMarks(
  tx: Transaction,
  changes: ChangeBuffer,
  key: { userId: Id<'usr'>; organizationId: ScopeOrganizationId },
  marks: readonly { threadId: Id<'thr'>; mailboxId: Id<'mbx'>; screen: ScreenMark }[],
): Promise<Id<'thr'>[]> {
  if (marks.length === 0) return [];
  const sorted = [...marks].sort((a, b) => (a.threadId < b.threadId ? -1 : 1));
  const current = new Map(
    (
      await tx
        .select()
        .from(threadStates)
        .where(
          organizationScope(key.organizationId).where(
            threadStates,
            eq(threadStates.userId, key.userId),
            inArray(
              threadStates.threadId,
              sorted.map((mark) => mark.threadId),
            ),
          ),
        )
        .orderBy(threadStates.threadId)
        .for('update')
    ).map((row) => [row.threadId, row]),
  );
  const changed: Id<'thr'>[] = [];
  for (const mark of sorted) {
    const row = current.get(mark.threadId);
    if ((row?.screen ?? null) === mark.screen) continue;
    if (!row && mark.screen === null) continue;
    const [stored] = await tx
      .insert(threadStates)
      .values(
        organizationScope(key.organizationId).values({
          userId: key.userId,
          threadId: mark.threadId,
          mailboxId: mark.mailboxId,
          screen: mark.screen,
          revision: 1,
        }),
      )
      .onConflictDoUpdate({
        target: [threadStates.userId, threadStates.threadId],
        set: {
          screen: mark.screen,
          revision: sql`${threadStates.revision} + 1`,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    pushThreadState(changes, stored!);
    changed.push(mark.threadId);
  }
  return changed;
}
