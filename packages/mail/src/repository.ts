// SPDX-License-Identifier: AGPL-3.0-only

// The write API the sync engine uses to map provider data onto mail tables.
//
// Every function takes the caller's transaction and processes one small batch (keep batches
// near 100 messages so a write transaction stays around 50 ms on PGlite). Each call ends by
// appending the batch's `thread`, `label` and `mailbox` changes with scope `mailbox`. Calls
// are idempotent: replaying the same provider data changes nothing and emits nothing.
//
// The reconciler is a merge, per attribute: provider data overwrites a message's `unread` only
// while `unread_provider_state` is not `pending` (likewise `starred`), and adds or removes only
// `synced` memberships. An attribute is pending exactly while a write-back op targets it
// (src/writeback/outbox.ts), so the user's queued change wins over provider data, and our own
// echo is swallowed; settle re-reads the provider afterwards.
//
// Mailbox rows are locked `for no key update` only (sync's write guard, status changes), so
// inserts that reference a mailbox (write-back ops, from inside a command holding message
// locks) never wait on them.
//
// Lock order (every writer, to avoid deadlocks): messages (by id) → message_labels →
// writeback_ops → threads (by id) → thread_states → the write-back `seq` advisory lock →
// labels → the change log. The reconciler updates label counts before thread_states, but only
// for threads whose rows it already holds, so it never waits on a thread state a holder of a
// later lock in this order could be holding.
import { organizationScope, scopedValues } from '@cophrase/db';
import {
  MAILBOX_SERVICES,
  type MailboxCapabilities,
  type MailboxService,
} from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId, Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type {
  ProviderAttachment,
  ProviderBody,
  ProviderFolder,
  ProviderMessage,
} from '@cophrase/mail-providers';
import { isDraftCopyId } from '@cophrase/mail-providers/imap';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import { createMirrorsForMailbox } from './mirrors/toggle.ts';
import { ChangeBuffer, SYNC_ACTOR, stableJson } from './change-buffer.ts';
import type { ServicesChangeReason, ServicesHook } from './linking/services.ts';
import { ENTITY, toMailbox, type LabelRow } from './mappers.ts';
import {
  attachments,
  labels,
  mailboxes,
  messageBodies,
  messageLabels,
  messages,
  syncStates,
  threadLabels,
  threads,
  type MailboxProviderConfig,
  type MailboxStatusValue,
  type MessageAddresses,
  type SyncStatus,
} from './schema.ts';
import { pushLabel, recomputeThreads, recountLabels, rowsOf } from './threads.ts';
import { canAuthenticate, decisionApplies, fromAuthenticated, trustFor } from './auth-results.ts';
import { onInboxEntry } from './triage/thread-state.ts';

export { recomputeThreads, recountLabels } from './threads.ts';
export { ChangeBuffer, SYNC_ACTOR } from './change-buffer.ts';

/** Identifies the mailbox a batch belongs to. */
export interface MailboxRef {
  id: Id<'mbx'>;
  /**
   * The mailbox's workspace: every repository query on it stays there. A ref comes from the
   * request's workspace (a mailbox read for the caller) or from a sync job's own mailbox.
   */
  organizationId: ScopeOrganizationId;
}

export interface RepositoryOptions {
  /** Change-log actor; defaults to `system:mail-sync`. */
  actor?: string;
}

/** Suggested batch size for message upserts (one transaction each). */
export const DEFAULT_BATCH_SIZE = 100;

/**
 * Largest batch one repository call accepts, so a write transaction stays near the embedded
 * runtime's ~50 ms budget. Split larger inputs with `chunk` or `inBatches`.
 */
export const MAX_BATCH_SIZE = 100;

function assertBatch(items: { length: number }, what: string): void {
  if (items.length > MAX_BATCH_SIZE) {
    throw new RangeError(
      `${what}: batch of ${items.length} exceeds ${MAX_BATCH_SIZE}; split it with chunk()`,
    );
  }
}

/** Splits `items` into chunks of `size`. */
export function chunk<T>(items: readonly T[], size = DEFAULT_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/** Runs `fn` once per chunk, each in its own transaction. */
export async function inBatches<T, R>(
  db: Database,
  items: readonly T[],
  fn: (tx: Transaction, batch: T[]) => Promise<R>,
  size = DEFAULT_BATCH_SIZE,
): Promise<R[]> {
  const results: R[] = [];
  for (const batch of chunk(items, size)) results.push(await db.transaction((tx) => fn(tx, batch)));
  return results;
}

// ---------------------------------------------------------------------------------------
// Mailboxes and sync state

export interface CreateMailboxInput {
  id?: Id<'mbx'>;
  /** The workspace the mailbox is linked in (the caller's). */
  organizationId: ScopeOrganizationId;
  ownerUserId: Id<'usr'>;
  provider: 'gmail' | 'microsoft' | 'imap';
  address: string;
  /** The provider's stable account id, where known. */
  providerAccountId?: string | null;
  displayName?: string | null;
  status?: MailboxStatusValue;
  capabilities: MailboxCapabilities;
  /** Default `['mail']`. */
  services?: MailboxService[];
  authMethod: 'oauth' | 'password' | 'app_password';
  credentialBroker?: string;
  oauthClientId?: string | null;
  credentialRef?: string | null;
  providerConfig?: MailboxProviderConfig;
  /** Lookback start; defaults to 365 days ago. */
  syncTargetSince?: Date;
}

/** Inserts a user-owned mailbox and its mailbox-level sync state; emits a `mailbox` upsert. */
export async function createMailbox(
  tx: Transaction,
  input: CreateMailboxInput,
  options: RepositoryOptions = {},
): Promise<Id<'mbx'>> {
  const id = input.id ?? newId('mbx');
  await tx.insert(mailboxes).values(
    organizationScope(input.organizationId).values({
      id,
      ownerType: 'user',
      ownerUserId: input.ownerUserId,
      provider: input.provider,
      address: input.address,
      providerAccountId: input.providerAccountId ?? null,
      displayName: input.displayName ?? null,
      status: input.status ?? 'connecting',
      capabilities: input.capabilities,
      ...(input.services ? { services: input.services } : {}),
      authMethod: input.authMethod,
      credentialBroker: input.credentialBroker ?? 'self',
      oauthClientId: input.oauthClientId ?? null,
      credentialRef: input.credentialRef ?? null,
      providerConfig: input.providerConfig ?? {},
      ...(input.syncTargetSince ? { syncTargetSince: input.syncTargetSince } : {}),
      revision: 0,
    }),
  );
  await tx
    .insert(syncStates)
    .values(organizationScope(input.organizationId).values({ mailboxId: id, resource: 'mail' }))
    .onConflictDoNothing();
  // Mirrored app labels reach a Gmail mailbox linked after the toggle (src/mirrors/).
  await createMirrorsForMailbox(tx, {
    id,
    organizationId: input.organizationId,
    provider: input.provider,
    ownerType: 'user',
    ownerUserId: input.ownerUserId,
  });
  const changes = new ChangeBuffer(input.organizationId, options.actor ?? SYNC_ACTOR);
  await bumpMailbox(tx, changes, id);
  await changes.flush(tx);
  return id;
}

/** Increments the mailbox revision and records a `mailbox` upsert with its sync progress. */
export async function bumpMailbox(
  tx: Transaction,
  changes: ChangeBuffer,
  mailboxId: Id<'mbx'>,
  patch: PgUpdateSetSource<typeof mailboxes> = {},
): Promise<void> {
  // Entering `reconnect_required` starts its purge period; leaving it ends the period and its
  // notices.
  const reconnect =
    patch.status === undefined
      ? {}
      : patch.status === 'reconnect_required'
        ? { reconnectRequiredSince: sql`coalesce(${mailboxes.reconnectRequiredSince}, now())` }
        : { reconnectRequiredSince: null, reconnectNoticeAt: null, purgeNoticeAt: null };
  const [row] = await tx
    .update(mailboxes)
    .set({
      ...patch,
      ...reconnect,
      revision: sql`${mailboxes.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(organizationScope(changes.organizationId).where(mailboxes, eq(mailboxes.id, mailboxId)))
    .returning();
  if (!row) return;
  const state = await mailboxSyncState(tx, {
    id: mailboxId,
    organizationId: changes.organizationId,
  });
  changes.push({
    scopeType: 'mailbox',
    scopeId: mailboxId,
    entity: ENTITY.mailbox,
    entityId: mailboxId,
    op: 'upsert',
    revision: row.revision,
    data: toMailbox(row, state),
  });
}

/** The mailbox-level sync state (resource `mail`, no folder). */
export async function mailboxSyncState(db: Executor, mailbox: MailboxRef) {
  const [state] = await db
    .select()
    .from(syncStates)
    .where(
      organizationScope(mailbox.organizationId).where(
        syncStates,
        and(
          eq(syncStates.mailboxId, mailbox.id),
          eq(syncStates.resource, 'mail'),
          isNull(syncStates.folderId),
        ),
      ),
    );
  return state;
}

export async function setMailboxStatus(
  tx: Transaction,
  mailbox: MailboxRef,
  status: MailboxStatusValue,
  options: RepositoryOptions = {},
): Promise<void> {
  const changes = new ChangeBuffer(mailbox.organizationId, options.actor);
  await bumpMailbox(tx, changes, mailbox.id, { status });
  await changes.flush(tx);
}

/**
 * Sets a mailbox's services (`mail` always kept, order normalized to `MAILBOX_SERVICES`), bumps
 * the mailbox entity and calls the services hook in the same transaction. There is one services
 * hook, the linking one (`LinkingOptions.onServicesChanged`, wrapped in `isolateServicesHook`
 * by hosts): callers pass it here so every services change reaches the calendar module the
 * same way. Whether the grant allows `calendar` is the caller's check. Returns the services now
 * stored, or null for an unknown mailbox; an unchanged set writes nothing and calls no hook.
 */
export async function setMailboxServices(
  tx: Transaction,
  mailbox: MailboxRef,
  services: readonly MailboxService[],
  options: RepositoryOptions & {
    onServicesChanged?: ServicesHook | undefined;
    /** Default `user`. */
    reason?: ServicesChangeReason;
  } = {},
): Promise<MailboxService[] | null> {
  const [row] = await tx
    .select({ services: mailboxes.services })
    .from(mailboxes)
    .where(organizationScope(mailbox.organizationId).where(mailboxes, eq(mailboxes.id, mailbox.id)))
    .for('update');
  if (!row) return null;
  const wanted = new Set<MailboxService>([...services, 'mail']);
  const after = MAILBOX_SERVICES.filter((service) => wanted.has(service));
  const before = MAILBOX_SERVICES.filter((service) => row.services.includes(service));
  if (before.length === after.length && before.every((service, i) => service === after[i])) {
    return after;
  }
  const changes = new ChangeBuffer(mailbox.organizationId, options.actor);
  await bumpMailbox(tx, changes, mailbox.id, { services: after });
  await changes.flush(tx);
  await options.onServicesChanged?.(tx, {
    mailbox,
    before,
    after,
    reason: options.reason ?? 'user',
  });
  return after;
}

export interface SyncStateKey {
  resource?: 'mail' | 'calendar';
  /** A folder label for per-folder cursors (Graph delta, IMAP); null for the mailbox. */
  folderId?: Id<'lbl'> | null;
}

export interface SyncStatePatch {
  cursor?: string | null;
  uidvalidity?: string | null;
  uidnext?: number | null;
  highestModseq?: string | null;
  metadataSince?: Date | null;
  bodiesSince?: Date | null;
  metadataComplete?: boolean;
  bodiesComplete?: boolean;
  backfillState?: unknown;
  status?: SyncStatus;
  errorCode?: string | null;
  lastSyncedAt?: Date | null;
  nextAttemptAt?: Date | null;
  failureCount?: number;
}

export async function getSyncState(db: Executor, mailbox: MailboxRef, key: SyncStateKey = {}) {
  const folderId = key.folderId ?? null;
  const [state] = await db
    .select()
    .from(syncStates)
    .where(
      organizationScope(mailbox.organizationId).where(
        syncStates,
        and(
          eq(syncStates.mailboxId, mailbox.id),
          eq(syncStates.resource, key.resource ?? 'mail'),
          folderId ? eq(syncStates.folderId, folderId) : isNull(syncStates.folderId),
        ),
      ),
    );
  return state;
}

/** Fields of the mailbox-level state that the `mailbox` entity reports as sync progress. */
const PROGRESS_FIELDS = ['metadataSince', 'bodiesSince', 'errorCode', 'lastSyncedAt'] as const;

/**
 * Creates or updates a sync state. A change to the mailbox-level row's coverage windows,
 * error or last sync time emits a `mailbox` upsert (sync progress travels on `mailbox`).
 */
export async function saveSyncState(
  tx: Transaction,
  mailbox: MailboxRef,
  key: SyncStateKey,
  patch: SyncStatePatch,
  options: RepositoryOptions = {},
) {
  const resource = key.resource ?? 'mail';
  const folderId = key.folderId ?? null;
  const before = await getSyncState(tx, mailbox, { resource, folderId });
  const values = { ...patch, updatedAt: sql`now()` } as Record<string, unknown>;
  let row: typeof syncStates.$inferSelect | undefined;
  if (before) {
    [row] = await tx
      .update(syncStates)
      .set(values)
      .where(
        organizationScope(mailbox.organizationId).where(syncStates, eq(syncStates.id, before.id)),
      )
      .returning();
  } else {
    [row] = await tx
      .insert(syncStates)
      .values(
        organizationScope(mailbox.organizationId).values({
          ...(patch as Partial<typeof syncStates.$inferInsert>),
          mailboxId: mailbox.id,
          resource,
          folderId,
        }),
      )
      .returning();
  }
  if (!row) throw new Error('sync state write returned no row');
  const saved = row;
  if (resource === 'mail' && folderId === null) {
    const moved = PROGRESS_FIELDS.some((field) => {
      if (!(field in patch)) return false;
      const was = before?.[field] ?? null;
      const now = saved[field] ?? null;
      return (
        (was instanceof Date ? was.getTime() : was) !== (now instanceof Date ? now.getTime() : now)
      );
    });
    if (moved || !before) {
      const changes = new ChangeBuffer(mailbox.organizationId, options.actor);
      await bumpMailbox(tx, changes, mailbox.id);
      await changes.flush(tx);
    }
  }
  return saved;
}

/** Sets the mailbox's coverage windows (search coverage and sync progress). */
export function updateCoverage(
  tx: Transaction,
  mailbox: MailboxRef,
  coverage: Pick<
    SyncStatePatch,
    'metadataSince' | 'bodiesSince' | 'metadataComplete' | 'bodiesComplete'
  >,
  options: RepositoryOptions = {},
) {
  return saveSyncState(tx, mailbox, {}, coverage, options);
}

// ---------------------------------------------------------------------------------------
// Folders and labels

export interface UpsertFoldersResult {
  /** Provider ID → label id for every folder in the input. */
  labelIds: Map<string, Id<'lbl'>>;
  /** IMAP folders whose UIDVALIDITY differs from the stored one: reset them. */
  uidValidityChanged: Id<'lbl'>[];
  /**
   * Labels whose system role changed (e.g. a folder became Trash): their threads' views and
   * `in_all` moved. Call `recomputeLabelThreads` for each until it is done.
   */
  systemChanged: Id<'lbl'>[];
}

type FolderValues = Pick<
  typeof labels.$inferInsert,
  'name' | 'type' | 'systemId' | 'isFolder' | 'parentId' | 'color'
>;

/**
 * Inserts or updates provider labels/folders (idempotent). Parents are resolved by provider
 * ID among the input and existing labels; new rows are inserted before any row is moved under
 * them. A system role (inbox, trash, ...) belongs to one label per mailbox: the label already
 * holding it, else the first in the input, keeps it; later claimants become user folders.
 * UIDVALIDITY is set only on new folders; a change is reported, never applied silently.
 */
export async function upsertFolders(
  tx: Transaction,
  mailbox: MailboxRef,
  folders: readonly ProviderFolder[],
  options: RepositoryOptions = {},
): Promise<UpsertFoldersResult> {
  const result: UpsertFoldersResult = {
    labelIds: new Map(),
    uidValidityChanged: [],
    systemChanged: [],
  };
  // The last occurrence of a provider ID wins.
  const input = [...new Map(folders.map((folder) => [folder.providerId, folder])).values()];
  if (input.length === 0) return result;
  const changes = new ChangeBuffer(mailbox.organizationId, options.actor);
  const existing = await tx
    .select()
    .from(labels)
    .where(
      organizationScope(mailbox.organizationId).where(labels, eq(labels.mailboxId, mailbox.id)),
    )
    .for('update');
  const byProviderId = new Map(existing.map((row) => [row.providerId!, row]));
  for (const folder of input) {
    result.labelIds.set(folder.providerId, byProviderId.get(folder.providerId)?.id ?? newId('lbl'));
  }
  const parentOf = (folder: ProviderFolder): Id<'lbl'> | null => {
    if (!folder.parentProviderId || folder.parentProviderId === folder.providerId) return null;
    return (
      result.labelIds.get(folder.parentProviderId) ??
      byProviderId.get(folder.parentProviderId)?.id ??
      null
    );
  };

  // System roles: existing holders not re-described in this call keep theirs, then the input
  // in order; duplicates are demoted to user folders.
  const holders = new Map<string, string>();
  const described = new Set(input.map((folder) => folder.providerId));
  for (const row of existing) {
    if (row.systemId && !described.has(row.providerId!)) holders.set(row.systemId, row.providerId!);
  }
  for (const folder of input) {
    if (folder.systemId && !holders.has(folder.systemId)) {
      holders.set(folder.systemId, folder.providerId);
    }
  }
  const valuesOf = (folder: ProviderFolder): FolderValues => {
    const keepsRole = folder.systemId ? holders.get(folder.systemId) === folder.providerId : false;
    return {
      name: folder.name,
      type: folder.systemId && !keepsRole ? 'user' : folder.type,
      systemId: keepsRole ? folder.systemId : null,
      isFolder: folder.isFolder,
      parentId: parentOf(folder),
      color: folder.color ?? null,
    };
  };

  const inserts: (typeof labels.$inferInsert)[] = [];
  const parentsAfterInsert: { id: Id<'lbl'>; parentId: Id<'lbl'> }[] = [];
  const updates: { row: LabelRow; next: Partial<FolderValues>; setUidValidity: string | null }[] =
    [];
  for (const folder of input) {
    const id = result.labelIds.get(folder.providerId)!;
    const row = byProviderId.get(folder.providerId);
    const next = valuesOf(folder);
    if (!row) {
      // Inserted without a parent first: the parent may be another new row of this call.
      inserts.push({
        id,
        organizationId: mailbox.organizationId,
        ownerType: 'mailbox',
        ownerId: mailbox.id,
        mailboxId: mailbox.id,
        source: 'provider',
        providerId: folder.providerId,
        uidvalidity: folder.uidValidity ?? null,
        revision: 1,
        ...next,
        parentId: null,
      });
      if (next.parentId) parentsAfterInsert.push({ id, parentId: next.parentId });
      continue;
    }
    if (folder.uidValidity && row.uidvalidity && folder.uidValidity !== row.uidvalidity) {
      result.uidValidityChanged.push(row.id);
    }
    const same =
      row.name === next.name &&
      row.type === next.type &&
      row.systemId === next.systemId &&
      row.isFolder === next.isFolder &&
      row.parentId === next.parentId &&
      row.color === next.color;
    const setUidValidity = folder.uidValidity && !row.uidvalidity ? folder.uidValidity : null;
    if (same && !setUidValidity) continue;
    updates.push({ row, next: same ? {} : next, setUidValidity });
    if (!same && row.systemId !== next.systemId) result.systemChanged.push(row.id);
  }

  // 1. Release system roles that move, so the per-mailbox unique index holds at every step.
  const releasing = updates
    .filter(({ row }) => row.systemId !== null && result.systemChanged.includes(row.id))
    .map(({ row }) => row.id);
  if (releasing.length > 0) {
    await tx
      .update(labels)
      .set({ systemId: null })
      .where(
        organizationScope(mailbox.organizationId).where(labels, inArray(labels.id, releasing)),
      );
  }
  // 2. New rows (parentless), then their parents.
  const touched = new Map<string, LabelRow>();
  if (inserts.length > 0) {
    for (const row of await tx
      .insert(labels)
      .values(scopedValues(organizationScope(mailbox.organizationId), inserts))
      .returning())
      touched.set(row.id, row);
  }
  for (const { id, parentId } of parentsAfterInsert) {
    const [row] = await tx
      .update(labels)
      .set({ parentId })
      .where(organizationScope(mailbox.organizationId).where(labels, eq(labels.id, id)))
      .returning();
    touched.set(id, row!);
  }
  // 3. Existing rows.
  for (const { row, next, setUidValidity } of updates) {
    const changed = Object.keys(next).length > 0;
    const [updated] = await tx
      .update(labels)
      .set({
        ...next,
        ...(setUidValidity ? { uidvalidity: setUidValidity } : {}),
        revision: changed ? row.revision + 1 : row.revision,
        updatedAt: sql`now()`,
      })
      .where(organizationScope(mailbox.organizationId).where(labels, eq(labels.id, row.id)))
      .returning();
    if (changed) touched.set(row.id, updated!);
  }
  for (const row of touched.values()) pushLabel(changes, row);
  if (result.systemChanged.length > 0) {
    // View rows follow at once; thread summaries (`in_all`) via recomputeLabelThreads.
    await tx.execute(sql`
      update mail.thread_labels tl set system_id = l.system_id
      from ${labels} l where l.id = tl.label_id and l.id in (${sql.join(
        result.systemChanged.map((id) => sql`${id}`),
        sql`, `,
      )})`);
  }
  await changes.flush(tx);
  return result;
}

/** Label ids of provider folders by provider ID (unknown IDs are absent). */
export async function labelIdsByProviderId(
  db: Executor,
  mailbox: MailboxRef,
  providerIds: readonly string[],
): Promise<Map<string, Id<'lbl'>>> {
  if (providerIds.length === 0) return new Map();
  const rows = await db
    .select({ id: labels.id, providerId: labels.providerId })
    .from(labels)
    .where(
      organizationScope(mailbox.organizationId).where(
        labels,
        and(
          eq(labels.mailboxId, mailbox.id),
          inArray(labels.providerId, [...new Set(providerIds)]),
        ),
      ),
    );
  return new Map(rows.map((row) => [row.providerId!, row.id]));
}

/**
 * Deletes provider folders. Their memberships go with them; affected threads are recomputed.
 * For a large folder, empty it first with `clearFolderMemberships` in batches.
 */
export async function removeFolders(
  tx: Transaction,
  mailboxRef: MailboxRef,
  providerIds: readonly string[],
  options: RepositoryOptions = {},
): Promise<Id<'lbl'>[]> {
  const ids = [...(await labelIdsByProviderId(tx, mailboxRef, providerIds)).values()];
  if (ids.length === 0) return [];
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  const affected = await threadIdsForLabels(tx, ids, MAX_BATCH_SIZE + 1);
  if (affected.length > MAX_BATCH_SIZE) {
    throw new RangeError(
      'removeFolders: the folders still hold mail; empty them with clearFolderMemberships first',
    );
  }
  const removed = await tx
    .delete(labels)
    .where(organizationScope(mailboxRef.organizationId).where(labels, inArray(labels.id, ids)))
    .returning();
  for (const row of removed) {
    changes.push({
      scopeType: 'mailbox',
      scopeId: mailboxRef.id,
      entity: ENTITY.label,
      entityId: row.id,
      op: 'delete',
      revision: row.revision + 1,
    });
  }
  await recomputeThreads(tx, changes, affected);
  await changes.flush(tx);
  return ids;
}

async function threadIdsForLabels(
  tx: Transaction,
  labelIds: Id<'lbl'>[],
  limit: number,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ threadId: messages.threadId })
    .from(messageLabels)
    .innerJoin(messages, eq(messages.id, messageLabels.messageId))
    .where(inArray(messageLabels.labelId, labelIds))
    .limit(limit);
  return rows.map((row) => row.threadId).filter((id): id is Id<'thr'> => id !== null);
}

/**
 * Removes up to `limit` synced memberships of one folder (UIDVALIDITY reset, or emptying a
 * folder before removal) and recomputes their threads. Call until `done`.
 */
export async function clearFolderMemberships(
  tx: Transaction,
  mailboxRef: MailboxRef,
  labelId: Id<'lbl'>,
  options: RepositoryOptions & { limit?: number } = {},
): Promise<{ removed: number; done: boolean }> {
  const limit = options.limit ?? DEFAULT_BATCH_SIZE;
  const batch = await tx
    .select({ messageId: messageLabels.messageId, threadId: messages.threadId })
    .from(messageLabels)
    .innerJoin(messages, eq(messages.id, messageLabels.messageId))
    .where(and(eq(messageLabels.labelId, labelId), eq(messageLabels.providerState, 'synced')))
    .limit(limit);
  if (batch.length === 0) return { removed: 0, done: true };
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  await tx.delete(messageLabels).where(
    and(
      eq(messageLabels.labelId, labelId),
      inArray(
        messageLabels.messageId,
        batch.map((row) => row.messageId),
      ),
    ),
  );
  await recomputeThreads(
    tx,
    changes,
    batch.map((row) => row.threadId).filter((id): id is Id<'thr'> => id !== null),
  );
  await changes.flush(tx);
  return { removed: batch.length, done: batch.length < limit };
}

/** Stores a folder's new UIDVALIDITY (after `clearFolderMemberships` emptied it). */
export async function setFolderUidValidity(
  tx: Transaction,
  mailbox: MailboxRef,
  labelId: Id<'lbl'>,
  uidvalidity: string,
): Promise<void> {
  await tx
    .update(labels)
    .set({ uidvalidity, updatedAt: sql`now()` })
    .where(organizationScope(mailbox.organizationId).where(labels, eq(labels.id, labelId)));
}

// ---------------------------------------------------------------------------------------
// Messages

export interface UpsertMessagesOptions extends RepositoryOptions {
  /** The batch was fetched outside the coverage window (provider search, old history). */
  outsideWindow?: boolean;
  /**
   * `replace` (default): `message.attachments` is the full list. `keep`: the provider data
   * came without attachment info (metadata-only listing); stored attachments stay.
   */
  attachments?: 'replace' | 'keep';
  /**
   * Folder providers (Graph, IMAP) are authoritative only for the folders a call covered:
   * synced memberships are removed only in these labels. Omitted: the placements are the
   * message's complete set (Gmail labels).
   */
  coveredFolders?: readonly Id<'lbl'>[];
  /**
   * The batch came from an incremental change feed (not a backfill or reconcile listing): new
   * Inbox mail in it is an arrival (sets the check-in hold).
   */
  incremental?: boolean;
}

export interface UpsertMessagesResult {
  /** Provider message ID → message id. */
  messageIds: Map<string, Id<'msg'>>;
  inserted: number;
  updated: number;
  /** Placements naming folders that are not stored yet (refresh folders, then retry). */
  unknownFolders: string[];
  threadsChanged: Id<'thr'>[];
  /** Messages this batch stored for the first time (sender ingest: screener, notifications). */
  insertedIds: Set<Id<'msg'>>;
}

function normalizeContentId(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/^<|>$/g, '');
  return trimmed === '' ? null : trimmed;
}

function searchText(...values: (string | null | undefined)[]): string {
  return values
    .filter((value): value is string => Boolean(value))
    .join(' ')
    .toLowerCase();
}

function addressesOf(message: ProviderMessage): MessageAddresses {
  return {
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    replyTo: message.replyTo,
  };
}

function hasRealAttachments(list: readonly ProviderAttachment[]): boolean {
  return list.some((attachment) => !attachment.inline);
}

/**
 * Upserts one batch of messages with their placements and attachments, then recomputes the
 * affected threads. Placements are merged (only `synced` memberships are added or removed);
 * flags are overwritten only while the message's flags are `synced`. A soft-deleted message
 * that reappears is revived.
 */
/**
 * Records that a message's From is authenticated by our own aligned-DKIM check (own-dkim.ts),
 * for a mailbox whose receiver nobody vouches for, and recomputes its thread (whose
 * `lastSenderAuthenticated` may follow). A no-op when it already is.
 */
export async function markFromAuthenticated(
  tx: Transaction,
  changes: ChangeBuffer,
  messageId: Id<'msg'>,
): Promise<void> {
  const [updated] = await tx
    .update(messages)
    .set({
      fromAuthenticated: true,
      revision: sql`${messages.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      organizationScope(changes.organizationId).where(
        messages,
        eq(messages.id, messageId),
        sql`${messages.fromAuthenticated} is distinct from true`,
      ),
    )
    .returning({ threadId: messages.threadId });
  if (updated?.threadId) await recomputeThreads(tx, changes, [updated.threadId]);
}

export async function upsertMessages(
  tx: Transaction,
  mailboxRef: MailboxRef,
  batch: readonly ProviderMessage[],
  options: UpsertMessagesOptions = {},
): Promise<UpsertMessagesResult> {
  const result: UpsertMessagesResult = {
    messageIds: new Map(),
    inserted: 0,
    updated: 0,
    unknownFolders: [],
    threadsChanged: [],
    insertedIds: new Set(),
  };
  // The last occurrence of a provider ID in a batch wins.
  const incoming = [
    ...new Map(batch.map((message) => [message.providerMessageId, message])).values(),
  ];
  if (incoming.length === 0) return result;
  assertBatch(incoming, 'upsertMessages');
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  const outsideWindow = options.outsideWindow ?? false;
  const replaceAttachments = (options.attachments ?? 'replace') === 'replace';

  // Folders.
  const folderIds = await labelIdsByProviderId(
    tx,
    mailboxRef,
    incoming.flatMap((message) =>
      message.placements.map((placement) => placement.folderProviderId),
    ),
  );
  const unknown = new Set<string>();
  for (const message of incoming) {
    for (const placement of message.placements) {
      if (!folderIds.has(placement.folderProviderId)) unknown.add(placement.folderProviderId);
    }
  }
  result.unknownFolders = [...unknown];

  // Threads by provider thread ID.
  const threadKeys = [...new Set(incoming.map((message) => message.providerThreadId))];
  const earliest = new Map<string, Date>();
  for (const message of incoming) {
    const seen = earliest.get(message.providerThreadId);
    if (!seen || message.internalDate < seen)
      earliest.set(message.providerThreadId, message.internalDate);
  }
  await tx.execute(sql`
    insert into mail.threads (id, organization_id, mailbox_id, provider_thread_id, last_message_at)
    values ${sql.join(
      threadKeys.map(
        (key) =>
          sql`(${newId('thr')}, ${mailboxRef.organizationId}, ${mailboxRef.id}, ${key}, ${earliest.get(key)!.toISOString()}::timestamptz)`,
      ),
      sql`, `,
    )}
    on conflict (mailbox_id, provider_thread_id) do nothing`);
  const threadRows = await tx.execute<{ id: Id<'thr'>; provider_thread_id: string }>(sql`
    select id, provider_thread_id from mail.threads
    where mailbox_id = ${mailboxRef.id} and provider_thread_id in (${sql.join(
      threadKeys.map((key) => sql`${key}`),
      sql`, `,
    )})`);
  const threadIdByKey = new Map(
    rowsOf<{ id: Id<'thr'>; provider_thread_id: string }>(threadRows).map((row) => [
      row.provider_thread_id,
      row.id,
    ]),
  );

  // Existing messages, locked against concurrent local changes to flags and memberships.
  const existing = await tx
    .select()
    .from(messages)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        messages,
        and(
          eq(messages.mailboxId, mailboxRef.id),
          inArray(
            messages.providerMessageId,
            incoming.map((message) => message.providerMessageId),
          ),
        ),
      ),
    )
    .orderBy(messages.id)
    .for('update');
  const existingByProviderId = new Map(existing.map((row) => [row.providerMessageId, row]));

  // Whether each From is authenticated, judged from the receiver's header (null: no headers).
  const [box] = await tx
    .select({ provider: mailboxes.provider, providerConfig: mailboxes.providerConfig })
    .from(mailboxes)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        mailboxes,
        eq(mailboxes.id, mailboxRef.id),
      ),
    );
  if (!box) throw new Error('upsertMessages: unknown mailbox');
  // The configured trust, the same one ingest and the sender commands read.
  const trust = trustFor(box);
  const authenticatedOf = (message: ProviderMessage): boolean | null =>
    message.capturedHeaders
      ? fromAuthenticated(message.capturedHeaders, message.from?.email, trust)
      : null;

  const draftUids =
    box.provider === 'imap' ? await storedDraftUids(tx, existing) : new Map<string, number>();

  const affectedThreads = new Set<string>();
  const inserts: (typeof messages.$inferInsert)[] = [];
  let liveDelta = 0;
  const changedForSearch: Id<'msg'>[] = [];
  const outdatedBodies: Id<'msg'>[] = [];
  for (const message of incoming) {
    const threadId = threadIdByKey.get(message.providerThreadId)!;
    const row = existingByProviderId.get(message.providerMessageId);
    const addresses = addressesOf(message);
    const fields = {
      threadId,
      providerThreadId: message.providerThreadId,
      rfcMessageId: message.rfcMessageId,
      inReplyTo: message.inReplyTo,
      references: message.references,
      addresses,
      // The address also split into words, so `carol` finds `carol@corp.example` in full text.
      searchFrom: searchText(
        message.from?.name,
        message.from?.email,
        message.from?.email.replace(/[@._+-]+/g, ' '),
      ),
      searchTo: searchText(
        ...[...message.to, ...message.cc, ...message.bcc].flatMap((address) => [
          address.name,
          address.email,
        ]),
      ),
      subject: message.subject,
      snippet: message.snippet,
      internalDate: message.internalDate,
      draft: message.draft,
      size: message.sizeEstimate,
      providerVersion: message.providerVersion,
    };
    if (!row) {
      const id = newId('msg');
      result.messageIds.set(message.providerMessageId, id);
      inserts.push({
        id,
        organizationId: mailboxRef.organizationId,
        mailboxId: mailboxRef.id,
        providerMessageId: message.providerMessageId,
        ...fields,
        unread: message.unread,
        starred: message.starred,
        hasAttachments:
          message.attachmentCoverage === 'unread' || hasRealAttachments(message.attachments),
        outsideWindow,
        fromAuthenticated: authenticatedOf(message),
        calendarMethod: message.calendarMethod ?? null,
        revision: 1,
      });
      affectedThreads.add(threadId);
      liveDelta += 1;
      continue;
    }
    result.messageIds.set(message.providerMessageId, row.id);
    const next = {
      ...fields,
      // A pending flag keeps the local value (the user's change, not yet at the provider).
      unread: row.unreadProviderState === 'pending' ? row.unread : message.unread,
      starred: row.starredProviderState === 'pending' ? row.starred : message.starred,
      hasAttachments:
        replaceAttachments && message.attachmentCoverage !== 'unread'
          ? hasRealAttachments(message.attachments)
          : row.hasAttachments,
      outsideWindow: row.outsideWindow && outsideWindow,
      // Without headers in this fetch the stored judgement stays. So does a `true` in a mailbox
      // whose receiver nobody trusts: the headers can never give one there, so it came from our
      // own DKIM check of the message (`markFromAuthenticated`), which its headers cannot undo.
      fromAuthenticated:
        message.capturedHeaders && !(row.fromAuthenticated === true && !canAuthenticate(trust))
          ? authenticatedOf(message)
          : row.fromAuthenticated,
      // An adapter that does not capture invitations (undefined) keeps the stored method.
      calendarMethod:
        message.calendarMethod === undefined ? row.calendarMethod : message.calendarMethod,
    };
    const outdated = draftContentChanged(box.provider, row, message, draftUids);
    if (outdated) outdatedBodies.push(row.id);
    const differs =
      outdated ||
      row.deletedAt !== null ||
      row.threadId !== next.threadId ||
      row.providerThreadId !== next.providerThreadId ||
      row.rfcMessageId !== next.rfcMessageId ||
      row.inReplyTo !== next.inReplyTo ||
      JSON.stringify(row.references) !== JSON.stringify(next.references) ||
      stableJson(row.addresses) !== stableJson(next.addresses) ||
      row.subject !== next.subject ||
      row.snippet !== next.snippet ||
      row.internalDate.getTime() !== next.internalDate.getTime() ||
      row.unread !== next.unread ||
      row.starred !== next.starred ||
      row.draft !== next.draft ||
      row.hasAttachments !== next.hasAttachments ||
      row.size !== next.size ||
      row.providerVersion !== next.providerVersion ||
      row.outsideWindow !== next.outsideWindow ||
      row.fromAuthenticated !== next.fromAuthenticated ||
      row.calendarMethod !== next.calendarMethod;
    if (!differs) continue;
    if (row.deletedAt !== null) liveDelta += 1;
    if (row.subject !== next.subject || row.searchFrom !== next.searchFrom)
      changedForSearch.push(row.id);
    await tx
      .update(messages)
      .set({ ...next, deletedAt: null, revision: row.revision + 1, updatedAt: sql`now()` })
      .where(organizationScope(mailboxRef.organizationId).where(messages, eq(messages.id, row.id)));
    result.updated += 1;
    affectedThreads.add(threadId);
    if (row.threadId && row.threadId !== threadId) affectedThreads.add(row.threadId);
  }
  if (inserts.length > 0) {
    await tx
      .insert(messages)
      .values(scopedValues(organizationScope(mailboxRef.organizationId), inserts));
    result.inserted = inserts.length;
  }
  if (outdatedBodies.length > 0) {
    await tx
      .delete(messageBodies)
      .where(
        organizationScope(mailboxRef.organizationId).where(
          messageBodies,
          inArray(messageBodies.messageId, outdatedBodies),
        ),
      );
  }
  if (changedForSearch.length > 0) {
    await tx.execute(sql`
      update mail.message_bodies b set search_subject = m.subject, search_from = m.search_from,
        updated_at = now()
      from mail.messages m
      where m.id = b.message_id and b.message_id in (${sql.join(
        changedForSearch.map((id) => sql`${id}`),
        sql`, `,
      )})`);
  }

  // Memberships.
  const placements = incoming.map((message) => ({
    messageId: result.messageIds.get(message.providerMessageId)!,
    threadId: threadIdByKey.get(message.providerThreadId)!,
    placements: message.placements
      .filter((placement) => folderIds.has(placement.folderProviderId))
      .map((placement) => ({
        labelId: folderIds.get(placement.folderProviderId)!,
        uid: placement.uid === undefined ? null : Number(placement.uid),
      })),
  }));
  const merged = await mergePlacements(tx, mailboxRef, placements, options.coveredFolders);
  for (const threadId of merged.changed) affectedThreads.add(threadId);

  if (replaceAttachments) await replaceAttachmentRows(tx, mailboxRef, incoming, result.messageIds);

  if (liveDelta !== 0) {
    await bumpMailbox(tx, changes, mailboxRef.id, {
      messageCount: sql`${mailboxes.messageCount} + ${liveDelta}`,
    });
  }
  const recomputed = await recomputeThreads(tx, changes, affectedThreads);
  result.threadsChanged = [...recomputed.updated, ...recomputed.deleted];
  const arrived = new Set<Id<'msg'>>(inserts.map((row) => row.id!));
  result.insertedIds = arrived;
  await onInboxEntry(tx, changes, mailboxRef, {
    threads: new Set(merged.inboxed.keys()),
    // New mail (not a membership re-added on a message we had) is an arrival for the hold.
    arrivals: options.incremental
      ? incoming
          .filter((message) => {
            const id = result.messageIds.get(message.providerMessageId)!;
            const threadId = threadIdByKey.get(message.providerThreadId)!;
            return arrived.has(id) && !message.draft && merged.inboxed.get(threadId)?.has(id);
          })
          .map((message) => ({
            threadId: threadIdByKey.get(message.providerThreadId)!,
            from: message.from?.email ?? null,
            vipTrusted: decisionApplies(authenticatedOf(message), trust),
          }))
      : [],
  });
  await changes.flush(tx);
  return result;
}

interface PlacementSet {
  messageId: Id<'msg'>;
  threadId: Id<'thr'>;
  placements: { labelId: Id<'lbl'>; uid: number | null }[];
}

interface MergeResult {
  /** Threads whose memberships changed. */
  changed: Set<string>;
  /** Messages (by thread) that gained a synced Inbox membership: the provider put them there. */
  inboxed: Map<string, Set<Id<'msg'>>>;
}

/** The mailbox's Inbox label id, if it has one. */
async function inboxLabelId(tx: Transaction, mailbox: MailboxRef): Promise<Id<'lbl'> | null> {
  const [row] = await tx
    .select({ id: labels.id })
    .from(labels)
    .where(
      organizationScope(mailbox.organizationId).where(
        labels,
        and(eq(labels.mailboxId, mailbox.id), eq(labels.systemId, 'inbox')),
      ),
    );
  return row?.id ?? null;
}

/**
 * Merges provider placements into memberships; returns threads whose membership changed. Only
 * provider labels and folders take part: app-label memberships (user, filter and AI labels) are
 * local and never removed because the provider does not list them.
 */
async function mergePlacements(
  tx: Transaction,
  mailboxRef: MailboxRef,
  sets: readonly PlacementSet[],
  coveredFolders?: readonly Id<'lbl'>[],
): Promise<MergeResult> {
  const covered = coveredFolders ? new Set<string>(coveredFolders) : undefined;
  const changed = new Set<string>();
  const inboxed = new Map<string, Set<Id<'msg'>>>();
  if (sets.length === 0) return { changed, inboxed };
  const inbox = await inboxLabelId(tx, mailboxRef);
  const current = (
    await tx
      .select({ membership: messageLabels })
      .from(messageLabels)
      .innerJoin(labels, eq(labels.id, messageLabels.labelId))
      .where(
        organizationScope(mailboxRef.organizationId).where(
          labels,
          eq(messageLabels.mailboxId, mailboxRef.id),
          eq(labels.source, 'provider'),
          inArray(
            messageLabels.messageId,
            sets.map((set) => set.messageId),
          ),
        ),
      )
  ).map((row) => row.membership);
  const byMessage = new Map<string, Map<string, typeof messageLabels.$inferSelect>>();
  for (const row of current) {
    const own =
      byMessage.get(row.messageId) ?? new Map<string, typeof messageLabels.$inferSelect>();
    own.set(row.labelId, row);
    byMessage.set(row.messageId, own);
  }
  const deletes: { messageId: Id<'msg'>; labelId: Id<'lbl'> }[] = [];
  const inserts: (typeof messageLabels.$inferInsert)[] = [];
  for (const set of sets) {
    const own =
      byMessage.get(set.messageId) ?? new Map<string, typeof messageLabels.$inferSelect>();
    const wanted = new Map(set.placements.map((placement) => [placement.labelId, placement]));
    for (const [labelId, row] of own) {
      if (
        !wanted.has(labelId as Id<'lbl'>) &&
        row.providerState === 'synced' &&
        (!covered || covered.has(labelId))
      ) {
        deletes.push({ messageId: set.messageId, labelId: labelId as Id<'lbl'> });
        changed.add(set.threadId);
      }
    }
    for (const [labelId, placement] of wanted) {
      const row = own.get(labelId);
      if (!row) {
        inserts.push({
          messageId: set.messageId,
          labelId,
          mailboxId: mailboxRef.id,
          uid: placement.uid,
          providerState: 'synced',
        });
        changed.add(set.threadId);
        if (labelId === inbox) {
          const own = inboxed.get(set.threadId) ?? new Set<Id<'msg'>>();
          own.add(set.messageId);
          inboxed.set(set.threadId, own);
        }
      } else if (placement.uid !== null && row.uid !== placement.uid) {
        await tx
          .update(messageLabels)
          .set({ uid: placement.uid, updatedAt: sql`now()` })
          .where(
            and(eq(messageLabels.messageId, set.messageId), eq(messageLabels.labelId, labelId)),
          );
      }
    }
  }
  if (deletes.length > 0) {
    await tx.execute(sql`
      delete from mail.message_labels where (message_id, label_id) in (${sql.join(
        deletes.map((entry) => sql`(${entry.messageId}, ${entry.labelId})`),
        sql`, `,
      )})`);
  }
  if (inserts.length > 0) await tx.insert(messageLabels).values(inserts).onConflictDoNothing();
  return { changed, inboxed };
}

/** The UID each stored IMAP Drafts copy of `rows` is placed at (its version). */
async function storedDraftUids(
  tx: Transaction,
  rows: readonly (typeof messages.$inferSelect)[],
): Promise<Map<string, number>> {
  const copies = rows.filter((row) => isDraftCopyId(row.providerMessageId));
  if (copies.length === 0) return new Map();
  const placed = await tx
    .select({ messageId: messageLabels.messageId, uid: messageLabels.uid })
    .from(messageLabels)
    .where(
      inArray(
        messageLabels.messageId,
        copies.map((row) => row.id),
      ),
    );
  return new Map(
    placed.flatMap((row) => (row.uid === null ? [] : [[row.messageId, row.uid] as const])),
  );
}

/**
 * Whether a stored draft message now holds another version of the draft, so its stored body
 * belongs to an older one. Graph (a `changeKey`) and IMAP (a new UID in Drafts) keep one identity
 * across a draft's versions; a Gmail version is a message of its own and never changes. Mail that
 * is not a draft is immutable: its provider version moves with flags and never touches the body.
 */
function draftContentChanged(
  provider: string,
  row: typeof messages.$inferSelect,
  message: ProviderMessage,
  draftUids: ReadonlyMap<string, number>,
): boolean {
  if (provider === 'microsoft') {
    return (row.draft || message.draft) && row.providerVersion !== message.providerVersion;
  }
  if (provider !== 'imap' || !isDraftCopyId(row.providerMessageId)) return false;
  const stored = draftUids.get(row.id);
  const uid = message.placements[0]?.uid;
  return stored !== undefined && uid !== undefined && stored !== Number(uid);
}

type AttachmentList = Pick<
  ProviderMessage,
  'providerMessageId' | 'attachments' | 'attachmentCoverage'
>;

async function replaceAttachmentRows(
  tx: Transaction,
  mailboxRef: MailboxRef,
  incoming: readonly AttachmentList[],
  messageIds: Map<string, Id<'msg'>>,
): Promise<void> {
  // A message whose list could not be read keeps what is stored.
  const listed = incoming.filter((message) => message.attachmentCoverage !== 'unread');
  if (listed.length === 0) return;
  const idOf = (message: AttachmentList) => messageIds.get(message.providerMessageId)!;
  const ids = listed.map(idOf);
  const keepInline = new Set(
    listed.filter((message) => message.attachmentCoverage === 'files').map(idOf),
  );
  const current = await tx
    .select({
      id: attachments.id,
      messageId: attachments.messageId,
      providerRef: attachments.providerRef,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
      contentId: attachments.contentId,
      inline: attachments.inline,
    })
    .from(attachments)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        attachments,
        inArray(attachments.messageId, ids),
      ),
    );
  const byKey = new Map(current.map((row) => [`${row.messageId}\u0000${row.providerRef}`, row]));
  const keep = new Set<string>();
  const inserts: (typeof attachments.$inferInsert)[] = [];
  for (const message of listed) {
    const messageId = idOf(message);
    const seen = new Set<string>();
    for (const attachment of message.attachments) {
      if (seen.has(attachment.providerRef)) continue;
      seen.add(attachment.providerRef);
      const key = `${messageId}\u0000${attachment.providerRef}`;
      const row = byKey.get(key);
      const fields = {
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: Math.max(0, Math.trunc(attachment.size)),
        contentId: normalizeContentId(attachment.contentId),
        inline: attachment.inline,
      };
      if (!row) {
        inserts.push({
          organizationId: mailboxRef.organizationId,
          mailboxId: mailboxRef.id,
          messageId,
          providerRef: attachment.providerRef,
          ...fields,
        });
        continue;
      }
      keep.add(row.id);
      if (
        row.filename !== fields.filename ||
        row.mimeType !== fields.mimeType ||
        row.size !== fields.size ||
        row.contentId !== fields.contentId ||
        row.inline !== fields.inline
      ) {
        await tx
          .update(attachments)
          .set({ ...fields, updatedAt: sql`now()` })
          .where(
            organizationScope(mailboxRef.organizationId).where(
              attachments,
              eq(attachments.id, row.id),
            ),
          );
      }
    }
  }
  const stale = current
    .filter((row) => !keep.has(row.id) && !(row.inline && keepInline.has(row.messageId)))
    .map((row) => row.id);
  if (stale.length > 0)
    await tx
      .delete(attachments)
      .where(
        organizationScope(mailboxRef.organizationId).where(
          attachments,
          inArray(attachments.id, stale),
        ),
      );
  // Conflict: a body fetch listed the same message meanwhile.
  if (inserts.length > 0)
    await tx
      .insert(attachments)
      .values(scopedValues(organizationScope(mailboxRef.organizationId), inserts))
      .onConflictDoNothing();
}

/** Stores a message's complete attachment list, found after its metadata was stored. */
export async function storeListedAttachments(
  tx: Transaction,
  mailboxRef: MailboxRef,
  message: { id: Id<'msg'>; providerMessageId: string },
  list: readonly ProviderAttachment[],
): Promise<void> {
  await replaceAttachmentRows(
    tx,
    mailboxRef,
    [{ providerMessageId: message.providerMessageId, attachments: [...list] }],
    new Map([[message.providerMessageId, message.id]]),
  );
}

export interface SettledSentMessage {
  /** The stored message (also when the provider's copy could not be read: then null). */
  messageId: Id<'msg'> | null;
  /** Its thread: the stored copy's, else the local thread of the receipt's provider thread. */
  threadId: Id<'thr'> | null;
  /** What `upsertMessages` stored, for the ingest hooks. */
  stored: UpsertMessagesResult | null;
}

/**
 * Settles a message the send pipeline just sent into its thread, inside the receipt's
 * transaction, so it shows at once: the provider's copy (read with `getMessages` before the
 * transaction) is stored like a synced message (placements are its complete set, as a single
 * message's are). Without a copy (not readable yet: Graph's Sent copy may lag) only the thread is
 * resolved; the next sync stores the message.
 */
export async function settleSentMessage(
  tx: Transaction,
  mailboxRef: MailboxRef,
  receipt: { providerMessageId: string; providerThreadId: string },
  copy: ProviderMessage | null,
): Promise<SettledSentMessage> {
  let stored: UpsertMessagesResult | null = null;
  if (copy && copy.providerMessageId === receipt.providerMessageId) {
    stored = await upsertMessages(tx, mailboxRef, [copy], { actor: SYNC_ACTOR });
  }
  const [message] = await tx
    .select({ id: messages.id, threadId: messages.threadId })
    .from(messages)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        messages,
        eq(messages.mailboxId, mailboxRef.id),
        eq(messages.providerMessageId, receipt.providerMessageId),
        isNull(messages.deletedAt),
      ),
    );
  if (message?.threadId) return { messageId: message.id, threadId: message.threadId, stored };
  const [thread] = await tx
    .select({ id: threads.id })
    .from(threads)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        threads,
        eq(threads.mailboxId, mailboxRef.id),
        eq(threads.providerThreadId, receipt.providerThreadId),
      ),
    );
  return { messageId: message?.id ?? null, threadId: thread?.id ?? null, stored };
}

/** Message ids by provider ID within a mailbox (soft-deleted ones included). */
export async function messageIdsByProviderId(
  db: Executor,
  mailbox: MailboxRef,
  providerMessageIds: readonly string[],
): Promise<Map<string, Id<'msg'>>> {
  if (providerMessageIds.length === 0) return new Map();
  const rows = await db
    .select({ id: messages.id, providerMessageId: messages.providerMessageId })
    .from(messages)
    .where(
      organizationScope(mailbox.organizationId).where(
        messages,
        and(
          eq(messages.mailboxId, mailbox.id),
          inArray(messages.providerMessageId, [...new Set(providerMessageIds)]),
        ),
      ),
    );
  return new Map(rows.map((row) => [row.providerMessageId, row.id]));
}

export interface FlagUpdate {
  providerMessageId: string;
  unread?: boolean;
  starred?: boolean;
  /** When present, the full placement list (merged like `upsertMessages`). */
  placements?: ProviderMessage['placements'];
}

/**
 * Applies provider `update` changes (flags and placements only). Unknown messages are
 * returned so the caller can fetch them in full.
 */
export async function applyFlagUpdates(
  tx: Transaction,
  mailboxRef: MailboxRef,
  updates: readonly FlagUpdate[],
  options: RepositoryOptions & Pick<UpsertMessagesOptions, 'coveredFolders'> = {},
): Promise<{ missing: string[]; unknownFolders: string[]; threadsChanged: Id<'thr'>[] }> {
  const empty = { missing: [], unknownFolders: [], threadsChanged: [] };
  if (updates.length === 0) return empty;
  assertBatch(updates, 'applyFlagUpdates');
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  const rows = await tx
    .select()
    .from(messages)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        messages,
        and(
          eq(messages.mailboxId, mailboxRef.id),
          isNull(messages.deletedAt),
          inArray(
            messages.providerMessageId,
            updates.map((update) => update.providerMessageId),
          ),
        ),
      ),
    )
    .orderBy(messages.id)
    .for('update');
  const byProviderId = new Map(rows.map((row) => [row.providerMessageId, row]));
  const missing: string[] = [];
  const affected = new Set<string>();
  const folderIds = await labelIdsByProviderId(
    tx,
    mailboxRef,
    updates.flatMap((update) => (update.placements ?? []).map((p) => p.folderProviderId)),
  );
  const unknown = new Set<string>();
  const sets: PlacementSet[] = [];
  for (const update of updates) {
    const row = byProviderId.get(update.providerMessageId);
    if (!row) {
      missing.push(update.providerMessageId);
      continue;
    }
    {
      // Per attribute: a pending flag ignores provider data (it also swallows our echo).
      const unread =
        row.unreadProviderState === 'pending' ? row.unread : (update.unread ?? row.unread);
      const starred =
        row.starredProviderState === 'pending' ? row.starred : (update.starred ?? row.starred);
      if (unread !== row.unread || starred !== row.starred) {
        await tx
          .update(messages)
          .set({ unread, starred, revision: row.revision + 1, updatedAt: sql`now()` })
          .where(
            organizationScope(mailboxRef.organizationId).where(messages, eq(messages.id, row.id)),
          );
        if (row.threadId) affected.add(row.threadId);
      }
    }
    if (update.placements && row.threadId) {
      for (const placement of update.placements) {
        if (!folderIds.has(placement.folderProviderId)) unknown.add(placement.folderProviderId);
      }
      sets.push({
        messageId: row.id,
        threadId: row.threadId,
        placements: update.placements
          .filter((placement) => folderIds.has(placement.folderProviderId))
          .map((placement) => ({
            labelId: folderIds.get(placement.folderProviderId)!,
            uid: placement.uid === undefined ? null : Number(placement.uid),
          })),
      });
    }
  }
  const merged = await mergePlacements(tx, mailboxRef, sets, options.coveredFolders);
  for (const threadId of merged.changed) affected.add(threadId);
  const recomputed = await recomputeThreads(tx, changes, affected);
  await onInboxEntry(tx, changes, mailboxRef, {
    threads: new Set(merged.inboxed.keys()),
    arrivals: [],
  });
  await changes.flush(tx);
  return {
    missing,
    unknownFolders: [...unknown],
    threadsChanged: [...recomputed.updated, ...recomputed.deleted],
  };
}

export interface PlacementRemoval {
  providerMessageId: string;
  folderProviderId: string;
}

/**
 * Membership-level delete (Graph `@removed`, IMAP expunge): removes the synced membership of
 * each message in that folder. Messages are not deleted here; call `deleteUnplacedMessages`
 * at the end of the sync round. Returns the affected message ids.
 */
export async function removePlacements(
  tx: Transaction,
  mailboxRef: MailboxRef,
  removals: readonly PlacementRemoval[],
  options: RepositoryOptions = {},
): Promise<Id<'msg'>[]> {
  if (removals.length === 0) return [];
  assertBatch(removals, 'removePlacements');
  const folderIds = await labelIdsByProviderId(
    tx,
    mailboxRef,
    removals.map((removal) => removal.folderProviderId),
  );
  const messageIds = await messageIdsByProviderId(
    tx,
    mailboxRef,
    removals.map((removal) => removal.providerMessageId),
  );
  const pairs = removals
    .map((removal) => ({
      messageId: messageIds.get(removal.providerMessageId),
      labelId: folderIds.get(removal.folderProviderId),
    }))
    .filter(
      (pair): pair is { messageId: Id<'msg'>; labelId: Id<'lbl'> } =>
        pair.messageId !== undefined && pair.labelId !== undefined,
    );
  if (pairs.length === 0) return [];
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  const removed = rowsOf<{ message_id: Id<'msg'> }>(
    await tx.execute(sql`
      delete from mail.message_labels
      where provider_state = 'synced' and (message_id, label_id) in (${sql.join(
        pairs.map((pair) => sql`(${pair.messageId}, ${pair.labelId})`),
        sql`, `,
      )})
      returning message_id`),
  );
  const affectedMessages = [...new Set(removed.map((row) => row.message_id))];
  if (affectedMessages.length > 0) {
    const threadRows = await tx
      .selectDistinct({ threadId: messages.threadId })
      .from(messages)
      .where(
        organizationScope(mailboxRef.organizationId).where(
          messages,
          inArray(messages.id, affectedMessages),
        ),
      );
    await recomputeThreads(
      tx,
      changes,
      threadRows.map((row) => row.threadId).filter((id): id is Id<'thr'> => id !== null),
    );
  }
  await changes.flush(tx);
  return affectedMessages;
}

export interface UidRemoval {
  /** The folder, by label id or provider ID. */
  labelId?: Id<'lbl'>;
  folderProviderId?: string;
  /** The UIDVALIDITY the UIDs belong to; a mismatch with the stored one removes nothing. */
  uidValidity: string;
  uids: readonly (number | string)[];
}

/**
 * IMAP expunge: removes the synced memberships of `uids` in one folder, after checking the
 * folder's stored UIDVALIDITY. `stale` means the UIDVALIDITY no longer matches (reset the
 * folder instead). Messages are not deleted here; call `deleteUnplacedMessages` with the
 * returned ids at the end of the round.
 */
export async function removePlacementsByUid(
  tx: Transaction,
  mailboxRef: MailboxRef,
  removal: UidRemoval,
  options: RepositoryOptions = {},
): Promise<{ stale: boolean; messageIds: Id<'msg'>[] }> {
  assertBatch(removal.uids, 'removePlacementsByUid');
  const [label] = await tx
    .select({ id: labels.id, uidvalidity: labels.uidvalidity })
    .from(labels)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        labels,
        and(
          eq(labels.mailboxId, mailboxRef.id),
          removal.labelId
            ? eq(labels.id, removal.labelId)
            : eq(labels.providerId, removal.folderProviderId ?? ''),
        ),
      ),
    );
  if (!label || label.uidvalidity !== removal.uidValidity) return { stale: true, messageIds: [] };
  if (removal.uids.length === 0) return { stale: false, messageIds: [] };
  const uids = removal.uids.map((uid) => Number(uid)).filter((uid) => Number.isSafeInteger(uid));
  if (uids.length === 0) return { stale: false, messageIds: [] };
  const removed = await tx
    .delete(messageLabels)
    .where(
      and(
        eq(messageLabels.labelId, label.id),
        eq(messageLabels.providerState, 'synced'),
        inArray(messageLabels.uid, uids),
      ),
    )
    .returning({ messageId: messageLabels.messageId });
  const messageIds = [...new Set(removed.map((row) => row.messageId))];
  if (messageIds.length > 0) {
    const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
    const threadRows = await tx
      .selectDistinct({ threadId: messages.threadId })
      .from(messages)
      .where(
        organizationScope(mailboxRef.organizationId).where(
          messages,
          inArray(messages.id, messageIds),
        ),
      );
    await recomputeThreads(
      tx,
      changes,
      threadRows.map((row) => row.threadId).filter((id): id is Id<'thr'> => id !== null),
    );
    await changes.flush(tx);
  }
  return { stale: false, messageIds };
}

export interface StoredIdentity {
  providerMessageId: string;
  folderProviderId: string;
  uidValidity: string | null;
  uid: number | null;
}

/**
 * Pages through a mailbox's stored identities (one entry per live message and folder) for an
 * adapter's `seedIdentities`, e.g. IMAP's Message-ID ↔ (uidvalidity, uid) map after a restart.
 */
export async function listIdentities(
  db: Executor,
  mailboxId: Id<'mbx'>,
  cursor?: string | null,
  limit = 1000,
): Promise<{ entries: StoredIdentity[]; next: string | null }> {
  const [afterMessage, afterLabel] = cursor ? cursor.split(':') : [];
  const rows = await db
    .select({
      messageId: messageLabels.messageId,
      labelId: messageLabels.labelId,
      providerMessageId: messages.providerMessageId,
      folderProviderId: labels.providerId,
      uidValidity: labels.uidvalidity,
      uid: messageLabels.uid,
    })
    .from(messageLabels)
    .innerJoin(messages, eq(messages.id, messageLabels.messageId))
    .innerJoin(labels, eq(labels.id, messageLabels.labelId))
    .where(
      and(
        eq(messageLabels.mailboxId, mailboxId),
        isNull(messages.deletedAt),
        afterMessage && afterLabel
          ? sql`(${messageLabels.messageId}, ${messageLabels.labelId}) > (${afterMessage}, ${afterLabel})`
          : undefined,
      ),
    )
    .orderBy(messageLabels.messageId, messageLabels.labelId)
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    entries: page.map((row) => ({
      providerMessageId: row.providerMessageId,
      folderProviderId: row.folderProviderId ?? '',
      uidValidity: row.uidValidity,
      uid: row.uid,
    })),
    next: rows.length > limit && last ? `${last.messageId}:${last.labelId}` : null,
  };
}

/**
 * Recomputes (and re-emits) up to `limit` threads carrying a label, after its system role
 * changed (`upsertFolders` reports it in `systemChanged`). Call until `next` is null.
 */
export async function recomputeLabelThreads(
  tx: Transaction,
  mailboxRef: MailboxRef,
  labelId: Id<'lbl'>,
  cursor: Id<'thr'> | null = null,
  options: RepositoryOptions & { limit?: number } = {},
): Promise<{ next: Id<'thr'> | null; recomputed: number }> {
  const limit = Math.min(options.limit ?? DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE);
  const rows = await tx
    .select({ threadId: threadLabels.threadId })
    .from(threadLabels)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        threadLabels,
        and(
          eq(threadLabels.labelId, labelId),
          cursor ? sql`${threadLabels.threadId} > ${cursor}` : undefined,
        ),
      ),
    )
    .orderBy(threadLabels.threadId)
    .limit(limit);
  if (rows.length === 0) return { next: null, recomputed: 0 };
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  await recomputeThreads(
    tx,
    changes,
    rows.map((row) => row.threadId),
  );
  await changes.flush(tx);
  return { next: rows.length < limit ? null : rows.at(-1)!.threadId, recomputed: rows.length };
}

/**
 * Soft-deletes messages that have no provider membership left (folder providers, at the end of a
 * sync round). App-label memberships are not placements: an AI or user label never keeps a
 * message the provider deleted alive. Never use for Gmail, where a message without labels is
 * archived, not gone.
 * Without `messageIds`, considers up to `limit` unplaced messages of the mailbox.
 */
export async function deleteUnplacedMessages(
  tx: Transaction,
  mailboxRef: MailboxRef,
  messageIds?: readonly Id<'msg'>[],
  options: RepositoryOptions & { limit?: number } = {},
): Promise<Id<'msg'>[]> {
  if (messageIds && messageIds.length === 0) return [];
  if (messageIds) assertBatch(messageIds, 'deleteUnplacedMessages');
  const rows = rowsOf<{ id: Id<'msg'> }>(
    await tx.execute(sql`
      select m.id from mail.messages m
      where m.organization_id = ${mailboxRef.organizationId} and m.mailbox_id = ${mailboxRef.id}
        and m.deleted_at is null
        ${
          messageIds
            ? sql`and m.id in (${sql.join(
                messageIds.map((id) => sql`${id}`),
                sql`, `,
              )})`
            : sql``
        }
        and not exists (select 1 from mail.message_labels ml
          join mail.labels l on l.id = ml.label_id
          where ml.message_id = m.id and l.source = 'provider')
      limit ${Math.min(options.limit ?? DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE)}`),
  );
  return softDeleteMessages(
    tx,
    mailboxRef,
    rows.map((row) => row.id),
    options,
  );
}

/**
 * Full message delete (Gmail 404 or `messagesDeleted`): removes every synced provider membership
 * and soft-deletes each message left without provider memberships. Pending memberships keep a
 * message; app labels do not.
 */
export async function deleteMessages(
  tx: Transaction,
  mailboxRef: MailboxRef,
  providerMessageIds: readonly string[],
  options: RepositoryOptions = {},
): Promise<Id<'msg'>[]> {
  assertBatch(providerMessageIds, 'deleteMessages');
  const ids = [...(await messageIdsByProviderId(tx, mailboxRef, providerMessageIds)).values()];
  if (ids.length === 0) return [];
  // Provider memberships only: app labels stay on the (soft-deleted) row, so a message that
  // comes back keeps them; they never keep a deleted message alive (deleteUnplacedMessages).
  await tx.delete(messageLabels).where(
    and(
      inArray(messageLabels.messageId, ids),
      eq(messageLabels.providerState, 'synced'),
      inArray(
        messageLabels.labelId,
        tx
          .select({ id: labels.id })
          .from(labels)
          .where(
            organizationScope(mailboxRef.organizationId).where(
              labels,
              and(eq(labels.mailboxId, mailboxRef.id), eq(labels.source, 'provider')),
            ),
          ),
      ),
    ),
  );
  const unplaced = await deleteUnplacedMessages(tx, mailboxRef, ids, options);
  const kept = ids.filter((id) => !unplaced.includes(id));
  if (kept.length > 0) {
    // Memberships changed for messages kept alive by pending rows.
    const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
    const threadRows = await tx
      .selectDistinct({ threadId: messages.threadId })
      .from(messages)
      .where(
        organizationScope(mailboxRef.organizationId).where(messages, inArray(messages.id, kept)),
      );
    await recomputeThreads(
      tx,
      changes,
      threadRows.map((row) => row.threadId).filter((id): id is Id<'thr'> => id !== null),
    );
    await changes.flush(tx);
  }
  return unplaced;
}

/**
 * Soft-deletes the given messages (still live ones only), decrements the mailbox count and
 * recomputes their threads, recording the changes. Returns the IDs it deleted.
 */
export async function softDeleteMessages(
  tx: Transaction,
  mailboxRef: MailboxRef,
  ids: readonly Id<'msg'>[],
  options: RepositoryOptions,
): Promise<Id<'msg'>[]> {
  if (ids.length === 0) return [];
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  const rows = await tx
    .update(messages)
    .set({
      deletedAt: sql`now()`,
      revision: sql`${messages.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      organizationScope(mailboxRef.organizationId).where(
        messages,
        and(inArray(messages.id, [...ids]), isNull(messages.deletedAt)),
      ),
    )
    .returning({ id: messages.id, threadId: messages.threadId });
  if (rows.length > 0) {
    await bumpMailbox(tx, changes, mailboxRef.id, {
      messageCount: sql`greatest(0, ${mailboxes.messageCount} - ${rows.length})`,
    });
    await recomputeThreads(
      tx,
      changes,
      rows.map((row) => row.threadId).filter((id): id is Id<'thr'> => id !== null),
    );
  }
  await changes.flush(tx);
  return rows.map((row) => row.id);
}

// ---------------------------------------------------------------------------------------
// Bodies and attachments

export interface BodyInput {
  providerMessageId: string;
  html: ProviderBody['html'];
  text: ProviderBody['text'];
  /** The message's revision when the body was fetched (see `upsertBodies`). */
  messageRevision?: number;
}

export function contentHash(html: string | null, text: string | null): string {
  return createHash('sha256')
    .update(html ?? '\u0000')
    .update('\u0001')
    .update(text ?? '\u0000')
    .digest('hex');
}

/**
 * Postgres text cannot hold U+0000, and one such body would fail its whole batch. The HTML
 * parser reads a NUL as U+FFFD anyway, so storing that changes nothing a reader sees.
 */
function withoutNul(value: string | null): string | null {
  return value !== null && value.includes('\u0000') ? value.replaceAll('\u0000', '\uFFFD') : value;
}

/**
 * Stores original bodies (sanitized only when read). Unchanged bodies are not rewritten.
 * Bodies emit no changes: thread summaries do not depend on them. A draft's body fetched at
 * another `messageRevision` than the stored one is dropped: it may be an older version than the
 * message holds now. Returns provider IDs that have no stored message.
 */
export async function upsertBodies(
  tx: Transaction,
  mailboxRef: MailboxRef,
  bodies: readonly BodyInput[],
): Promise<{ stored: number; missing: string[] }> {
  if (bodies.length === 0) return { stored: 0, missing: [] };
  assertBatch(bodies, 'upsertBodies');
  const query = tx
    .select({
      id: messages.id,
      providerMessageId: messages.providerMessageId,
      subject: messages.subject,
      searchFrom: messages.searchFrom,
      draft: messages.draft,
      revision: messages.revision,
    })
    .from(messages)
    .where(
      organizationScope(mailboxRef.organizationId).where(
        messages,
        and(
          eq(messages.mailboxId, mailboxRef.id),
          inArray(
            messages.providerMessageId,
            bodies.map((body) => body.providerMessageId),
          ),
        ),
      ),
    );
  // Held until commit where a revision is compared: sync must not move the message past it.
  const versioned = bodies.some((body) => body.messageRevision !== undefined);
  const rows = versioned ? await query.for('share') : await query;
  const byProviderId = new Map(rows.map((row) => [row.providerMessageId, row]));
  const missing: string[] = [];
  const values: (typeof messageBodies.$inferInsert)[] = [];
  const seen = new Set<string>();
  for (const body of bodies) {
    const row = byProviderId.get(body.providerMessageId);
    if (!row) {
      missing.push(body.providerMessageId);
      continue;
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.draft && body.messageRevision !== undefined && body.messageRevision !== row.revision) {
      continue;
    }
    const html = withoutNul(body.html);
    const text = withoutNul(body.text);
    values.push({
      messageId: row.id,
      organizationId: mailboxRef.organizationId,
      mailboxId: mailboxRef.id,
      html,
      text,
      contentHash: contentHash(html, text),
      searchSubject: row.subject,
      searchFrom: row.searchFrom,
    });
  }
  if (values.length === 0) return { stored: 0, missing };
  const stored = await tx
    .insert(messageBodies)
    .values(scopedValues(organizationScope(mailboxRef.organizationId), values))
    .onConflictDoUpdate({
      target: messageBodies.messageId,
      set: {
        html: sql`excluded.html`,
        text: sql`excluded.text`,
        contentHash: sql`excluded.content_hash`,
        searchSubject: sql`excluded.search_subject`,
        searchFrom: sql`excluded.search_from`,
        updatedAt: sql`now()`,
      },
      setWhere: sql`${messageBodies.contentHash} <> excluded.content_hash`,
    })
    .returning({ messageId: messageBodies.messageId });
  return { stored: stored.length, missing };
}

/** Records blob-cache keys for attachments (fetched on demand or inline parts from a body). */
export async function setAttachmentBlobKeys(
  tx: Transaction,
  mailbox: MailboxRef,
  entries: readonly { attachmentId: Id<'att'>; blobCacheKey: string }[],
): Promise<void> {
  for (const entry of entries) {
    await tx
      .update(attachments)
      .set({ blobCacheKey: entry.blobCacheKey, updatedAt: sql`now()` })
      .where(
        organizationScope(mailbox.organizationId).where(
          attachments,
          eq(attachments.id, entry.attachmentId),
        ),
      );
  }
}

/** Attachments of a message whose Content-ID is one of `contentIds` (inline-part caching). */
export async function attachmentsByContentId(
  db: Executor,
  mailbox: MailboxRef,
  messageId: Id<'msg'>,
  contentIds: readonly string[],
) {
  const normalized = contentIds
    .map((value) => normalizeContentId(value))
    .filter((value): value is string => value !== null);
  if (normalized.length === 0) return [];
  return db
    .select()
    .from(attachments)
    .where(
      organizationScope(mailbox.organizationId).where(
        attachments,
        and(eq(attachments.messageId, messageId), inArray(attachments.contentId, normalized)),
      ),
    );
}

/** Recounts a mailbox's label counts from `thread_labels` and appends label changes. */
export async function repairLabelCounts(
  tx: Transaction,
  mailboxRef: MailboxRef,
  options: RepositoryOptions = {},
): Promise<number> {
  const changes = new ChangeBuffer(mailboxRef.organizationId, options.actor);
  const count = await recountLabels(tx, changes, mailboxRef.id);
  await changes.flush(tx);
  return count;
}
