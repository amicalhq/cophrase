// SPDX-License-Identifier: AGPL-3.0-only

// Re-linking app-label memberships after a rebuild from the local-data backup. App
// labels and `app_label_assignments` (by provider identity: mailbox and provider message id) are
// local-only and come back from the backup; mail does not, and re-syncs with new local ids. Each
// message stored for the first time picks up its assignments here (in the ingest transaction),
// and the post-restore hook links what is already present. Idempotent, and no model is asked.
import type { Database, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { MailboxRef } from '../repository.ts';
import { mailboxes } from '../schema.ts';
import { recomputeThreads, rowsOf } from '../threads.ts';

/** Batch size of the post-restore pass. */
const RELINK_BATCH = 500;

/**
 * Restores memberships recorded in `app_label_assignments` for `messageIds` (live, non-draft
 * messages of the mailbox) whose app label still exists, recomputing the touched threads.
 * Returns the number of memberships added.
 */
export async function relinkAppLabels(
  tx: Transaction,
  mailbox: MailboxRef,
  messageIds: readonly Id<'msg'>[],
): Promise<number> {
  if (messageIds.length === 0) return 0;
  const added = rowsOf<{ threadId: Id<'thr'> | null }>(
    await tx.execute(sql`
      with linked as (
        insert into mail.message_labels
          (message_id, label_id, mailbox_id, provider_state, assigned_by, run_id, confidence)
        select m.id, a.label_id, a.mailbox_id, 'synced', a.assigned_by, a.run_id, a.confidence
          from mail.app_label_assignments a
          join mail.messages m
            on m.organization_id = a.organization_id and m.mailbox_id = a.mailbox_id
           and m.provider_message_id = a.provider_message_id
          join mail.labels l
            on l.id = a.label_id and l.organization_id = a.organization_id and l.source = 'app'
          join mail.mailboxes b on b.id = a.mailbox_id and b.organization_id = a.organization_id
         where (l.owner_type = 'organization'
             or (b.owner_type = 'user' and l.owner_type = 'user' and l.owner_id = b.owner_user_id))
           and a.organization_id = ${mailbox.organizationId} and a.mailbox_id = ${mailbox.id}
           and m.id in (${sql.join(
             messageIds.map((id) => sql`${id}`),
             sql`, `,
           )})
           and m.deleted_at is null and not m.draft
        on conflict do nothing
        returning message_id
      )
      select m.thread_id as "threadId" from linked
        join mail.messages m on m.id = linked.message_id`),
  );
  const threadIds = added.map((row) => row.threadId).filter((id) => id !== null);
  if (threadIds.length > 0) {
    const changes = new ChangeBuffer(mailbox.organizationId);
    await recomputeThreads(tx, changes, threadIds);
    await changes.flush(tx);
  }
  return added.length;
}

/**
 * After a rebuild restored the backup: links every assignment whose message is already present
 * (later messages link as they arrive). Idempotent; safe to run on every start.
 */
export async function relinkAllAppLabels(db: Database): Promise<number> {
  let total = 0;
  const boxes = await db
    .select({ id: mailboxes.id, organizationId: mailboxes.organizationId })
    .from(mailboxes);
  for (const mailbox of boxes) {
    let after = '';
    for (;;) {
      const page = rowsOf<{ id: Id<'msg'> }>(
        await db.execute(sql`
          select m.id from mail.app_label_assignments a
            join mail.messages m
              on m.organization_id = a.organization_id and m.mailbox_id = a.mailbox_id
             and m.provider_message_id = a.provider_message_id
           where a.organization_id = ${mailbox.organizationId} and a.mailbox_id = ${mailbox.id}
             and m.id > ${after} and m.deleted_at is null
             and not exists (select 1 from mail.message_labels ml
               where ml.message_id = m.id and ml.label_id = a.label_id)
           group by m.id order by m.id limit ${RELINK_BATCH}`),
      );
      if (page.length === 0) break;
      total += await db.transaction((tx) =>
        relinkAppLabels(
          tx,
          mailbox,
          page.map((row) => row.id),
        ),
      );
      after = page.at(-1)!.id;
      if (page.length < RELINK_BATCH) break;
    }
  }
  return total;
}
