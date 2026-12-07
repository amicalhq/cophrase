// SPDX-License-Identifier: AGPL-3.0-only

// Mailbox removal. The `mail.mailbox.remove` command flips the mailbox to `removing` (it drops out
// of every view at once), aborts its sync and queues `mail.purge`. The purge deletes the
// mailbox's mail in small resumable batches, then its stored credential and cached blobs that
// nothing else references, and finally the mailbox row.
//
// Other modules' rows that reference the mailbox (calendar) go through purge hooks
// (`registerMailboxPurgeHook`) rather than one large cascading delete. Ordering: mail's rows
// (messages, threads, labels) go first; then every hook runs, each in its own small
// transactions; a hook returns false when it ran out of time (the purge stops and the next run
// calls it again), so hooks are idempotent and resumable. A hook that throws is logged and
// skipped: the mailbox row's cascade removes its rows, and mail data never waits on it. The
// credential and the mailbox row go only after every hook finished, so a hook can still read
// the mailbox (its status stays `removing`). Rows of other modules that cascade from messages
// (calendar invites) go with the messages.
import { clearMailboxAvatars } from '../avatars/map.ts';
import { dropMailboxFromViews } from '../views/home.ts';
import { ChangeBuffer, SYNC_ACTOR } from '../change-buffer.ts';
import {
  changes,
  latestSeq,
  writeBatch,
  type Database,
  organizationScope,
  trustedScope,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { BlobCache } from '../blob-cache.ts';
import type { CredentialProvider } from '../credentials.ts';
import { ENTITY } from '../mappers.ts';
import {
  attachments,
  labels,
  mailboxes,
  mailboxPreferences,
  messages,
  threads,
} from '../schema.ts';
import type { NotifyChanges } from './engine.ts';

export interface PurgeOptions {
  credentials: CredentialProvider;
  blobCache?: BlobCache;
  /** Rows per transaction. Default 100. */
  batchSize?: number;
  signal?: AbortSignal;
  /** Stop after this time and continue in a new run. */
  deadline?: number;
  notify?: NotifyChanges;
  now?: () => number;
  /** Where a failing purge hook is reported. */
  log?: { warn: (obj: object, message?: string) => void };
}

/** What a purge hook gets: the removing mailbox and the run's budget. */
export interface MailboxPurgeContext {
  db: Database;
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> };
  /** Rows per transaction the purge uses (hooks should use the same). */
  batchSize: number;
  /** True once the run's time is up (also throws when the run was aborted). */
  late(): boolean;
  signal?: AbortSignal;
  notify?: NotifyChanges;
}

/**
 * Deletes another module's rows of a removing mailbox, in small transactions. Resolves true when
 * none are left, false when it stopped early (`late()`); it is called again on the next run.
 */
export type MailboxPurgeHook = (context: MailboxPurgeContext) => Promise<boolean>;

const purgeHooks = new Set<MailboxPurgeHook>();

/**
 * Registers a hook `mail.purge` runs after deleting the mailbox's mail and before its
 * credential and row (see the ordering above). Composition registers it once per process; registering the same function twice keeps
 * one. Returns the unregister function.
 */
export function registerMailboxPurgeHook(hook: MailboxPurgeHook): () => void {
  purgeHooks.add(hook);
  return () => {
    purgeHooks.delete(hook);
  };
}

/** Deletes a removing mailbox. Returns true when done, false when it stopped early (resume later). */
export async function purgeMailbox(
  db: Database,
  mailboxId: Id<'mbx'>,
  options: PurgeOptions,
): Promise<boolean> {
  const now = options.now ?? Date.now;
  const batch = options.batchSize ?? 100;
  const [mailbox] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
  if (!mailbox) return true;
  if (mailbox.status !== 'removing') return true;
  const late = () => {
    options.signal?.throwIfAborted();
    return options.deadline !== undefined && now() >= options.deadline;
  };

  // The owner's avatar map drops this mailbox's provider photos first (src/avatars/map.ts).
  const cleared = await writeBatch(
    db,
    async (tx) => {
      const changes = new ChangeBuffer(mailbox.organizationId, SYNC_ACTOR);
      const count = await clearMailboxAvatars(tx, changes, {
        id: mailbox.id,
        organizationId: trustedScope(mailbox.organizationId),
      });
      await changes.flush(tx);
      return count;
    },
    { label: 'mail.purge.avatars' },
  );
  if (cleared > 0 && options.notify)
    options.notify(mailbox.organizationId, await latestSeq(db, mailbox.organizationId));

  // Messages (bodies, memberships and attachments cascade), noting cached blobs.
  for (;;) {
    if (late()) return false;
    const keys = await writeBatch(
      db,
      async (tx) => {
        const ids = (
          await tx
            .select({ id: messages.id })
            .from(messages)
            .where(eq(messages.mailboxId, mailboxId))
            .limit(batch)
        ).map((row) => row.id);
        if (ids.length === 0) return null;
        const blobKeys = await tx
          .selectDistinct({ key: attachments.blobCacheKey })
          .from(attachments)
          .where(
            and(inArray(attachments.messageId, ids), sql`${attachments.blobCacheKey} is not null`),
          );
        await tx.delete(messages).where(inArray(messages.id, ids));
        return blobKeys.map((row) => row.key!);
      },
      { label: 'mail.purge.messages' },
    );
    if (keys === null) break;
    await deleteUnreferencedBlobs(db, options.blobCache, keys);
  }
  for (const table of [threads, labels] as const) {
    for (;;) {
      if (late()) return false;
      const done = await writeBatch(
        db,
        async (tx) => {
          const ids = (
            await tx
              .select({ id: table.id })
              .from(table)
              .where(eq(table.mailboxId, mailboxId))
              .limit(batch)
          ).map((row) => row.id);
          if (ids.length === 0) return true;
          await tx.delete(table).where(inArray(table.id, ids as never[]));
          return false;
        },
        { label: 'mail.purge.rows' },
      );
      if (done) break;
    }
  }
  // Other modules' rows (calendar), after mail's and before the credential and mailbox row.
  // A hook that ran out of time resumes in the next run; one that throws is logged and skipped
  // (the mailbox row's cascade removes what it left), so it can never keep mail data or the
  // mailbox around.
  for (const hook of [...purgeHooks]) {
    if (late()) return false;
    let done: boolean;
    try {
      done = await hook({
        db,
        mailbox: { id: mailbox.id, organizationId: mailbox.organizationId },
        batchSize: batch,
        late,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.notify ? { notify: options.notify } : {}),
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      options.log?.warn(
        { mailboxId, error: error instanceof Error ? error.name : 'unknown' },
        'mailbox purge hook failed; its rows go with the mailbox row',
      );
      continue;
    }
    if (!done) return false;
  }
  // The credential goes before the row that references it.
  await options.credentials.remove(mailboxId);
  /** Other workspaces whose views changed (their clients are signalled too). */
  const viewWorkspaces = new Set<Id<'org'>>();
  await writeBatch(
    db,
    async (tx) => {
      const preferences = await tx
        .select({ userId: mailboxPreferences.userId })
        .from(mailboxPreferences)
        .where(eq(mailboxPreferences.mailboxId, mailboxId));
      // Views name mailboxes without a foreign key, possibly from another workspace (the home).
      for (const organizationId of await dropMailboxFromViews(tx, mailboxId)) {
        if (organizationId !== mailbox.organizationId) viewWorkspaces.add(organizationId);
      }
      const [deleted] = await tx.delete(mailboxes).where(eq(mailboxes.id, mailboxId)).returning();
      if (!deleted) return;
      const changes = new ChangeBuffer(mailbox.organizationId, SYNC_ACTOR);
      changes.push({
        scopeType: 'mailbox',
        scopeId: mailboxId,
        entity: ENTITY.mailbox,
        entityId: mailboxId,
        op: 'delete',
        revision: deleted.revision + 1,
      });
      for (const preference of preferences) {
        changes.push({
          scopeType: 'user',
          scopeId: preference.userId,
          entity: ENTITY.mailboxPreference,
          entityId: mailboxId,
          op: 'delete',
          revision: 0,
        });
      }
      await changes.flush(tx);
    },
    { label: 'mail.purge.mailbox' },
  );
  if (options.notify) {
    options.notify(mailbox.organizationId, await latestSeq(db, mailbox.organizationId));
    for (const organizationId of viewWorkspaces) {
      options.notify(organizationId, await latestSeq(db, organizationId));
    }
  }
  return true;
}

/**
 * Account removal: deletes a purged mailbox's change-log rows that carry data (its address,
 * messages and threads as they were synced), keeping the delete tombstones. Only its owner could
 * read the mailbox scope, and they are gone; otherwise these rows would wait for retention.
 */
export async function dropMailboxHistory(
  db: Database,
  organizationId: Id<'org'>,
  mailboxId: Id<'mbx'>,
): Promise<void> {
  await db
    .delete(changes)
    .where(
      organizationScope(organizationId).where(
        changes,
        eq(changes.scopeType, 'mailbox'),
        eq(changes.scopeId, mailboxId),
        sql`${changes.data} is not null`,
      ),
    );
}

/** Blob cache entries are content-addressed and shared: delete only keys nothing references. */
async function deleteUnreferencedBlobs(
  db: Database,
  cache: BlobCache | undefined,
  keys: readonly string[],
): Promise<void> {
  if (!cache || keys.length === 0) return;
  const still = new Set(
    (
      await db
        .selectDistinct({ key: attachments.blobCacheKey })
        .from(attachments)
        .where(inArray(attachments.blobCacheKey, [...keys]))
    ).map((row) => row.key),
  );
  for (const key of keys) if (!still.has(key)) await cache.delete(key);
}
