// SPDX-License-Identifier: AGPL-3.0-only

// The conflict and linking rules as row transitions, each in one transaction that re-reads and
// locks the draft and checks the job's lease first, so a run that lost its lease writes nothing
// and a decision taken on a stale read is re-taken on the current row.
//
// - Provider edit (the provider holds a version we did not push): with no unpushed local edits
//   the provider version replaces the local one (metadata now, body on open); with unpushed
//   edits the local draft keeps its text and the provider version becomes a second draft
//   (`notice: provider_copy`). Graph's 412 on `PATCH` is the same case.
// - Verified absence (`getDraft` null): the row goes, unless it has unpushed edits (then it
//   stays local with `notice: deleted_at_provider`). Never while the send pipeline owns the
//   draft (`queued`, `sending`, `sent`): Graph reports a sent draft as absent.
// - Lost create receipt: a provider draft carrying the row's Message-ID is linked to it.
// - Adoption: a provider draft no row knows becomes a row (`created_by: provider`).
import {
  jobs,
  type Database,
  type ScopeOrganizationId,
  type Transaction,
  organizationScope,
  trustedScope,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { ProviderDraftRef } from '@cophrase/mail-providers';
import { draftMessageId } from '@cophrase/mail-providers/imap';
import { eq, or } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { MailboxRow } from '../mappers.ts';
import type { MessageRow } from '../quote/load.ts';
import { draftAttachments, drafts, messages } from '../schema.ts';
import { mailboxAliases, newRfcMessageId } from './build.ts';
import {
  DRAFTS_ACTOR,
  bufferDraft,
  bufferDraftDelete,
  hasUnpushedEdits,
  isEditable,
  keepsProviderDrafts,
  lockMailboxDraft,
  draftScope,
  type DraftRow,
} from './rows.ts';

/** The job lease a run works under; without `jobId` (tests, the send pipeline) none is checked. */
export interface DraftLease {
  jobId?: Id<'job'>;
  token: string;
  /** The job's own workspace (its row's): the lease is checked there. */
  organizationId?: ScopeOrganizationId;
}

/** The lease is gone: a newer claim owns the job. Nothing more may be written. */
export class DraftLeaseLost extends Error {
  constructor() {
    super('drafts job lease lost');
    this.name = 'DraftLeaseLost';
  }
}

export async function checkLease(
  db: Database | Transaction,
  lease: DraftLease | undefined,
  share = false,
): Promise<void> {
  if (!lease?.jobId) return;
  if (!lease.organizationId) throw new DraftLeaseLost();
  const query = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      organizationScope(lease.organizationId).where(
        jobs,
        eq(jobs.id, lease.jobId),
        eq(jobs.status, 'running'),
        eq(jobs.leaseToken, lease.token),
      ),
    );
  const rows = share ? await query.for('share') : await query;
  if (rows.length === 0) throw new DraftLeaseLost();
}

export interface TransitionContext {
  db: Database;
  mailbox: MailboxRow;
  lease?: DraftLease;
  now: () => number;
  /** Called with the latest change seq after each commit that appended changes. */
  notify?: (organizationId: Id<'org'>, seq: string) => void;
}

/** One write transaction under the lease, with a change buffer flushed at its end. */
export async function transition<T>(
  tc: TransitionContext,
  fn: (tx: Transaction, changes: ChangeBuffer) => Promise<T>,
): Promise<T> {
  const changes = new ChangeBuffer(tc.mailbox.organizationId, DRAFTS_ACTOR);
  const { result, seq } = await tc.db.transaction(async (tx) => {
    // A lease handed in by another pipeline (the send job's) is checked in this mailbox's
    // workspace, the job's own.
    await checkLease(
      tx,
      tc.lease && {
        ...tc.lease,
        organizationId: tc.lease.organizationId ?? trustedScope(tc.mailbox.organizationId),
      },
      true,
    );
    const value = await fn(tx, changes);
    const seqs = await changes.flush(tx);
    return { result: value, seq: seqs.at(-1) };
  });
  if (seq) tc.notify?.(tc.mailbox.organizationId, seq);
  return result;
}

/** A stored `provider_ref` when it is a complete ref of its provider, else null. */
export function parseDraftRef(value: unknown): ProviderDraftRef | null {
  if (typeof value !== 'object' || value === null) return null;
  const fields = value as Record<string, unknown>;
  const present = (...names: string[]) =>
    names.every((name) => typeof fields[name] === 'string' && fields[name] !== '');
  const complete =
    (fields.provider === 'gmail' && present('draftId', 'messageId')) ||
    (fields.provider === 'microsoft' && present('id', 'changeKey')) ||
    (fields.provider === 'imap' && present('folder', 'uidValidity', 'uid', 'rfcMessageId'));
  return complete ? (value as ProviderDraftRef) : null;
}

/** The provider draft id a ref names (Gmail draft ID, Graph immutable ID, IMAP Message-ID). */
export function refKey(ref: ProviderDraftRef): string {
  if (ref.provider === 'gmail') return ref.draftId;
  if (ref.provider === 'microsoft') return ref.id;
  return ref.rfcMessageId;
}

/**
 * The provider message holding the draft now (Gmail message ID; Graph: the item; IMAP: the
 * Drafts-folder identity of its Message-ID, `<id>#draft`).
 */
export function refMessageId(ref: ProviderDraftRef): string {
  if (ref.provider === 'gmail') return ref.messageId;
  if (ref.provider === 'microsoft') return ref.id;
  return draftMessageId(ref.rfcMessageId);
}

/** Message ids to remember for linking: Gmail keeps each version's message id until it goes. */
function rememberedIds(row: Pick<DraftRow, 'providerMessageIds'> | null, ref: ProviderDraftRef) {
  if (ref.provider !== 'gmail') return [];
  const ids = [...(row?.providerMessageIds ?? [])];
  if (!ids.includes(ref.messageId)) ids.push(ref.messageId);
  return ids.slice(-20);
}

/** Columns that link a row to a provider draft. */
export function linkColumns(
  row: Pick<DraftRow, 'providerMessageIds'> | null,
  ref: ProviderDraftRef,
  version: string,
) {
  return {
    providerDraftId: refKey(ref),
    providerRef: ref,
    providerVersion: version,
    providerMessageIds: rememberedIds(row, ref),
  };
}

const UNLINKED = {
  providerDraftId: null,
  providerRef: null,
  providerVersion: null,
  providerMessageIds: [] as string[],
  pushedRevision: null,
  pushedAt: null,
  saveStartedAt: null,
  saveRevision: null,
};

/**
 * The provider copy is verifiably gone. Returns what happened: `deleted` (row removed),
 * `kept` (unpushed edits: local only now), `skipped` (gone, discarded rows deleted, or the send
 * pipeline owns it).
 */
export async function applyDeletion(
  tc: TransitionContext,
  draftId: Id<'drf'>,
  expectedKey: string,
  { forSend = false }: { forSend?: boolean } = {},
): Promise<'deleted' | 'kept' | 'skipped'> {
  return transition(tc, async (tx, changes) => {
    const row = await lockMailboxDraft(tx, tc.mailbox, draftId);
    // Re-linked meanwhile (a new provider draft): this verification is stale.
    if (!row || row.providerDraftId !== expectedKey) return 'skipped';
    if (row.discardedAt !== null) {
      await tx.delete(drafts).where(draftScope(row).where(drafts, eq(drafts.id, row.id)));
      return 'skipped';
    }
    if (forSend && row.state === 'sending') {
      // The send pipeline's claimed draft lost its provider copy before anything was sent: it
      // goes out as a new provider draft (unlinked here; the send saves it again).
      await tx
        .update(drafts)
        .set(UNLINKED)
        .where(draftScope(row).where(drafts, eq(drafts.id, row.id)));
      return 'kept';
    }
    if (!isEditable(row)) return 'skipped';
    if (!hasUnpushedEdits(row)) {
      await tx.delete(drafts).where(draftScope(row).where(drafts, eq(drafts.id, row.id)));
      await bufferDraftDelete(tx, changes, row, row.revision + 1);
      return 'deleted';
    }
    const [kept] = await tx
      .update(drafts)
      .set({
        ...UNLINKED,
        providerSync: 'local_only',
        notice: 'deleted_at_provider',
        revision: row.revision + 1,
        updatedAt: new Date(tc.now()),
      })
      .where(draftScope(row).where(drafts, eq(drafts.id, row.id)))
      .returning();
    await bufferDraft(tx, changes, kept!);
    return 'kept';
  });
}

/** Metadata of a provider version, from its synced message. */
export function metadataOf(message: MessageRow) {
  return {
    fromAddress: message.addresses.from ?? null,
    addresses: {
      to: message.addresses.to ?? [],
      cc: message.addresses.cc ?? [],
      bcc: message.addresses.bcc ?? [],
    },
    subject: message.subject,
    snippet: message.snippet,
    inReplyTo: message.inReplyTo,
    references: message.references,
  };
}

/**
 * The provider holds `version` (with `ref`) of a linked draft, which we did not push. `message`
 * is that version's synced message (null when not synced yet: the replacement waits for sync,
 * a second draft takes the local metadata until its content loads).
 */
export async function applyProviderEdit(
  tc: TransitionContext,
  draftId: Id<'drf'>,
  ref: ProviderDraftRef,
  version: string,
  message: MessageRow | null,
): Promise<'replaced' | 'copied' | 'skipped'> {
  return transition(tc, async (tx, changes) => {
    const row = await lockMailboxDraft(tx, tc.mailbox, draftId);
    if (!row || row.discardedAt !== null || !isEditable(row)) return 'skipped';
    if (row.providerDraftId !== refKey(ref) || row.providerVersion === version) return 'skipped';
    if (!hasUnpushedEdits(row)) {
      if (!message) return 'skipped';
      // The provider's version replaces ours: its body (which carries any quote and signature)
      // loads on open; until then the row shows its metadata.
      await tx
        .delete(draftAttachments)
        .where(draftScope(row).where(draftAttachments, eq(draftAttachments.draftId, row.id)));
      const [replaced] = await tx
        .update(drafts)
        .set({
          ...metadataOf(message),
          fromAddress: message.addresses.from ?? row.fromAddress,
          bodyDoc: null,
          bodyHtml: '',
          bodyText: '',
          quoteMailboxId: null,
          quoteProviderMessageId: null,
          quoteProviderThreadId: null,
          quoteMode: null,
          signatureId: null,
          ...linkColumns(row, ref, version),
          pushedRevision: row.revision + 1,
          pushedAt: null,
          saveStartedAt: null,
          saveRevision: null,
          providerSync: 'synced',
          notice: null,
          noticeCode: null,
          editedRevision: row.revision + 1,
          revision: row.revision + 1,
          updatedAt: new Date(tc.now()),
        })
        .where(draftScope(row).where(drafts, eq(drafts.id, row.id)))
        .returning();
      await bufferDraft(tx, changes, replaced!);
      return 'replaced';
    }
    await splitSecondDraft(tx, tc, changes, row, ref, version, message);
    return 'copied';
  });
}

/**
 * Unlinks `row` (it keeps its text, gets a new Message-ID and pushes as a new provider draft)
 * and adopts the provider draft as a second row with `notice: provider_copy`.
 */
async function splitSecondDraft(
  tx: Transaction,
  tc: TransitionContext,
  changes: ChangeBuffer,
  row: DraftRow,
  ref: ProviderDraftRef,
  version: string,
  message: MessageRow | null,
): Promise<void> {
  const now = tc.now();
  const from = row.fromAddress?.email ?? tc.mailbox.address;
  const [local] = await tx
    .update(drafts)
    .set({
      ...UNLINKED,
      rfcMessageId: newRfcMessageId(from, tc.mailbox.address, now),
      providerSync: keepsProviderDrafts(tc.mailbox) ? 'pending' : 'local_only',
      revision: row.revision + 1,
      updatedAt: new Date(now),
    })
    .where(draftScope(row).where(drafts, eq(drafts.id, row.id)))
    .returning();
  await bufferDraft(tx, changes, local!);
  const meta = message
    ? metadataOf(message)
    : {
        fromAddress: row.fromAddress,
        addresses: row.addresses,
        subject: row.subject,
        snippet: row.snippet,
        inReplyTo: row.inReplyTo,
        references: row.references,
      };
  const [copy] = await tx
    .insert(drafts)
    .values(
      draftScope(row).values({
        id: newId('drf'),
        userId: row.userId,
        mailboxId: row.mailboxId,
        kind: row.kind,
        aliasId: row.aliasId,
        ...meta,
        fromAddress: meta.fromAddress ?? row.fromAddress,
        parentMailboxId: row.parentMailboxId,
        parentProviderMessageId: row.parentProviderMessageId,
        parentProviderThreadId: row.parentProviderThreadId,
        rfcMessageId: message?.rfcMessageId ?? row.rfcMessageId,
        createdBy: 'provider',
        ...linkColumns(null, ref, version),
        revision: 1,
        editedRevision: 1,
        pushedRevision: 1,
        pushedAt: null,
        providerSync: 'synced',
        notice: 'provider_copy',
        createdAt: new Date(now),
        updatedAt: new Date(now),
      }),
    )
    .returning();
  await bufferDraft(tx, changes, copy!);
}

/**
 * A push was refused because the provider draft changed since we read it (Graph 412): apply the
 * second-draft rule against the provider's current state (`null`: it is gone). With `forSend`
 * (the send pipeline's claimed `sending` draft) the rule always splits: the user sends what they
 * saw, and the provider's version is kept as a copy (`notice: provider_copy`).
 */
export async function applyPushConflict(
  tc: TransitionContext,
  draftId: Id<'drf'>,
  current: { ref: ProviderDraftRef; version: string } | null,
  message: MessageRow | null,
  { forSend = false }: { forSend?: boolean } = {},
): Promise<'copied' | 'kept' | 'deleted' | 'skipped'> {
  const [row] = await tc.db
    .select({ providerDraftId: drafts.providerDraftId })
    .from(drafts)
    .where(draftScope(tc.mailbox).where(drafts, eq(drafts.id, draftId)));
  if (!row?.providerDraftId) return 'skipped';
  if (!current) return applyDeletion(tc, draftId, row.providerDraftId, { forSend });
  return transition(tc, async (tx, changes) => {
    const locked = await lockMailboxDraft(tx, tc.mailbox, draftId);
    if (!locked || locked.discardedAt !== null) return 'skipped';
    if (!isEditable(locked) && !(forSend && locked.state === 'sending')) return 'skipped';
    if (locked.providerDraftId !== refKey(current.ref)) return 'skipped';
    await splitSecondDraft(tx, tc, changes, locked, current.ref, current.version, message);
    return 'copied';
  });
}

/**
 * Links a provider draft that carries the row's Message-ID (a create whose receipt was lost).
 * Its content is an unknown revision, so the row re-pushes (`pushed_revision` null).
 */
export async function linkOrphan(
  tc: TransitionContext,
  draftId: Id<'drf'>,
  ref: ProviderDraftRef,
  version: string,
): Promise<boolean> {
  return transition(tc, async (tx, changes) => {
    const row = await lockMailboxDraft(tx, tc.mailbox, draftId);
    if (!row || row.providerDraftId !== null) return false;
    const [linked] = await tx
      .update(drafts)
      .set({
        ...linkColumns(row, ref, version),
        pushedRevision: null,
        saveStartedAt: null,
        saveRevision: null,
        ...(row.discardedAt === null && isEditable(row) && keepsProviderDrafts(tc.mailbox)
          ? { providerSync: 'pending' as const }
          : {}),
      })
      .where(draftScope(row).where(drafts, eq(drafts.id, row.id)))
      .returning();
    if (linked!.providerSync !== row.providerSync && row.discardedAt === null) {
      const [bumped] = await tx
        .update(drafts)
        .set({ revision: row.revision + 1, updatedAt: new Date(tc.now()) })
        .where(draftScope(row).where(drafts, eq(drafts.id, row.id)))
        .returning();
      await bufferDraft(tx, changes, bumped!);
    }
    return true;
  });
}

/** Adopts a provider draft made elsewhere as a row; false when it was linked meanwhile. */
export async function adoptDraft(
  tc: TransitionContext,
  message: MessageRow,
  ref: ProviderDraftRef,
  version: string,
): Promise<Id<'drf'> | null> {
  const userId = tc.mailbox.ownerUserId;
  if (!userId) return null;
  const aliases = await mailboxAliases(tc.db, tc.mailbox);
  return transition(tc, async (tx, changes) => {
    const [linked] = await tx
      .select({ id: drafts.id })
      .from(drafts)
      .where(
        draftScope(tc.mailbox).where(
          drafts,
          eq(drafts.mailboxId, tc.mailbox.id),
          eq(drafts.providerDraftId, refKey(ref)),
        ),
      );
    if (linked) return null;
    // A reply when its In-Reply-To names a message of this mailbox.
    const [parent] = message.inReplyTo
      ? await tx
          .select({
            providerMessageId: messages.providerMessageId,
            providerThreadId: messages.providerThreadId,
          })
          .from(messages)
          .where(
            draftScope(tc.mailbox).where(
              messages,
              eq(messages.mailboxId, tc.mailbox.id),
              eq(messages.rfcMessageId, message.inReplyTo),
              eq(messages.draft, false),
            ),
          )
          .limit(1)
      : [];
    const fromEmail = message.addresses.from?.email.toLowerCase();
    const alias = fromEmail ? aliases.find((row) => row.address.toLowerCase() === fromEmail) : null;
    const now = tc.now();
    const meta = metadataOf(message);
    const [row] = await tx
      .insert(drafts)
      .values(
        draftScope(tc.mailbox).values({
          id: newId('drf'),
          userId,
          mailboxId: tc.mailbox.id,
          kind: parent ? 'reply' : 'new',
          aliasId: alias?.id ?? null,
          ...meta,
          fromAddress: meta.fromAddress ?? { email: tc.mailbox.address },
          ...(parent
            ? {
                parentMailboxId: tc.mailbox.id,
                parentProviderMessageId: parent.providerMessageId,
                parentProviderThreadId: parent.providerThreadId,
              }
            : {}),
          rfcMessageId:
            message.rfcMessageId ??
            newRfcMessageId(meta.fromAddress?.email ?? tc.mailbox.address, tc.mailbox.address, now),
          createdBy: 'provider',
          ...linkColumns(null, ref, version),
          revision: 1,
          editedRevision: 1,
          pushedRevision: 1,
          pushedAt: null,
          providerSync: 'synced',
          createdAt: new Date(now),
          updatedAt: new Date(now),
        }),
      )
      .onConflictDoNothing()
      .returning();
    if (!row) return null;
    await bufferDraft(tx, changes, row);
    return row.id;
  });
}

/** Rows of the mailbox carrying `rfcMessageId` as their Message-ID (or sent one), any state. */
export async function rowsByMessageId(
  db: Database,
  mailbox: MailboxRow,
  rfcMessageId: string,
): Promise<DraftRow[]> {
  return db
    .select()
    .from(drafts)
    .where(
      draftScope(mailbox).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        or(eq(drafts.rfcMessageId, rfcMessageId), eq(drafts.sentRfcMessageId, rfcMessageId)),
      ),
    );
}
