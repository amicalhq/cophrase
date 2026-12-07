// SPDX-License-Identifier: AGPL-3.0-only

// Saving one draft to the provider, and the provider-side steps around it: finding a draft whose
// create receipt was lost, telling our own lost saves from edits made elsewhere, deleting a
// discarded draft's provider copy. Used by the `mail.drafts` job and, through
// `ensureProviderDraft`, by the send pipeline.
//
// Order of a save (revision R read from the row):
// 1. Drafts over 5 MB (estimated from the stored attachments and body) wait for close or send.
// 2. No provider draft yet and a create may have landed: look for it by Message-ID and link it.
//    Gmail update: `getDraft` first (Gmail updates have no precondition); a version we did not
//    record is either our own lost save (recorded, then saved over) or an edit made elsewhere
//    (the edit rules; no update).
// 3. Commit the save marker (`save_started_at`, `save_revision`) before the call.
// 4. `saveDraft` (Gmail create/update, Graph create or `PATCH` with `If-Match`).
// 5. One transaction under the lease stores the ref, version and `pushed_revision = R`; the
//    draft is `synced` only if no save came in meanwhile (revision still R).
// After an unknown outcome (a lost response) the current version is read at once: made after
// the marker, it is ours. Graph 412 is ours only when the version postdates an outstanding
// marker (Graph must report `modifiedAt`), else the second-draft rule; a 404 on update is
// verified with `getDraft`, then the deletion rule.
import { organizationScope, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  HeaderValidationError,
  ProviderError,
  SendRefusedError,
  type MailAdapter,
  type ProviderDraftRef,
  type ProviderDraftState,
} from '@cophrase/mail-providers';
import { DraftConflictError } from '@cophrase/mail-providers/graph';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { MailboxRow } from '../mappers.ts';
import type { MailModuleOptions } from '../options.ts';
import type { MessageRow } from '../quote/load.ts';
import { OutgoingHtmlError } from '../quote/outgoing.ts';
import { softDeleteMessages } from '../repository.ts';
import { draftAttachments, drafts, messages } from '../schema.ts';
import { messageAtVersion } from './content.ts';
import { MOVE_RECHECK_MS, moveUnconfirmed, wakeMovedFrom } from './move.ts';
import { MissingBlobError, estimateRawBytes, isLargeDraft, outgoingDraft } from './outgoing.ts';
import {
  DRAFTS_ACTOR,
  ORPHAN_SEARCH_MS,
  bufferDraft,
  bumpRevision,
  createMayHaveLanded,
  isEditable,
  isOwnLateVersion,
  keepsProviderDrafts,
  lockMailboxDraft,
  outstandingSave,
  type DraftRow,
} from './rows.ts';
import {
  applyDeletion,
  applyProviderEdit,
  applyPushConflict,
  checkLease,
  linkColumns,
  linkOrphan,
  refKey,
  refMessageId,
  transition,
  type TransitionContext,
} from './transitions.ts';

export interface PushContext extends TransitionContext {
  adapter: MailAdapter;
  options: MailModuleOptions;
}

export type PushOutcome =
  | { status: 'pushed'; ref: ProviderDraftRef; synced: boolean }
  /** The row changed under us (discarded, sent, gone) or holds nothing to save. */
  | { status: 'skipped' }
  /** Over 5 MB and not asked for at once: waits for close or send. */
  | { status: 'deferred' }
  /** The second-draft or deletion rule ran instead, or our own lost save was recorded. */
  | { status: 'resolved'; result: string }
  /** Refused for good at this revision (too large, an invalid header, a missing blob). */
  | { status: 'refused'; code: string }
  /** Transient: try again later. */
  | { status: 'retry'; retryAfterMs: number | null; code: string }
  /** Waiting for something to show up (a discarded draft's lost create): look again at `at`. */
  | { status: 'waiting'; at: number }
  /** Credentials revoked: the mailbox needs a re-link. */
  /** `error`: what paused it, so a send can tell a replaced credential from a revoked one. */
  | { status: 'paused'; error?: ProviderError };

const TRANSIENT = new Set<ProviderError['code']>([
  'network',
  'rate_limited',
  'provider',
  'auth_expired',
  'cursor_expired',
]);

/** How often a discarded draft whose create may have landed is looked for again. */
const ORPHAN_RECHECK_MS = 5 * 60_000;

/** A row's ref, when it is linked. */
export function refOf(
  row: Pick<DraftRow, 'providerDraftId' | 'providerRef'>,
): ProviderDraftRef | null {
  if (!row.providerDraftId || !row.providerRef) return null;
  return row.providerRef as ProviderDraftRef;
}

/** The version a provider state reports (Gmail message ID, Graph `changeKey`, IMAP UID). */
export function versionOf(state: Pick<ProviderDraftState, 'version'>): string {
  return state.version;
}

function classify(error: unknown): PushOutcome | null {
  if (error instanceof SendRefusedError) return { status: 'refused', code: error.reason };
  if (error instanceof HeaderValidationError) return { status: 'refused', code: 'invalid_header' };
  if (error instanceof OutgoingHtmlError) return { status: 'refused', code: 'outgoing_html' };
  if (error instanceof MissingBlobError) return { status: 'refused', code: 'missing_blob' };
  if (error instanceof ProviderError) {
    if (error.code === 'auth_revoked') return { status: 'paused', error };
    if (TRANSIENT.has(error.code)) {
      return { status: 'retry', retryAfterMs: error.retryAfterMs, code: error.code };
    }
    if (error.code === 'invalid_request') return { status: 'refused', code: error.code };
  }
  return null;
}

/** A failure after which the provider may have applied the request (a lost response). */
function isUnknownOutcome(error: unknown): boolean {
  return error instanceof ProviderError && (error.code === 'network' || error.code === 'provider');
}

const scopeOf = (pc: PushContext) => ({
  organizationId: pc.mailbox.organizationId,
  mailboxId: pc.mailbox.id,
});

/**
 * When a provider version was made and the Message-ID it carries: the adapter's `modifiedAt`
 * when it reports one (Graph `lastModifiedDateTime`); for Gmail the version's message
 * (`internalDate` is the time of the save), synced or fetched. Null time: unknown, which never
 * counts as our own save.
 */
export async function versionFacts(
  pc: PushContext,
  state: ProviderDraftState | { ref: ProviderDraftRef; version: string },
  message: MessageRow | null,
): Promise<{ at: Date | null; rfcMessageId: string | null }> {
  const reported = 'modifiedAt' in state ? state.modifiedAt : undefined;
  const rfc = ('rfcMessageId' in state ? state.rfcMessageId : undefined) ?? message?.rfcMessageId;
  const at = reported ? new Date(reported) : null;
  if (at && !Number.isNaN(at.getTime())) return { at, rfcMessageId: rfc ?? null };
  if (state.ref.provider !== 'gmail') return { at: null, rfcMessageId: rfc ?? null };
  if (message) return { at: message.internalDate, rfcMessageId: message.rfcMessageId };
  const [fetched] = await pc.adapter.getMessages([refMessageId(state.ref)]);
  return {
    at: fetched?.internalDate ?? null,
    rfcMessageId: fetched?.rfcMessageId ?? rfc ?? null,
  };
}

/**
 * Records a provider version as our own lost save: linked and remembered, the save marker
 * cleared, and the draft saved again (its content is an unknown one of our revisions).
 */
export async function recordOwnVersion(
  pc: PushContext,
  draftId: Id<'drf'>,
  ref: ProviderDraftRef,
  version: string,
): Promise<boolean> {
  return transition(pc, async (tx, changes) => {
    const row = await lockMailboxDraft(tx, pc.mailbox, draftId);
    if (!row || row.providerDraftId !== refKey(ref)) return false;
    const pending = row.discardedAt === null && isEditable(row) && keepsProviderDrafts(pc.mailbox);
    const feedChanged = pending && row.providerSync !== 'pending';
    const [updated] = await tx
      .update(drafts)
      .set({
        ...linkColumns(row, ref, version),
        pushedRevision: null,
        saveStartedAt: null,
        saveRevision: null,
        ...(pending ? { providerSync: 'pending' as const } : {}),
        ...(feedChanged ? { revision: row.revision + 1, updatedAt: new Date(pc.now()) } : {}),
      })
      .where(eq(drafts.id, row.id))
      .returning();
    if (feedChanged) await bufferDraft(tx, changes, updated!);
    return true;
  });
}

/**
 * A linked draft's provider version we did not record: our own lost save (recorded) or an edit
 * made elsewhere (the provider-edit rules). Returns `own`, or the edit rule's outcome.
 */
export async function handleNewVersion(
  pc: PushContext,
  row: DraftRow,
  state: ProviderDraftState | { ref: ProviderDraftRef; version: string },
  message: MessageRow | null,
  { forSend = false }: { forSend?: boolean } = {},
): Promise<string> {
  const facts = await versionFacts(pc, state, message);
  if (isOwnLateVersion(row, facts, pc.now())) {
    await recordOwnVersion(pc, row.id, state.ref, state.version);
    return 'own';
  }
  // A send never takes the provider's edit in place of what the user pressed Send on.
  if (forSend) {
    return applyPushConflict(pc, row.id, { ref: state.ref, version: state.version }, message, {
      forSend,
    });
  }
  return applyProviderEdit(pc, row.id, state.ref, state.version, message);
}

/**
 * The provider draft carrying `row`'s Message-ID that no row links yet (a create whose receipt
 * was lost), or null. Reads every page of `listDrafts`; the Message-ID of each unlinked entry
 * comes from the synced message, else the provider.
 */
export async function findOrphan(
  pc: PushContext,
  row: Pick<DraftRow, 'rfcMessageId'>,
): Promise<{ ref: ProviderDraftRef; version: string } | null> {
  const { adapter } = pc;
  if (!adapter.listDrafts) return null;
  const wanted = row.rfcMessageId.toLowerCase();
  let pageToken: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const listed = await adapter.listDrafts(pageToken);
    const keys = listed.drafts.map((entry) => refKey(entry.ref));
    const linked = new Set(
      keys.length === 0
        ? []
        : (
            await pc.db
              .select({ key: drafts.providerDraftId })
              .from(drafts)
              .where(
                organizationScope(pc.mailbox.organizationId).where(
                  drafts,
                  eq(drafts.mailboxId, pc.mailbox.id),
                  inArray(drafts.providerDraftId, keys),
                ),
              )
          ).map((entry) => entry.key),
    );
    const unlinked = listed.drafts.filter((entry) => !linked.has(refKey(entry.ref)));
    if (unlinked.length > 0) {
      const local = await pc.db
        .select({ id: messages.providerMessageId, rfc: messages.rfcMessageId })
        .from(messages)
        .where(
          organizationScope(pc.mailbox.organizationId).where(
            messages,
            eq(messages.mailboxId, pc.mailbox.id),
            inArray(
              messages.providerMessageId,
              unlinked.map((entry) => entry.messageId),
            ),
          ),
        );
      const rfcOf = new Map(local.map((entry) => [entry.id, entry.rfc]));
      const missing = unlinked.filter((entry) => !rfcOf.has(entry.messageId));
      if (missing.length > 0 && pc.adapter.provider === 'gmail') {
        for (let i = 0; i < missing.length; i += 100) {
          const fetched = await adapter.getMessages(
            missing.slice(i, i + 100).map((entry) => entry.messageId),
          );
          for (const message of fetched) rfcOf.set(message.providerMessageId, message.rfcMessageId);
        }
      } else if (missing.length > 0 && adapter.getDraft) {
        for (const entry of missing.slice(0, 50)) {
          const state = await adapter.getDraft(entry.ref);
          if (state) rfcOf.set(entry.messageId, state.rfcMessageId ?? null);
        }
      }
      for (const entry of unlinked) {
        if (rfcOf.get(entry.messageId)?.toLowerCase() !== wanted) continue;
        const version =
          entry.ref.provider === 'microsoft'
            ? entry.ref.changeKey
            : entry.ref.provider === 'imap'
              ? entry.ref.uid
              : entry.messageId;
        return { ref: entry.ref, version };
      }
    }
    if (!listed.nextPageToken) return null;
    pageToken = listed.nextPageToken;
  }
  return null;
}

/**
 * Stores a save's result; returns whether the draft is now `synced`. The save marker is
 * cleared when it was this save's own (or an expired one); an earlier save whose outcome is
 * still unknown keeps it, so its late landing is still recognized as ours.
 */
async function commitPush(
  pc: PushContext,
  draftId: Id<'drf'>,
  pushedRevision: number,
  result: { ref: ProviderDraftRef; version: string; rfcMessageId?: string },
  marker: { own: boolean; create: boolean },
): Promise<boolean> {
  return transition(pc, async (tx, changes) => {
    const row = await lockMailboxDraft(tx, pc.mailbox, draftId);
    if (!row) return false;
    const synced = row.revision === pushedRevision;
    const nextSync =
      row.discardedAt === null && row.providerSync === 'pending' && synced
        ? 'synced'
        : row.providerSync;
    const feedChanged = nextSync !== row.providerSync;
    const revision = feedChanged ? row.revision + 1 : row.revision;
    const clearMarker = marker.own || marker.create || !outstandingSave(row, pc.now());
    const [updated] = await tx
      .update(drafts)
      .set({
        ...linkColumns(row, result.ref, result.version),
        // Graph may keep a Message-ID of its own: the provider's is the one sends match.
        ...(result.rfcMessageId && result.rfcMessageId !== row.rfcMessageId
          ? { rfcMessageId: result.rfcMessageId }
          : {}),
        pushedRevision: feedChanged && synced ? revision : pushedRevision,
        pushedAt: new Date(pc.now()),
        ...(clearMarker ? { saveStartedAt: null, saveRevision: null } : {}),
        providerSync: nextSync,
        revision,
        ...(feedChanged ? { updatedAt: new Date(pc.now()) } : {}),
      })
      .where(eq(drafts.id, row.id))
      .returning();
    if (feedChanged) await bufferDraft(tx, changes, updated!);
    // The first push in this mailbox confirms a move: copies left in other mailboxes may go.
    if (row.pushedAt === null) await wakeMovedFrom(tx, row);
    return nextSync === 'synced';
  });
}

/**
 * Commits the save marker before a provider save. An outstanding earlier marker is kept (its
 * save may still land); `own` says whether this save set it. Null when the row may no longer
 * be saved to this provider draft (discarded, linked elsewhere).
 */
async function markSave(
  pc: PushContext,
  row: DraftRow,
  ref: ProviderDraftRef | null,
): Promise<{ own: boolean; startedAt: Date } | null> {
  return transition(pc, async (tx) => {
    const current = await lockMailboxDraft(tx, pc.mailbox, row.id);
    if (!current || current.discardedAt !== null) return null;
    if ((ref ? refKey(ref) : null) !== current.providerDraftId) return null;
    const now = pc.now();
    const kept = outstandingSave(current, now) ? current.saveStartedAt! : null;
    const startedAt = kept ?? new Date(now);
    await tx
      .update(drafts)
      .set({ saveStartedAt: startedAt, saveRevision: row.revision })
      .where(eq(drafts.id, row.id));
    return { own: kept === null, startedAt };
  });
}

/** The provider's current state of a linked draft as a ref and version, and its synced message. */
async function currentState(pc: PushContext, ref: ProviderDraftRef) {
  const state = await pc.adapter.getDraft!(ref);
  if (!state) return { state: null, message: null };
  const message = await messageAtVersion(pc.db, scopeOf(pc), state.ref, versionOf(state));
  return { state, message };
}

/**
 * Persists a save the provider refused for good: the draft stays local (`local_only`) with
 * `notice: save_refused` and the reason, until its next save. Skipped when a save came in.
 */
export async function markRefused(pc: PushContext, row: DraftRow, code: string): Promise<void> {
  await transition(pc, async (tx, changes) => {
    const current = await lockMailboxDraft(tx, pc.mailbox, row.id);
    if (!current || current.revision !== row.revision || current.discardedAt !== null) return;
    const [updated] = await tx
      .update(drafts)
      .set({
        providerSync: 'local_only',
        notice: 'save_refused',
        noticeCode: code,
        ...bumpRevision(new Date(pc.now())),
      })
      .where(eq(drafts.id, row.id))
      .returning();
    await bufferDraft(tx, changes, updated!);
  });
}

/** Raw size estimate from the stored attachments and body, without building the message. */
async function estimatedBytes(pc: PushContext, row: DraftRow): Promise<number> {
  const [sum] = await pc.db
    .select({ total: sql<string | null>`sum(${draftAttachments.size})` })
    .from(draftAttachments)
    .where(
      organizationScope(row.organizationId).where(
        draftAttachments,
        eq(draftAttachments.draftId, row.id),
      ),
    );
  return estimateRawBytes({
    html: row.bodyHtml,
    text: row.bodyText,
    attachmentBytes: Number(sum?.total ?? 0),
  });
}

export interface PushOptions {
  /** Save even when over the large-draft size (close or send). */
  force?: boolean;
  /** Save a row the send pipeline owns (`queued`, `sending`). */
  forSend?: boolean;
}

async function reread(pc: PushContext, id: Id<'drf'>): Promise<DraftRow | undefined> {
  const [row] = await pc.db
    .select()
    .from(drafts)
    .where(
      organizationScope(pc.mailbox.organizationId).where(
        drafts,
        eq(drafts.id, id),
        eq(drafts.mailboxId, pc.mailbox.id),
      ),
    );
  return row;
}

/** Saves the row's current revision. Never throws for provider outcomes (see `PushOutcome`). */
export async function pushDraft(
  pc: PushContext,
  input: DraftRow,
  options: PushOptions = {},
): Promise<PushOutcome> {
  const { adapter } = pc;
  if (!adapter.saveDraft) return { status: 'skipped' };
  const forSend = options.forSend ?? false;
  let row = input;
  if (row.discardedAt !== null) return { status: 'skipped' };
  if (!options.forSend && !isEditable(row)) return { status: 'skipped' };
  try {
    if (!options.force && isLargeDraft(await estimatedBytes(pc, row))) {
      return { status: 'deferred' };
    }
    let ref = refOf(row);
    if (!ref && createMayHaveLanded(row)) {
      const orphan = await findOrphan(pc, row);
      if (orphan) {
        await linkOrphan(pc, row.id, orphan.ref, orphan.version);
        ref = orphan.ref;
      }
    }
    if (ref && ref.provider === 'gmail' && adapter.getDraft) {
      // Gmail updates have no precondition: compare the version first.
      const { state, message } = await currentState(pc, ref);
      if (state === null) {
        return {
          status: 'resolved',
          result: await applyDeletion(pc, row.id, refKey(ref), { forSend }),
        };
      }
      if (
        state.version !== row.providerVersion &&
        !row.providerMessageIds.includes(state.version)
      ) {
        const result = await handleNewVersion(pc, row, state, message, { forSend });
        if (result !== 'own') return { status: 'resolved', result };
        row = (await reread(pc, row.id)) ?? row;
        ref = refOf(row);
        if (!ref) return { status: 'skipped' };
      }
    }
    const built = await outgoingDraft(pc.db, pc.options, row, {
      structured: adapter.provider === 'microsoft',
    });
    if (!options.force && isLargeDraft(built.estimatedBytes)) return { status: 'deferred' };
    const marker = await markSave(pc, row, ref);
    if (!marker) return { status: 'skipped' };
    const marked = { ...row, saveStartedAt: marker.startedAt };
    await checkLease(pc.db, pc.lease);
    let result: { ref: ProviderDraftRef; version: string; rfcMessageId?: string };
    try {
      result = ref
        ? await adapter.saveDraft(built.message, ref)
        : await adapter.saveDraft(built.message);
    } catch (error) {
      if (ref && error instanceof DraftConflictError) {
        const { state, message } = await currentState(pc, ref);
        if (state && isOwnLateVersion(marked, await versionFacts(pc, state, message), pc.now())) {
          await recordOwnVersion(pc, row.id, state.ref, state.version);
          return { status: 'retry', retryAfterMs: null, code: 'own_version' };
        }
        const current = state ? { ref: state.ref, version: versionOf(state) } : null;
        return {
          status: 'resolved',
          result: await applyPushConflict(pc, row.id, current, message, { forSend }),
        };
      }
      if (ref && error instanceof ProviderError && error.code === 'not_found' && adapter.getDraft) {
        // Updating a draft deleted (or sent) elsewhere: verify, then the deletion rule.
        const state = await adapter.getDraft(ref);
        if (state === null) {
          return {
            status: 'resolved',
            result: await applyDeletion(pc, row.id, refKey(ref), { forSend }),
          };
        }
        return { status: 'retry', retryAfterMs: null, code: 'not_found' };
      }
      if (ref && isUnknownOutcome(error)) await claimLostUpdate(pc, marked, ref);
      throw error;
    }
    const synced = await commitPush(pc, row.id, row.revision, result, {
      own: marker.own,
      create: ref === null,
    });
    return { status: 'pushed', ref: result.ref, synced };
  } catch (error) {
    const outcome = classify(error);
    if (outcome) return outcome;
    throw error;
  }
}

/**
 * After an update whose response was lost: read the current version at once and, when it was
 * made after our save started and carries the draft's Message-ID, record it as ours (Graph needs
 * the adapter's `modifiedAt` for that; without it the old `changeKey` stays and the next save's
 * 412 splits a copy rather than overwrite an edit made elsewhere). A failed read changes
 * nothing: a later sync or verification decides with the marker.
 */
async function claimLostUpdate(pc: PushContext, row: DraftRow, ref: ProviderDraftRef) {
  try {
    const { state, message } = await currentState(pc, ref);
    if (!state || refKey(state.ref) !== refKey(ref) || state.version === row.providerVersion) {
      return;
    }
    if (isOwnLateVersion(row, await versionFacts(pc, state, message), pc.now())) {
      await recordOwnVersion(pc, row.id, state.ref, state.version);
    }
  } catch {
    // Unknown still: the marker stays.
  }
}

/**
 * Deletes a discarded draft's provider copy, then the row. A draft whose create may have landed
 * but is not found yet is kept and looked for again (every 5 min) for an hour after the create
 * started or the draft was discarded (whichever is later), or until a synced message with its
 * Message-ID shows the create is settled.
 */
export async function deleteDiscarded(pc: PushContext, row: DraftRow): Promise<PushOutcome> {
  // A copy a move left behind stays until the moved draft is held by its new mailbox (move.ts).
  // Each look while it is held moves `discarded_at` on, so the search for a create that may have
  // landed (below) gets its full hour after the hold ends, however long the hold was.
  if (await moveUnconfirmed(pc.db, row)) {
    await transition(pc, (tx) =>
      tx
        .update(drafts)
        .set({ discardedAt: new Date(pc.now()) })
        .where(and(eq(drafts.id, row.id), eq(drafts.mailboxId, pc.mailbox.id))),
    );
    return { status: 'waiting', at: pc.now() + MOVE_RECHECK_MS };
  }
  try {
    let ref = refOf(row);
    if (!ref && createMayHaveLanded(row)) {
      ref = (await findOrphan(pc, row))?.ref ?? null;
      if (!ref) {
        // From the later of the create and the discard (a move's copy: the end of its hold).
        const started = Math.max(row.saveStartedAt!.getTime(), row.discardedAt?.getTime() ?? 0);
        const [seen] = await pc.db
          .select({ id: messages.id })
          .from(messages)
          .where(
            organizationScope(pc.mailbox.organizationId).where(
              messages,
              eq(messages.mailboxId, pc.mailbox.id),
              eq(messages.rfcMessageId, row.rfcMessageId),
            ),
          )
          .limit(1);
        if (!seen && pc.now() - started < ORPHAN_SEARCH_MS) {
          return {
            status: 'waiting',
            at: Math.min(pc.now() + ORPHAN_RECHECK_MS, started + ORPHAN_SEARCH_MS),
          };
        }
      }
    }
    if (ref && pc.adapter.deleteDraft) {
      await checkLease(pc.db, pc.lease);
      await pc.adapter.deleteDraft(ref);
    }
    await transition(pc, async (tx) => {
      const current = await lockMailboxDraft(tx, pc.mailbox, row.id);
      if (!current?.discardedAt) return;
      await tx.delete(drafts).where(eq(drafts.id, row.id));
      // The stored copy of the provider draft was hidden only while this row linked it; once the
      // row is gone it would show as an ordinary message until sync removes it.
      await softDeleteMessages(tx, pc.mailbox, await linkedCopies(tx, pc.mailbox, current), {
        actor: DRAFTS_ACTOR,
      });
    });
    return { status: 'skipped' };
  } catch (error) {
    const outcome = classify(error);
    if (outcome) return outcome;
    throw error;
  }
}

/**
 * The live stored draft messages a draft row links, matched like the thread read hides them:
 * by provider draft ID, by a remembered provider message ID, or IMAP's `<id>#draft` copy.
 */
async function linkedCopies(
  tx: Transaction,
  mailbox: MailboxRow,
  row: Pick<DraftRow, 'providerDraftId' | 'providerMessageIds'>,
): Promise<Id<'msg'>[]> {
  const ids = [
    ...(row.providerDraftId ? [row.providerDraftId, `${row.providerDraftId}#draft`] : []),
    ...row.providerMessageIds,
  ];
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      organizationScope(mailbox.organizationId).where(
        messages,
        eq(messages.mailboxId, mailbox.id),
        eq(messages.draft, true),
        isNull(messages.deletedAt),
        inArray(messages.providerMessageId, ids),
      ),
    );
  return rows.map((entry) => entry.id);
}

/**
 * For the send pipeline (Gmail and Graph send their provider draft): makes sure the provider
 * holds the draft's latest revision and returns its ref. Call it after claiming the draft
 * (`sending`) and once no drafts job is saving it (`draftPushInFlight`), with the claim's
 * lease. `upToDate` is true when the provider already holds exactly this revision, so `send`
 * can skip its update. Throws the save's provider error (classified by the caller) when the
 * save did not happen.
 */
export async function ensureProviderDraft(
  pc: PushContext,
  draftId: Id<'drf'>,
): Promise<{ ref: ProviderDraftRef; upToDate: boolean } | null> {
  // A second round when the first resolved a conflict or a deletion: the row was unlinked
  // (the provider's version kept as a copy, or gone) and saves as a new provider draft.
  for (let round = 0; round < 2; round += 1) {
    const row = await reread(pc, draftId);
    if (!row) return null;
    const ref = refOf(row);
    if (ref && row.pushedRevision === row.revision) return { ref, upToDate: true };
    const outcome = await pushDraft(pc, row, { force: true, forSend: true });
    if (outcome.status === 'pushed') return { ref: outcome.ref, upToDate: true };
    if (outcome.status === 'retry') {
      throw new ProviderError(
        (TRANSIENT.has(outcome.code as ProviderError['code'])
          ? outcome.code
          : 'provider') as ProviderError['code'],
        'Draft save failed',
        outcome.retryAfterMs,
      );
    }
    if (outcome.status === 'paused') {
      throw outcome.error ?? new ProviderError('auth_revoked', 'Credentials revoked');
    }
    if (outcome.status === 'refused') throw new DraftSaveRefused(outcome.code);
    if (outcome.status !== 'resolved') return null;
  }
  return null;
}

/** The provider refused the pre-send save for good (`code`: a `SendRefusal` or a save reason). */
export class DraftSaveRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`The provider refused the draft (${code})`);
    this.name = 'DraftSaveRefused';
    this.code = code;
  }
}
