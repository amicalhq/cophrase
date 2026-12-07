// SPDX-License-Identifier: AGPL-3.0-only

// Linking provider drafts to local draft rows at sync (src/hooks.ts `onDraftMessage`), inside
// the sync transaction, so it stays cheap: no provider calls, a few statements per batch. It
// only prunes what sync proved gone and hands the rest to the drafts job, which asks the
// provider (src/drafts/reconcile.ts) and never races a push of the same mailbox.
//
// - Stored draft messages a row links (Gmail: one of its `provider_message_ids`; Graph: its
//   `provider_draft_id`) are our own copies: nothing to do, unless Graph reports a `changeKey`
//   we did not push (verify: an edit made elsewhere).
// - Stored draft messages no row links: reconcile (link a lost receipt, see an edit made
//   elsewhere, adopt a draft made elsewhere, or ignore a stale version).
// - Removed message ids: an earlier Gmail version of ours (each `drafts.update` deletes the old
//   message) is forgotten. A row's current message (or Graph item) removed is only a hint to
//   verify: a message deletion never deletes a local draft.
// - IMAP: linked by Message-ID to the copies in the Drafts folder (linkImapDraftMessages).
import { organizationScope } from '@cophrase/db';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { isDraftCopyId } from '@cophrase/mail-providers/imap';
import { eq, inArray, sql } from 'drizzle-orm';
import type { DraftMessagesEvent } from '../hooks.ts';
import { drafts, mailboxes } from '../schema.ts';
import { ensureDraftsJobTx, keepsProviderDrafts } from './rows.ts';

/** Sync coalesces hints this long, so a push that just landed commits first. */
export const RECONCILE_DELAY_MS = 2_000;

export async function linkDraftMessages(tx: Transaction, event: DraftMessagesEvent): Promise<void> {
  const { mailbox } = event;
  const [row] = await tx
    .select({ provider: mailboxes.provider, capabilities: mailboxes.capabilities })
    .from(mailboxes)
    .where(
      organizationScope(mailbox.organizationId).where(mailboxes, eq(mailboxes.id, mailbox.id)),
    );
  if (!row || !keepsProviderDrafts(row)) return;
  if (row.provider === 'imap') return linkImapDraftMessages(tx, event);
  const gmail = row.provider === 'gmail';
  const storedIds = event.stored.map((message) => message.providerMessageId);
  const ids = [...new Set([...storedIds, ...event.removed])];
  if (ids.length === 0) return;
  const linked = await tx
    .select({
      id: drafts.id,
      providerDraftId: drafts.providerDraftId,
      providerVersion: drafts.providerVersion,
      providerMessageIds: drafts.providerMessageIds,
    })
    .from(drafts)
    .where(
      organizationScope(mailbox.organizationId).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        gmail
          ? sql`${drafts.providerMessageIds} && ${sql`array[${sql.join(
              ids.map((id) => sql`${id}`),
              sql`, `,
            )}]::text[]`}`
          : inArray(drafts.providerDraftId, ids),
      ),
    );
  const verify = new Set<Id<'drf'>>();
  const known = new Set<string>();
  for (const draft of linked) {
    if (gmail) for (const id of draft.providerMessageIds) known.add(id);
    else if (draft.providerDraftId) known.add(draft.providerDraftId);
  }
  // Graph: a changeKey we did not push.
  if (!gmail) {
    for (const message of event.stored) {
      const draft = linked.find((entry) => entry.providerDraftId === message.providerMessageId);
      if (draft && message.providerVersion && message.providerVersion !== draft.providerVersion) {
        verify.add(draft.id);
      }
    }
  }
  const removed = new Set(event.removed);
  for (const draft of linked) {
    if (gmail) {
      // The current version removed: verify. Earlier versions removed: forget them.
      if (draft.providerVersion && removed.has(draft.providerVersion)) verify.add(draft.id);
      const keep = draft.providerMessageIds.filter(
        (id) => !removed.has(id) || id === draft.providerVersion,
      );
      if (keep.length !== draft.providerMessageIds.length) {
        await tx.update(drafts).set({ providerMessageIds: keep }).where(eq(drafts.id, draft.id));
      }
    } else if (draft.providerDraftId && removed.has(draft.providerDraftId)) {
      verify.add(draft.id);
    }
  }
  const unlinked = storedIds.some((id) => !known.has(id));
  await hint(tx, event, verify, unlinked);
}

async function hint(
  tx: Transaction,
  event: DraftMessagesEvent,
  verify: ReadonlySet<Id<'drf'>>,
  unlinked: boolean,
): Promise<void> {
  if (!unlinked && verify.size === 0) return;
  await ensureDraftsJobTx(tx, event.mailbox, {
    runAt: new Date(Date.now() + RECONCILE_DELAY_MS),
    ...(verify.size > 0 ? { verify: [...verify] } : {}),
    ...(unlinked ? { reconcile: true } : {}),
  });
}

/**
 * IMAP: a draft is linked by its Message-ID (`provider_draft_id`) to the copies in the Drafts
 * folder, which the adapter names `<id>#draft` (copies elsewhere, such as an old version moved
 * to Trash or the sent copy, are not the draft). Its version is the UID: a stored copy at
 * another UID than the row's is verified (our own replace that has not committed yet, or an
 * edit made elsewhere; the drafts job tells them apart), as is a removed one. A Drafts copy no
 * row links is reconciled (a lost create receipt or a draft made elsewhere).
 */
async function linkImapDraftMessages(tx: Transaction, event: DraftMessagesEvent): Promise<void> {
  const { mailbox } = event;
  const stored = event.stored.filter(
    (message) => isDraftCopyId(message.providerMessageId) && message.rfcMessageId,
  );
  const removed = new Set(
    event.removed.filter(isDraftCopyId).map((id) => id.slice(0, -DRAFT_SUFFIX.length)),
  );
  const keys = [...new Set([...stored.map((m) => m.rfcMessageId!), ...removed])];
  if (keys.length === 0) return;
  const linked = await tx
    .select({
      id: drafts.id,
      providerDraftId: drafts.providerDraftId,
      providerVersion: drafts.providerVersion,
    })
    .from(drafts)
    .where(
      organizationScope(mailbox.organizationId).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        inArray(drafts.providerDraftId, keys),
      ),
    );
  const byKey = new Map(linked.map((draft) => [draft.providerDraftId!, draft]));
  const verify = new Set<Id<'drf'>>();
  let unlinked = false;
  for (const message of stored) {
    const draft = byKey.get(message.rfcMessageId!);
    if (!draft) {
      unlinked = true;
      continue;
    }
    const uid = message.placements[0]?.uid;
    if (uid && uid !== draft.providerVersion) verify.add(draft.id);
  }
  for (const key of removed) {
    const draft = byKey.get(key);
    if (draft) verify.add(draft.id);
  }
  await hint(tx, event, verify, unlinked);
}

const DRAFT_SUFFIX = '#draft';
