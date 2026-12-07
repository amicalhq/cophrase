// SPDX-License-Identifier: AGPL-3.0-only

// What the send pipeline uses from drafts. The contract for the
// send job, per draft:
//
// 1. Claim with a compare-and-set that also requires `discarded_at is null`
//    (`queued → sending`); a save (unsend) or discard holds the row lock and wins cleanly.
//    State changes that are not edits bump `revision` with `bumpRevision()`, so
//    `pushed_revision` follows and the change never reads as an unpushed edit.
// 2. Wait while `draftPushInFlight` (a drafts job holds a live lease for the mailbox and may
//    be mid-push of this draft); the drafts job never pushes a `queued`/`sending`/`sent` row.
// 3. Gmail and Graph: `ensureProviderDraft` returns the provider draft's ref (creating it, or
//    finding one whose create receipt was lost, first) with `upToDate` when it already holds
//    the latest revision; send with `adapter.send(message, { draft: ref, upToDate })`, where
//    `message` is `outgoingDraft(...).message`. Wrap provider calls in `withPriority`.
// 4. After the send, the drafts job never verifies or deletes a row past `editing`/`failed`,
//    so a Graph draft reading as absent once sent cannot remove it.
export { outgoingDraft, isLargeDraft, MissingBlobError, type OutgoingDraft } from './outgoing.ts';
export {
  DraftSaveRefused,
  ensureProviderDraft,
  findOrphan,
  pushDraft,
  refOf,
  type PushContext,
  type PushOutcome,
} from './provider-save.ts';
export {
  bumpRevision,
  ensureDraftsJobTx,
  hasUnpushedEdits,
  providerContentPending,
  type DraftsJobPayload,
} from './rows.ts';
export { loadProviderContent } from './content.ts';
export { applyPushConflict, DraftLeaseLost } from './transitions.ts';
export { runDrafts } from './job.ts';

import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { DRAFTS_JOB, otherRunning } from '../sync/schedule.ts';

/** Whether a drafts job for the mailbox runs with a live lease (a push may be in flight). */
export function draftPushInFlight(
  db: Database,
  mailboxId: Id<'mbx'>,
  selfJobId: Id<'job'>,
): Promise<boolean> {
  return otherRunning(db, DRAFTS_JOB, mailboxId, selfJobId);
}
