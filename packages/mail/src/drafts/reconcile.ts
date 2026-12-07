// SPDX-License-Identifier: AGPL-3.0-only

// Reconciling provider drafts with local rows, in the drafts job (so it never races a push of
// the same mailbox). Sync only hints (src/drafts/link.ts); this asks the provider.
//
// - `verify`: linked drafts sync saw removed or changed. `getDraft` decides: null → the
//   deletion rule; another version → our own lost save when it postdates an outstanding save
//   marker (re-saved, never split or replaced), else the provider-edit rule; the same → nothing.
// - Unlinked draft messages (synced with `draft = true`, no row links them):
//   Gmail first reconciles them against `drafts.list` (synced messages carry no draft ID). A
//   message not listed is a stale version (an update or our own lost push replaced it) and is
//   ignored. A listed one whose draft ID a row links is an edit made elsewhere. Otherwise, by
//   Message-ID: a row without a provider draft takes it (a lost create receipt); a row linked
//   to another provider draft means it is our stale duplicate (deleted at the provider); no row
//   means a draft made elsewhere (adopted). Graph's message ID is the draft ID.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ProviderDraftRef } from '@cophrase/mail-providers';
import { eq, inArray, isNull, like, sql } from 'drizzle-orm';
import type { MessageRow } from '../quote/load.ts';
import { drafts, labels, messages } from '../schema.ts';
import { messageAtVersion } from './content.ts';
import { handleNewVersion, refOf, versionOf, type PushContext } from './provider-save.ts';
import { isEditable, type DraftRow } from './rows.ts';
import {
  adoptDraft,
  applyDeletion,
  checkLease,
  linkOrphan,
  refKey,
  rowsByMessageId,
} from './transitions.ts';

/** Unlinked draft messages handled per run. */
const UNLINKED_BATCH = 200;
/** `drafts.list` pages read per reconcile. */
const MAX_LIST_PAGES = 50;

export interface ReconcileResult {
  verified: number;
  adopted: number;
  linked: number;
  edited: number;
  deleted: number;
}

/**
 * Linked drafts of `ids` (or, with `all`, every linked draft) checked at the provider. Returns
 * the ids not reached before `deadline`, for the next run.
 */
export async function verifyDrafts(
  pc: PushContext,
  ids: readonly Id<'drf'>[] | 'all',
  result: ReconcileResult,
  deadline: number,
): Promise<Id<'drf'>[]> {
  if (!pc.adapter.getDraft) return [];
  const rows = await pc.db
    .select()
    .from(drafts)
    .where(
      organizationScope(trustedScope(pc.mailbox.organizationId)).where(
        drafts,
        eq(drafts.mailboxId, pc.mailbox.id),
        sql`${drafts.providerDraftId} is not null`,
        ids === 'all' ? undefined : inArray(drafts.id, ids.length > 0 ? [...ids] : ['drf_none']),
      ),
    );
  for (const [index, row] of rows.entries()) {
    if (Date.now() > deadline) return rows.slice(index).map((entry) => entry.id);
    // The send pipeline owns queued and sent drafts (a sent Graph draft reads as absent).
    if (row.discardedAt === null && !isEditable(row)) continue;
    const ref = refOf(row);
    if (!ref) continue;
    await checkLease(pc.db, pc.lease);
    const state = await pc.adapter.getDraft(ref);
    result.verified += 1;
    if (state === null) {
      const outcome = await applyDeletion(pc, row.id, refKey(ref));
      if (outcome === 'deleted' || outcome === 'kept') result.deleted += 1;
      continue;
    }
    const version = versionOf(state);
    if (version === row.providerVersion) continue;
    if (row.discardedAt !== null) continue;
    const message = await messageAtVersion(
      pc.db,
      { organizationId: pc.mailbox.organizationId, mailboxId: pc.mailbox.id },
      state.ref,
      version,
    );
    // Our own lost save, or an edit made elsewhere.
    const outcome = await handleNewVersion(pc, row, state, message);
    if (outcome !== 'skipped' && outcome !== 'own') result.edited += 1;
  }
  return [];
}

/** Synced draft messages of the mailbox no row links. */
async function unlinkedMessages(pc: PushContext): Promise<MessageRow[]> {
  const imap = pc.mailbox.provider === 'imap';
  const linkedBy =
    pc.mailbox.provider === 'gmail'
      ? sql`exists (select 1 from mail.drafts d where d.organization_id = ${messages.organizationId}
          and d.mailbox_id = ${messages.mailboxId}
          and d.provider_message_ids @> array[${messages.providerMessageId}]::text[])`
      : imap
        ? // IMAP links by Message-ID, and only Drafts-folder copies (`<id>#draft`) are drafts.
          sql`exists (select 1 from mail.drafts d where d.organization_id = ${messages.organizationId}
          and d.mailbox_id = ${messages.mailboxId}
          and d.provider_draft_id = ${messages.rfcMessageId})`
        : sql`exists (select 1 from mail.drafts d where d.organization_id = ${messages.organizationId}
          and d.mailbox_id = ${messages.mailboxId}
          and d.provider_draft_id = ${messages.providerMessageId})`;
  return pc.db
    .select()
    .from(messages)
    .where(
      organizationScope(trustedScope(pc.mailbox.organizationId)).where(
        messages,
        eq(messages.mailboxId, pc.mailbox.id),
        eq(messages.draft, true),
        isNull(messages.deletedAt),
        imap ? like(messages.providerMessageId, '%>#draft') : undefined,
        sql`not ${linkedBy}`,
      ),
    )
    .limit(UNLINKED_BATCH);
}

async function rowByKey(pc: PushContext, key: string): Promise<DraftRow | undefined> {
  const [row] = await pc.db
    .select()
    .from(drafts)
    .where(
      organizationScope(trustedScope(pc.mailbox.organizationId)).where(
        drafts,
        eq(drafts.mailboxId, pc.mailbox.id),
        eq(drafts.providerDraftId, key),
      ),
    );
  return row;
}

/** A provider draft no row links: link it by Message-ID, drop it as our duplicate, or adopt it. */
async function unknownDraft(
  pc: PushContext,
  message: MessageRow,
  ref: ProviderDraftRef,
  version: string,
  result: ReconcileResult,
): Promise<void> {
  const owners = message.rfcMessageId
    ? await rowsByMessageId(pc.db, pc.mailbox, message.rfcMessageId)
    : [];
  if (owners.length === 0) {
    if (await adoptDraft(pc, message, ref, version)) result.adopted += 1;
    return;
  }
  // A row waiting for its provider draft (a lost create receipt) takes this one.
  const waiting = owners.find(
    (row) => row.providerDraftId === null && (row.discardedAt !== null || isEditable(row)),
  );
  if (waiting) {
    if (await linkOrphan(pc, waiting.id, ref, version)) result.linked += 1;
    return;
  }
  // Our own stale duplicate (an earlier create that landed after another one) of a draft that
  // is linked elsewhere or already sent: delete it so it never shows as a second draft. Rows the
  // send pipeline is working on are left alone.
  const busy = owners.some((row) => row.state === 'queued' || row.state === 'sending');
  if (!busy && pc.adapter.deleteDraft) {
    await checkLease(pc.db, pc.lease);
    await pc.adapter.deleteDraft(ref);
    result.deleted += 1;
  }
}

/**
 * IMAP: the Drafts copies no row links by Message-ID. `getDraft` reads the current copy (the
 * newest UID with that Message-ID in Drafts); gone meanwhile → nothing (sync removes it). Then
 * the shared rule: a row waiting for its provider draft takes it, else it is adopted.
 */
async function reconcileImap(
  pc: PushContext,
  unlinked: MessageRow[],
  result: ReconcileResult,
  deadline: number,
): Promise<boolean> {
  if (!pc.adapter.getDraft) return false;
  const folder = await draftsFolderOf(pc);
  if (!folder) return false;
  for (const message of unlinked) {
    if (Date.now() > deadline) return true;
    if (!message.rfcMessageId) continue;
    await checkLease(pc.db, pc.lease);
    const state = await pc.adapter.getDraft({
      provider: 'imap',
      folder,
      uidValidity: '0',
      uid: '0',
      rfcMessageId: message.rfcMessageId,
    });
    if (!state) continue;
    await unknownDraft(pc, message, state.ref, versionOf(state), result);
  }
  return false;
}

/** The mailbox's Drafts folder (its provider path), from the stored labels. */
async function draftsFolderOf(pc: PushContext): Promise<string | null> {
  const [row] = await pc.db
    .select({ providerId: labels.providerId })
    .from(labels)
    .where(
      organizationScope(trustedScope(pc.mailbox.organizationId)).where(
        labels,
        eq(labels.mailboxId, pc.mailbox.id),
        eq(labels.systemId, 'draft'),
      ),
    )
    .limit(1);
  return row?.providerId ?? null;
}

/**
 * Links, adopts or ignores unlinked draft messages. Returns true when `deadline` stopped it
 * before every message was handled (the next run reconciles again).
 */
export async function reconcileUnlinked(
  pc: PushContext,
  result: ReconcileResult,
  deadline: number,
): Promise<boolean> {
  const unlinked = await unlinkedMessages(pc);
  if (unlinked.length === 0) return false;
  if (pc.mailbox.provider === 'microsoft') {
    for (const message of unlinked) {
      if (Date.now() > deadline) return true;
      if (!message.providerVersion) continue;
      const ref: ProviderDraftRef = {
        provider: 'microsoft',
        id: message.providerMessageId,
        changeKey: message.providerVersion,
      };
      await unknownDraft(pc, message, ref, message.providerVersion, result);
    }
    return false;
  }
  if (pc.mailbox.provider === 'imap') return reconcileImap(pc, unlinked, result, deadline);
  if (pc.mailbox.provider !== 'gmail' || !pc.adapter.listDrafts) return false;
  // Gmail: which draft each message belongs to, from `drafts.list`.
  const byMessage = new Map<string, ProviderDraftRef>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    await checkLease(pc.db, pc.lease);
    const listed = await pc.adapter.listDrafts(pageToken);
    for (const entry of listed.drafts) byMessage.set(entry.messageId, entry.ref);
    if (!listed.nextPageToken) break;
    pageToken = listed.nextPageToken;
  }
  for (const message of unlinked) {
    if (Date.now() > deadline) return true;
    const ref = byMessage.get(message.providerMessageId);
    // Not a current draft version: replaced or deleted meanwhile; sync removes it.
    if (!ref) continue;
    const owner = await rowByKey(pc, refKey(ref));
    if (owner) {
      if (owner.providerMessageIds.includes(message.providerMessageId)) continue;
      if (owner.discardedAt !== null) continue;
      // Our own lost save (a version made after an outstanding marker), or an edit elsewhere.
      const outcome = await handleNewVersion(
        pc,
        owner,
        { ref, version: message.providerMessageId },
        message,
      );
      if (outcome !== 'skipped' && outcome !== 'own') result.edited += 1;
      continue;
    }
    await unknownDraft(pc, message, ref, message.providerMessageId, result);
  }
  return false;
}
