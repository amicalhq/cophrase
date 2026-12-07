// SPDX-License-Identifier: AGPL-3.0-only

// Blocking archives the sender's threads at the provider through write-back (a system write: no
// undo effects, since undoing the archive would not undo the block). Mailboxes without write
// access keep the thread where it is; `screen = blocked` still hides it from Inbox.
import type { Database, Transaction, ScopeOrganizationId } from '@cophrase/db';
import { writeBatch } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ChangeBuffer } from '../change-buffer.ts';
import { planArchive } from '../triage/plan.ts';
import { mailboxGate, TriageRun } from '../triage/run.ts';

/** Change-log actor for archives caused by a block. */
export const BLOCK_ACTOR = 'system:mail-senders';

/** Archives `threadIds` for the user, inside `tx`. Returns the threads staged for archive. */
export async function archiveThreadsTx(
  tx: Transaction,
  key: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  threadIds: readonly Id<'thr'>[],
  changes: ChangeBuffer,
  now: Date,
): Promise<number> {
  if (threadIds.length === 0) return 0;
  const run = new TriageRun(tx, {
    organizationId: key.organizationId,
    userId: key.userId,
    commandId: null,
    commandAt: now,
    dueAt: now,
    changes,
  });
  await run.lock({ threadIds: [...threadIds] });
  let staged = 0;
  for (const threadId of threadIds) {
    const mailboxId = run.messagesOf(threadId)[0]?.row.mailboxId;
    const mailbox = mailboxId ? run.mailboxes.get(mailboxId) : undefined;
    if (!mailbox || mailboxGate(mailbox, { move: true })) continue;
    for (const intent of planArchive(run, threadId, mailbox, true).intents) {
      if (await run.stage(intent)) staged += 1;
    }
  }
  await run.finish();
  return staged;
}

/** `archiveThreadsTx` in its own transactions (after a sync batch committed), 50 at a time. */
export async function archiveBlocked(
  db: Database,
  blocked: { organizationId: ScopeOrganizationId; userId: Id<'usr'>; threadIds: Id<'thr'>[] },
  now: Date = new Date(),
): Promise<void> {
  for (let index = 0; index < blocked.threadIds.length; index += 50) {
    const slice = blocked.threadIds.slice(index, index + 50);
    await writeBatch(
      db,
      async (tx) => {
        const changes = new ChangeBuffer(blocked.organizationId, BLOCK_ACTOR);
        await archiveThreadsTx(tx, blocked, slice, changes, now);
        await changes.flush(tx);
      },
      { label: 'mail.senders.block' },
    );
  }
}
