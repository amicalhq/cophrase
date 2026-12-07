// SPDX-License-Identifier: AGPL-3.0-only

// Draft row helpers shared by the commands, the push job, sync linking and the send pipeline:
// the revision rules, feed changes, push scheduling (the `mail.drafts:<mailboxId>` job and its
// payload hints) and the conditions the conflict rules test.
//
// Revisions. `revision` is the feed row's revision; `pushed_revision` is the revision whose
// content the provider holds. A draft has unpushed edits iff `pushed_revision` is null or lower
// than `revision`. Every revision bump that does not change content (the push bookkeeping, a
// send state change) carries `pushed_revision` along when it was equal (`bumpRevision`), so a
// bookkeeping change never reads as an edit.
//
// `edited_revision` is the revision of the last content change: a save conflicts only when its
// `expectedRevision` is below it, so bookkeeping bumps never fork the composer's text.
//
// Save markers. Every provider save commits `save_started_at` (kept when an earlier save's
// outcome is still unknown) and `save_revision` before the call. While a marker is
// outstanding (younger than `SAVE_GRACE_MS`), a new provider version carrying the draft's
// Message-ID and made after it is our own lost receipt, never an edit made elsewhere. With no
// provider draft yet, an outstanding marker means a create may have landed: the next save
// first looks for it by Message-ID (`findOrphan`).
//
// `provider_draft_id` set, `pushed_at` null and no unpushed edits: the row holds the provider's
// metadata but not yet its body and attachments (an adopted draft, or a local draft replaced by
// an edit made elsewhere). They load on open (`loadProviderContent`).
import type { Draft } from '@cophrase/contracts';
import {
  enqueueJob,
  jobs,
  type Executor,
  type Transaction,
  organizationScope,
  trustedScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { ChangeBuffer } from '../change-buffer.ts';
import { draftFeedRows } from '../entities.ts';
import { ENTITY, type DraftRow } from '../mappers.ts';
import { drafts, threads } from '../schema.ts';
import { DRAFTS_JOB, lockKeyedJob } from '../sync/schedule.ts';
import { delegatedMailboxIds, extraThreadScopes } from '../access-hooks.ts';

export type { DraftRow };

/** Change-log actor for the push job, sync linking and adoption. */
export const DRAFTS_ACTOR = 'system:mail-drafts';

/** A push waits this long after the last save (debounce). */
export const PUSH_DEBOUNCE_MS = 10_000;
/** While editing, a draft is pushed at most this often. */
export const PUSH_MIN_INTERVAL_MS = 30_000;
/**
 * Drafts whose raw message would exceed this push only on close (`push: 'now'`) and before
 * send: each Gmail update re-uploads the whole message (resumable above 5 MB).
 */
export const LARGE_DRAFT_BYTES = 5 * 1024 * 1024;
/** Most draft ids one job payload list keeps; beyond it the job falls back to a full pass. */
export const MAX_HINTS = 500;

/** States a push or a provider-side change may touch. Past them the send pipeline owns the draft. */
export const EDITABLE_STATES = ['editing', 'failed'] as const;

export function isEditable(row: Pick<DraftRow, 'state'>): boolean {
  return (EDITABLE_STATES as readonly string[]).includes(row.state);
}

/** The local row has edits the provider copy lacks. */
export function hasUnpushedEdits(row: Pick<DraftRow, 'pushedRevision' | 'revision'>): boolean {
  return row.pushedRevision === null || row.pushedRevision < row.revision;
}

/** The row holds the provider's metadata only; body and attachments load on open. */
export function providerContentPending(
  row: Pick<DraftRow, 'providerDraftId' | 'pushedAt' | 'pushedRevision' | 'revision'>,
): boolean {
  return row.providerDraftId !== null && row.pushedAt === null && !hasUnpushedEdits(row);
}

/**
 * How long an unconfirmed provider save may still land (a dead run's request in flight); its
 * marker counts for this long.
 */
export const SAVE_GRACE_MS = 15 * 60_000;
/**
 * Clock skew allowed between our marker and the provider's timestamps. Small: an edit made
 * elsewhere just before our save started must not pass as ours.
 */
export const SAVE_SKEW_MS = 5_000;
/** A discarded draft whose create may have landed is kept this long while we look for it. */
export const ORPHAN_SEARCH_MS = 60 * 60_000;

/** A create was attempted without a stored receipt: find the provider draft before creating. */
export function createMayHaveLanded(
  row: Pick<DraftRow, 'providerDraftId' | 'saveStartedAt'>,
): boolean {
  return row.providerDraftId === null && row.saveStartedAt !== null;
}

/** A provider save whose outcome is unknown may still land (its marker is younger than grace). */
export function outstandingSave(row: Pick<DraftRow, 'saveStartedAt'>, now: number): boolean {
  return row.saveStartedAt !== null && now - row.saveStartedAt.getTime() < SAVE_GRACE_MS;
}

/**
 * Whether a provider version we did not record is our own lost save: a save is outstanding,
 * the version was made after it started and carries the draft's Message-ID.
 */
export function isOwnLateVersion(
  row: Pick<DraftRow, 'saveStartedAt' | 'rfcMessageId'>,
  version: { at: Date | null; rfcMessageId: string | null },
  now: number,
): boolean {
  if (!outstandingSave(row, now) || !version.at) return false;
  if (version.rfcMessageId && version.rfcMessageId !== row.rfcMessageId) return false;
  return version.at.getTime() >= row.saveStartedAt!.getTime() - SAVE_SKEW_MS;
}

/**
 * SET fragments for a revision bump that changes no content: `pushed_revision` follows when the
 * provider held the current revision. The send pipeline uses it for state changes too.
 */
export function bumpRevision(at?: Date) {
  return {
    revision: sql`${drafts.revision} + 1`,
    pushedRevision: sql`case when ${drafts.pushedRevision} = ${drafts.revision}
      then ${drafts.revision} + 1 else ${drafts.pushedRevision} end`,
    updatedAt: at ?? sql`now()`,
  };
}

/** Whether the mailbox keeps provider drafts (`capabilities.draftSync`, absent means local). */
export function keepsProviderDrafts(mailbox: { capabilities: { draftSync?: string } }): boolean {
  return mailbox.capabilities.draftSync === 'provider';
}

/** The snippet of a plain-text body: whitespace collapsed, at most 200 characters. */
export function snippetOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** The draft's own row, locked, scoped by organization (and author when given). */
export async function lockDraft(
  tx: Transaction,
  scope: { organizationId: ScopeOrganizationId; userId?: Id<'usr'>; mailboxId?: Id<'mbx'> },
  draftId: Id<'drf'>,
): Promise<DraftRow | undefined> {
  const [row] = await tx
    .select()
    .from(drafts)
    .where(
      organizationScope(scope.organizationId).where(
        drafts,
        eq(drafts.id, draftId),
        scope.userId ? eq(drafts.userId, scope.userId) : undefined,
        scope.mailboxId ? eq(drafts.mailboxId, scope.mailboxId) : undefined,
      ),
    )
    .for('update');
  return row;
}

/**
 * The draft's row in this mailbox, locked: what the drafts job and the send pipeline use. A
 * draft moved to another mailbox meanwhile (`move.ts`) reads as gone, so a provider save that
 * was in flight for the old mailbox never stores its ref on the moved row.
 */
export function lockMailboxDraft(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  draftId: Id<'drf'>,
): Promise<DraftRow | undefined> {
  return lockDraft(
    tx,
    { organizationId: trustedScope(mailbox.organizationId), mailboxId: mailbox.id },
    draftId,
  );
}

/** Feed row of one draft, as a change. */
export async function draftChange(
  db: Executor,
  row: DraftRow,
): Promise<{
  scopeType: 'user';
  scopeId: string;
  entity: string;
  entityId: string;
  op: 'upsert';
  revision: number;
  data: Draft;
}> {
  const [data] = await draftFeedRows(db, trustedScope(row.organizationId), [row]);
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: ENTITY.draft,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: data!,
  };
}

/** Records the draft's feed row (upsert) in a job's change buffer. */
export async function bufferDraft(tx: Executor, changes: ChangeBuffer, row: DraftRow) {
  const change = await draftChange(tx, row);
  changes.push(change);
  for (const copy of await draftMirrors(tx, row, change)) changes.push(copy);
}

/**
 * A reply draft on a delegated mailbox: its feed changes are also written to the mailbox's scope,
 * so everyone who reads the mailbox sees it live. On a thread granted to others, to the thread's
 * extra scopes. Nothing for other drafts.
 */
export async function draftMirrors<C extends { scopeType: string; scopeId: string }>(
  db: Executor,
  row: Pick<DraftRow, 'organizationId' | 'mailboxId' | 'parentProviderThreadId'>,
  change: C,
): Promise<(Omit<C, 'scopeType' | 'scopeId'> & { scopeType: 'mailbox'; scopeId: string })[]> {
  // New mail that isn't on a thread stays its author's.
  if (!row.parentProviderThreadId) return [];
  const delegated = await delegatedMailboxIds(db, row.organizationId, [row.mailboxId]);
  if (delegated.has(row.mailboxId))
    return [{ ...change, scopeType: 'mailbox', scopeId: row.mailboxId }];
  // A thread granted out of a mailbox that isn't delegated: the thread's extra scopes.
  const [thread] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(
      organizationScope(trustedScope(row.organizationId)).where(
        threads,
        eq(threads.mailboxId, row.mailboxId),
        eq(threads.providerThreadId, row.parentProviderThreadId),
      ),
    );
  if (!thread) return [];
  const scopes = await extraThreadScopes(db, row.organizationId, [thread.id]);
  return (scopes.get(thread.id) ?? []).map((scope) => ({
    ...change,
    scopeType: scope.type as 'mailbox',
    scopeId: scope.id,
  }));
}

/** Records the draft's removal from the feed. */
export async function bufferDraftDelete(
  db: Executor,
  changes: ChangeBuffer,
  row: DraftRow,
  revision: number,
) {
  const change = {
    scopeType: 'user' as const,
    scopeId: row.userId,
    entity: ENTITY.draft,
    entityId: row.id,
    op: 'delete' as const,
    revision,
  };
  changes.push(change);
  for (const copy of await draftMirrors(db, row, change)) changes.push(copy);
}

/** When a pending draft is due for a debounced push. */
export function pushDueAt(row: Pick<DraftRow, 'updatedAt' | 'pushedAt'>): Date {
  const debounced = row.updatedAt.getTime() + PUSH_DEBOUNCE_MS;
  const capped = row.pushedAt ? row.pushedAt.getTime() + PUSH_MIN_INTERVAL_MS : 0;
  return new Date(Math.max(debounced, capped));
}

// ---------------------------------------------------------------------------------------------
// The push job and its payload hints

/**
 * Hints a `mail.drafts:<mailboxId>` job carries (merged into the queued job):
 * - `now`: drafts to push at once in the priority lane (the composer closed), large ones too;
 * - `verify`: linked drafts sync saw removed or changed: ask the provider (`getDraft`);
 * - `reconcile`: sync stored draft messages no row links: link, adopt or ignore them;
 * - `verifyAll`: more drafts to verify than a payload keeps: verify every linked draft.
 * Without the 'now' cap a list never loses an id: an overflowing `verify` becomes `verifyAll`;
 * an overflowing `now` only delays those drafts to their debounced time.
 */
export interface DraftsJobPayload {
  mailboxId: Id<'mbx'>;
  now?: Id<'drf'>[];
  verify?: Id<'drf'>[];
  reconcile?: boolean;
  verifyAll?: boolean;
}

export interface DraftsJobHints {
  runAt?: Date;
  now?: readonly Id<'drf'>[];
  verify?: readonly Id<'drf'>[];
  reconcile?: boolean;
  verifyAll?: boolean;
}

function mergeIds(a: unknown, b: readonly string[] | undefined): string[] {
  const base = Array.isArray(a) ? (a as string[]) : [];
  return [...new Set([...base, ...(b ?? [])])];
}

/** The payload a queued job carries for these merged hints. */
function payloadOf(
  mailboxId: Id<'mbx'>,
  current: Record<string, unknown>,
  hints: DraftsJobHints,
): Record<string, unknown> {
  const now = mergeIds(current.now, hints.now).slice(0, MAX_HINTS);
  const verify = mergeIds(current.verify, hints.verify);
  const verifyAll =
    current.verifyAll === true || hints.verifyAll === true || verify.length > MAX_HINTS;
  return {
    mailboxId,
    ...(now.length > 0 ? { now } : {}),
    ...(!verifyAll && verify.length > 0 ? { verify } : {}),
    ...(verifyAll ? { verifyAll: true } : {}),
    ...(current.reconcile === true || hints.reconcile ? { reconcile: true } : {}),
  };
}

/** Reads a job payload leniently (unknown fields and bad values are ignored). */
export function draftsPayload(value: unknown): DraftsJobPayload {
  const raw = (value ?? {}) as Record<string, unknown>;
  const mailboxId = raw.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('drafts job without a mailbox id');
  }
  const ids = (list: unknown) =>
    Array.isArray(list)
      ? (list.filter((id) => typeof id === 'string' && id.startsWith('drf_')) as Id<'drf'>[])
      : undefined;
  return {
    mailboxId: mailboxId as Id<'mbx'>,
    ...(ids(raw.now)?.length ? { now: ids(raw.now)! } : {}),
    ...(ids(raw.verify)?.length ? { verify: ids(raw.verify)! } : {}),
    ...(raw.reconcile === true ? { reconcile: true } : {}),
    ...(raw.verifyAll === true ? { verifyAll: true } : {}),
  };
}

/**
 * Makes sure a queued drafts job exists for the mailbox, due no later than `runAt` (default
 * now), carrying the hints. Under the same locks as `ensureKeyedJobTx` (`lockKeyedJob`), so it composes
 * with the scheduler's self-healing. A running job is left alone and a queued one is added
 * beside it: the running one may already have read the rows the hints are about.
 */
/**
 * A draft's workspace: drafts and their mailboxes act in their own (a draft or mailbox read for
 * the caller in the request's workspace, or the drafts job's own mailbox).
 */
export function draftScope(row: { organizationId: Id<'org'> }) {
  return organizationScope(trustedScope(row.organizationId));
}

export async function ensureDraftsJobTx(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  hints: DraftsJobHints = {},
): Promise<void> {
  const runAt = hints.runAt ?? new Date();
  const scope = draftScope(mailbox);
  await lockKeyedJob(tx, mailbox.organizationId, DRAFTS_JOB, mailbox.id);
  const [queued] = await tx
    .select({ id: jobs.id, runAt: jobs.runAt, payload: jobs.payload })
    .from(jobs)
    .where(
      scope.where(
        jobs,
        eq(jobs.kind, DRAFTS_JOB),
        sql`${jobs.payload}->>'mailboxId' = ${mailbox.id}`,
        eq(jobs.status, 'queued'),
      ),
    )
    .limit(1);
  if (queued) {
    const current = (queued.payload ?? {}) as Record<string, unknown>;
    const payload = payloadOf(mailbox.id, current, hints);
    const changed = JSON.stringify(payload) !== JSON.stringify(current);
    const earlier = queued.runAt.getTime() > runAt.getTime();
    if (changed || earlier) {
      await tx
        .update(jobs)
        .set({
          ...(changed ? { payload } : {}),
          ...(earlier ? { runAt } : {}),
          updatedAt: sql`now()`,
        })
        .where(scope.where(jobs, eq(jobs.id, queued.id)));
    }
    return;
  }
  await enqueueJob(tx, {
    kind: DRAFTS_JOB,
    payload: payloadOf(mailbox.id, {}, hints),
    organizationId: mailbox.organizationId,
    runAt,
    maxAttempts: 20,
  });
}

/** Rows of `ids` in the mailbox (any state), scoped by organization. */
export async function draftsByIds(
  db: Executor,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  ids: readonly Id<'drf'>[],
): Promise<DraftRow[]> {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(drafts)
    .where(
      draftScope(mailbox).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        inArray(drafts.id, [...ids]),
      ),
    );
}

/** Live (not discarded) drafts of the author, for the send pipeline and tests. */
export function liveDraft(organizationId: Id<'org'>, userId: Id<'usr'>, draftId: Id<'drf'>) {
  return and(
    eq(drafts.id, draftId),
    eq(drafts.organizationId, organizationId),
    eq(drafts.userId, userId),
    isNull(drafts.discardedAt),
  );
}
