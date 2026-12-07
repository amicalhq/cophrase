// SPDX-License-Identifier: AGPL-3.0-only

// Moving a draft to another of the user's mailboxes: `mail.draft.save` with `patch.mailboxId`,
// sent when From switches to another account's address. A draft lives in one mailbox, and at
// that mailbox's provider, so a move takes two provider steps that can each fail: a create in
// the new mailbox and a delete in the old one. The rule is that the delete follows a confirmed
// create, and both retry:
//
// 1. One transaction (the save's, under the draft's lock): the row keeps its id, content,
//    attachments, signature and send history, and takes the new mailbox, a new Message-ID on
//    the new From's domain and no provider link (`movedColumns`). It is `pending` there, so the
//    new mailbox's drafts job creates its provider draft with every retry and lost-receipt rule
//    a create has. The old provider link, and a create whose outcome is unknown
//    (`save_started_at`, found later by its Message-ID), go to a new hidden row
//    (`leaveProviderCopy`): discarded, never in the feed, `moved_to_id` naming the draft. The
//    old mailbox's drafts job deletes that copy as it deletes any discarded draft's, with the
//    same retries.
// 2. That delete waits while the move is unconfirmed (`moveUnconfirmed`): the moved draft is
//    still live and editable in a mailbox that keeps provider drafts and not yet pushed there.
//    Until then the old copy is the draft's only provider copy. Once the new mailbox holds it
//    (or it no longer needs a copy there: sent or sending, discarded, kept local, gone) the
//    copy goes. The push that confirms it wakes the old mailbox's job (`wakeMovedFrom`). Each
//    look while held moves the hidden row's `discarded_at` on, so the search for a create that
//    may have landed gets its full hour after the hold, however long the hold was.
// 3. Moving back to a mailbox whose copy is still held takes that copy back
//    (`reclaimLeftCopy`) instead of creating a second provider draft there.
// 4. A move is refused (`too_large`) when the attachments exceed the new mailbox's limit: the
//    new provider would refuse the draft, it would stay local, and the old copy would go.
//
// The save command retries safely like every save: a lost response is resent with the same
// command id and replayed, a stale revision is refused, and the transaction leaves either the
// whole move or nothing. The drafts job locks rows by mailbox (`lockMailboxDraft`), so a save
// that was in flight for the old mailbox never links its result to the moved row; what it
// created is found by the hidden row's Message-ID and deleted.
import type { Executor, Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { desc, eq, isNotNull } from 'drizzle-orm';
import type { MailboxRow } from '../mappers.ts';
import { drafts, mailboxes } from '../schema.ts';
import { newRfcMessageId } from './build.ts';
import {
  draftScope,
  ensureDraftsJobTx,
  isEditable,
  keepsProviderDrafts,
  type DraftRow,
} from './rows.ts';

/** How often a copy left by an unconfirmed move is looked at again (besides the wake-up). */
export const MOVE_RECHECK_MS = 5 * 60_000;

/** Whether the row has (or may have) a provider copy in its mailbox to clean up. */
function hasProviderCopy(row: Pick<DraftRow, 'providerDraftId' | 'saveStartedAt'>): boolean {
  return row.providerDraftId !== null || row.saveStartedAt !== null;
}

/**
 * Columns that move the draft to `target` with no provider link there. `from` is the new From
 * (its domain names the new Message-ID). The caller writes them with the rest of the save.
 */
export function movedColumns(
  target: MailboxRow,
  from: { email: string },
  now: number,
): Partial<typeof drafts.$inferInsert> {
  return {
    mailboxId: target.id,
    rfcMessageId: newRfcMessageId(from.email, target.address, now),
    providerDraftId: null,
    providerRef: null,
    providerMessageIds: [],
    providerVersion: null,
    pushedRevision: null,
    pushedAt: null,
    saveStartedAt: null,
    saveRevision: null,
  };
}

/**
 * After the moved row is written: leaves the old mailbox's provider copy (when it has one) on a
 * hidden discarded row for the old mailbox's drafts job to delete, and queues that job.
 * `before` is the row as it was in the old mailbox.
 */
export async function leaveProviderCopy(
  tx: Transaction,
  before: DraftRow,
  now: number,
): Promise<Id<'drf'> | null> {
  if (!hasProviderCopy(before)) return null;
  const id = newId('drf');
  const scope = draftScope(before);
  await tx.insert(drafts).values(
    scope.values({
      ...before,
      id,
      // Only what deleting the copy needs: the link, the Message-ID and the save marker.
      bodyDoc: null,
      bodyHtml: '',
      bodyText: '',
      snippet: '',
      aiOriginal: null,
      state: 'editing',
      sendAt: null,
      scheduled: false,
      sendOptions: null,
      discardedAt: new Date(now),
      movedToId: before.id,
      revision: before.revision,
      updatedAt: new Date(now),
    }),
  );
  const [mailbox] = await tx
    .select({ id: mailboxes.id, organizationId: mailboxes.organizationId })
    .from(mailboxes)
    .where(scope.where(mailboxes, eq(mailboxes.id, before.mailboxId)));
  if (mailbox) await ensureDraftsJobTx(tx, mailbox, { runAt: new Date(now) });
  return id;
}

/**
 * Moving back to a mailbox whose copy is still held (M1 → M2 → M1 before M2 confirmed): the
 * hidden row's link comes back to the draft instead of a second provider draft being created in
 * M1. Only while that copy is held (`before`, the row in M2, is live, editable, pending and
 * not pushed, so the old mailbox's job is waiting on it rather than deleting it). Deletes the
 * hidden row (before the caller's update takes its provider link: one row per provider draft)
 * and returns the link columns to write; null when there is nothing to take back. The content
 * is pushed again over the copy (`pushed_revision` null).
 */
export async function reclaimLeftCopy(
  tx: Transaction,
  before: DraftRow,
  target: Pick<MailboxRow, 'id' | 'organizationId'>,
): Promise<Partial<typeof drafts.$inferInsert> | null> {
  const held =
    before.discardedAt === null &&
    before.state !== 'queued' &&
    isEditable(before) &&
    before.providerSync === 'pending' &&
    before.pushedAt === null;
  if (!held) return null;
  const [copy] = await tx
    .select()
    .from(drafts)
    .where(
      draftScope(target).where(
        drafts,
        eq(drafts.mailboxId, target.id),
        eq(drafts.movedToId, before.id),
        isNotNull(drafts.discardedAt),
      ),
    )
    .orderBy(desc(drafts.discardedAt))
    .limit(1)
    .for('update');
  if (!copy) return null;
  await tx.delete(drafts).where(draftScope(copy).where(drafts, eq(drafts.id, copy.id)));
  return {
    rfcMessageId: copy.rfcMessageId,
    providerDraftId: copy.providerDraftId,
    providerRef: copy.providerRef,
    providerMessageIds: copy.providerMessageIds,
    providerVersion: copy.providerVersion,
    pushedRevision: null,
    pushedAt: copy.pushedAt,
    saveStartedAt: copy.saveStartedAt,
    saveRevision: copy.saveRevision,
  };
}

/**
 * Whether the copy a move left behind must stay for now: the moved draft is live, editable and
 * waiting for its first push in a mailbox that keeps provider drafts. Anything else (pushed
 * there, sent or being sent, discarded, kept local, refused for good, gone) lets it go.
 */
export async function moveUnconfirmed(
  db: Executor,
  copy: Pick<DraftRow, 'movedToId' | 'organizationId'>,
): Promise<boolean> {
  if (!copy.movedToId) return false;
  const [moved] = await db
    .select({
      state: drafts.state,
      discardedAt: drafts.discardedAt,
      providerSync: drafts.providerSync,
      pushedAt: drafts.pushedAt,
      capabilities: mailboxes.capabilities,
    })
    .from(drafts)
    .innerJoin(mailboxes, draftScope(copy).where(mailboxes, eq(mailboxes.id, drafts.mailboxId)))
    .where(draftScope(copy).where(drafts, eq(drafts.id, copy.movedToId)));
  if (!moved) return false;
  return (
    moved.discardedAt === null &&
    isEditable(moved) &&
    keepsProviderDrafts(moved) &&
    moved.providerSync === 'pending' &&
    moved.pushedAt === null
  );
}

/**
 * A push just confirmed `draft` in its mailbox: queue the drafts job of every mailbox holding a
 * copy its moves left behind, so those copies go now rather than at the next recheck.
 */
export async function wakeMovedFrom(
  tx: Transaction,
  draft: Pick<DraftRow, 'id' | 'organizationId'>,
): Promise<void> {
  const left = await tx
    .selectDistinct({ mailboxId: drafts.mailboxId })
    .from(drafts)
    .where(
      draftScope(draft).where(
        drafts,
        eq(drafts.movedToId, draft.id),
        isNotNull(drafts.discardedAt),
      ),
    );
  for (const { mailboxId } of left) {
    await ensureDraftsJobTx(tx, { id: mailboxId, organizationId: draft.organizationId });
  }
}
