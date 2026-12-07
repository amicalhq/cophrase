// SPDX-License-Identifier: AGPL-3.0-only

// Archiving threads at the provider when a module asks, or bringing them back. Core archive
// refuses delegated mailboxes (`delegated_mailbox`): there the module that delegated them decides
// when a thread leaves the Inbox, and calls this. A system run, as the snooze wake is: no command,
// no undo, no effects recorded. Run it in its own transaction (a job), never inside one that
// already holds the change-log lock: the run locks the thread's messages first, as every mail
// write does.
import type { ScopeOrganizationId, Transaction } from '@cophrase/db';
import { organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { inArray } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import { threads } from '../schema.ts';
import { planArchive } from './plan.ts';
import { mailboxGate, TriageRun } from './run.ts';

export interface ProviderArchiveInput {
  organizationId: ScopeOrganizationId;
  /** Whose run it is (the person the module names): app-label rules read their labels. */
  userId: Id<'usr'>;
  threadIds: readonly Id<'thr'>[];
  /** True archives (out of the Inbox); false brings the threads back. */
  archived: boolean;
  now: Date;
  /** The change log's actor, e.g. `system:<module id>`. */
  actor: string;
}

/** Stages the provider moves; returns how many threads were changed (gated mailboxes skip). */
export async function archiveThreadsAtProvider(
  tx: Transaction,
  input: ProviderArchiveInput,
): Promise<number> {
  if (input.threadIds.length === 0) return 0;
  const rows = await tx
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(
      organizationScope(input.organizationId).where(
        threads,
        inArray(threads.id, [...input.threadIds]),
      ),
    );
  if (rows.length === 0) return 0;
  const changes = new ChangeBuffer(input.organizationId, input.actor);
  const run = new TriageRun(tx, {
    organizationId: input.organizationId,
    userId: input.userId,
    commandId: null,
    commandAt: input.now,
    dueAt: input.now,
    changes,
  });
  await run.lock({ threadIds: rows.map((row) => row.id) });
  let moved = 0;
  for (const row of rows) {
    const mailbox = run.mailboxes.get(row.mailboxId);
    if (!mailbox || mailboxGate(mailbox, { move: true })) continue;
    const plan = planArchive(run, row.id, mailbox, input.archived);
    if (plan.skip) continue;
    for (const intent of plan.intents) await run.stage(intent);
    run.outbox.threads.add(row.id);
    moved += 1;
  }
  await run.finish();
  await changes.flush(tx);
  return moved;
}
