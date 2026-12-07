// SPDX-License-Identifier: AGPL-3.0-only

// Per-user thread state (`mail.thread_states`, entity `thread_state`, scope `user`): snooze,
// done, screening and the check-in hold. Providers have none of this, so it lives here and is
// emitted on the user's scope. Rows are keyed by the local thread id; they are not part of the
// local-data backup.
import { organizationScope } from '@cophrase/db';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, inArray, sql } from 'drizzle-orm';
import type { ChangeBuffer } from '../change-buffer.ts';
import { ENTITY, toThreadState, type ThreadStateRow } from '../mappers.ts';
import { mailboxes, senderPreferences, threadStates } from '../schema.ts';

export interface ThreadStatePatch {
  snoozedUntil?: Date | null;
  wokeAt?: Date | null;
  doneAt?: Date | null;
  heldSince?: Date | null;
}

export function pushThreadState(changes: ChangeBuffer, row: ThreadStateRow): void {
  changes.push({
    scopeType: 'user',
    scopeId: row.userId,
    entity: ENTITY.threadState,
    entityId: row.threadId,
    op: 'upsert',
    revision: row.revision,
    data: toThreadState(row),
  });
}

/** The caller's thread states for `threadIds`, locked (after threads in the lock order). */
export async function lockThreadStates(
  tx: Transaction,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  threadIds: readonly Id<'thr'>[],
): Promise<Map<string, ThreadStateRow>> {
  if (threadIds.length === 0) return new Map();
  const rows = await tx
    .select()
    .from(threadStates)
    .where(
      organizationScope(owner).whereOwn(
        threadStates,
        inArray(threadStates.threadId, [...threadIds]),
      ),
    )
    .orderBy(threadStates.threadId)
    .for('update');
  return new Map(rows.map((row) => [row.threadId, row]));
}

/**
 * Creates or updates one thread state, bumping its revision and recording the change. A patch
 * that changes nothing writes nothing. Returns the row as stored.
 */
export async function writeThreadState(
  tx: Transaction,
  changes: ChangeBuffer,
  key: {
    userId: Id<'usr'>;
    threadId: Id<'thr'>;
    mailboxId: Id<'mbx'>;
    organizationId: ScopeOrganizationId;
  },
  current: ThreadStateRow | undefined,
  patch: ThreadStatePatch,
): Promise<ThreadStateRow | undefined> {
  const same = (a: Date | null | undefined, b: Date | null | undefined) =>
    (a?.getTime() ?? null) === (b?.getTime() ?? null);
  const entries = Object.entries(patch) as [keyof ThreadStatePatch, Date | null][];
  if (current && entries.every(([field, value]) => same(current[field], value))) return current;
  if (!current && entries.every(([, value]) => value === null)) return undefined;
  const revision = (current?.revision ?? 0) + 1;
  const [row] = await tx
    .insert(threadStates)
    .values(organizationScope(key).values({ ...key, ...patch, revision }))
    .onConflictDoUpdate({
      target: [threadStates.userId, threadStates.threadId],
      set: { ...patch, revision, updatedAt: sql`now()` },
    })
    .returning();
  pushThreadState(changes, row!);
  return row;
}

export interface InboxEntry {
  /** Threads with a message the provider put in the Inbox (new mail or a re-added Inbox). */
  threads: ReadonlySet<string>;
  /** New inbound messages from an incremental feed (check-in hold candidates). */
  arrivals: readonly {
    threadId: Id<'thr'>;
    from: string | null;
    /** A VIP decision may apply to this message's sender (src/auth-results.ts). */
    vipTrusted: boolean;
  }[];
}

/**
 * Reconciler hook, called by the repository after a provider batch, inside its transaction:
 *
 * - A thread the provider (re-)added to the Inbox, or that got new mail there, is no longer
 *   snoozed or done: both are cleared (the user sees it again; a pending wake becomes moot).
 * - New inbound mail from an incremental feed sets `held_since` (the check-in hold filters on
 *   it when the user enabled the hold), except from VIP senders and the mailbox's own address.
 *   Snooze wakes are local writes and never pass through here, so they never set it.
 *
 * Our own write-back never triggers this: while an Inbox membership is pending the provider's
 * echo is ignored, and settle finds the membership already present.
 */
export async function onInboxEntry(
  tx: Transaction,
  changes: ChangeBuffer,
  mailbox: { id: Id<'mbx'>; organizationId: ScopeOrganizationId },
  entry: InboxEntry,
): Promise<void> {
  if (entry.threads.size === 0 && entry.arrivals.length === 0) return;
  const threadIds = [...entry.threads] as Id<'thr'>[];
  const scope = organizationScope(mailbox.organizationId);
  if (threadIds.length > 0) {
    const cleared = await tx
      .update(threadStates)
      .set({
        snoozedUntil: null,
        doneAt: null,
        revision: sql`${threadStates.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        scope.where(
          threadStates,
          inArray(threadStates.threadId, threadIds),
          sql`(${threadStates.snoozedUntil} is not null or ${threadStates.doneAt} is not null)`,
        ),
      )
      .returning();
    for (const row of cleared) pushThreadState(changes, row);
  }
  if (entry.arrivals.length === 0) return;
  const [owner] = await tx
    .select({ userId: mailboxes.ownerUserId, address: mailboxes.address })
    .from(mailboxes)
    .where(scope.where(mailboxes, eq(mailboxes.id, mailbox.id)));
  // Organization-owned mailboxes (no owning user) keep no per-user thread state.
  if (!owner?.userId) return;
  const userId = owner.userId;
  const self = owner.address.toLowerCase();
  const senders = [
    ...new Set(
      entry.arrivals
        .map((arrival) => arrival.from?.toLowerCase())
        .filter((from): from is string => !!from && from !== self),
    ),
  ];
  const vip = await vipSenders(tx, mailbox.organizationId, userId, senders);
  const held = new Set<Id<'thr'>>();
  for (const arrival of entry.arrivals) {
    const from = arrival.from?.toLowerCase();
    // A VIP passes the hold only when its From is authenticated (forged mail is held).
    if (!from || from === self || (arrival.vipTrusted && vip.has(from))) continue;
    held.add(arrival.threadId);
  }
  if (held.size === 0) return;
  const now = new Date();
  const current = await lockThreadStates(tx, { organizationId: mailbox.organizationId, userId }, [
    ...held,
  ]);
  for (const threadId of [...held].sort()) {
    await writeThreadState(
      tx,
      changes,
      { userId, threadId, mailboxId: mailbox.id, organizationId: mailbox.organizationId },
      current.get(threadId),
      { heldSince: now },
    );
  }
}

/** Addresses among `senders` that the user marked VIP (by address, else by domain). */
async function vipSenders(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  userId: Id<'usr'>,
  senders: readonly string[],
): Promise<Set<string>> {
  if (senders.length === 0) return new Set();
  const domains = [...new Set(senders.map((address) => address.split('@')[1] ?? ''))];
  const rows = await tx
    .select({
      matchType: senderPreferences.matchType,
      matchValue: senderPreferences.matchValue,
      priority: senderPreferences.priority,
    })
    .from(senderPreferences)
    .where(
      organizationScope(organizationId).where(
        senderPreferences,
        eq(senderPreferences.userId, userId),
        inArray(senderPreferences.matchValue, [...senders, ...domains]),
      ),
    );
  const byAddress = new Map<string, string | null>();
  const byDomain = new Map<string, string | null>();
  for (const row of rows) {
    (row.matchType === 'address' ? byAddress : byDomain).set(row.matchValue, row.priority);
  }
  const vip = new Set<string>();
  for (const address of senders) {
    // The most specific match wins: an address preference overrides its domain's.
    const priority = byAddress.has(address)
      ? byAddress.get(address)
      : byDomain.get(address.split('@')[1] ?? '');
    if (priority === 'vip') vip.add(address);
  }
  return vip;
}
