// SPDX-License-Identifier: AGPL-3.0-only

// Thread summaries are derived, never taken from a provider page: they are recomputed from
// the thread's live messages and their effective memberships (pending adds count, pending
// removes do not), then `thread_labels` (with the thread's sort key) and label counts follow. Only threads whose summary
// actually changed get a new revision and a `thread` upsert.
import type { Address, Label, SystemLabel } from '@cophrase/contracts';
import { organizationScope, type Transaction } from '@cophrase/db';
import { queueThreadNotificationsCleared } from '@cophrase/server';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { stableJson, type ChangeBuffer } from './change-buffer.ts';
import { ENTITY, toLabel, toThreadSummary } from './mappers.ts';
import { loadMirrorSummaries } from './mirrors/state.ts';
import { labels, messageLabels, messages, threadLabels, threads } from './schema.ts';
import { extraThreadScopes } from './access-hooks.ts';

/** Senders kept on a thread summary (the most recent ones). */
export const MAX_PARTICIPANTS = 20;

const EXCLUDED_FROM_ALL = new Set<SystemLabel>(['spam', 'trash']);

interface Summary {
  subject: string;
  participants: Address[];
  snippet: string;
  lastMessageAt: Date;
  messageCount: number;
  unreadCount: number;
  starred: boolean;
  hasAttachments: boolean;
  labelIds: string[];
  inAll: boolean;
  lastSenderAuthenticated: boolean;
  labels: Map<string, SystemLabel | null>;
}

interface MessageFacts {
  id: string;
  threadId: string;
  subject: string;
  snippet: string;
  internalDate: Date;
  unread: boolean;
  starred: boolean;
  hasAttachments: boolean;
  from: Address | null;
  fromAuthenticated: boolean | null;
}

function summarize(
  list: MessageFacts[],
  memberships: Map<string, Map<string, SystemLabel | null>>,
): Summary {
  const ordered = [...list].sort(
    (a, b) => a.internalDate.getTime() - b.internalDate.getTime() || (a.id < b.id ? -1 : 1),
  );
  const latest = ordered.at(-1)!;
  const senders = new Map<string, Address>();
  const threadLabelsMap = new Map<string, SystemLabel | null>();
  let unreadCount = 0;
  let starred = false;
  let hasAttachments = false;
  let inAll = false;
  for (const message of ordered) {
    if (message.from) {
      const key = message.from.email.toLowerCase();
      senders.delete(key);
      senders.set(key, message.from);
    }
    if (message.unread) unreadCount += 1;
    starred ||= message.starred;
    hasAttachments ||= message.hasAttachments;
    const own = memberships.get(message.id) ?? new Map<string, SystemLabel | null>();
    let excluded = false;
    for (const [labelId, systemId] of own) {
      threadLabelsMap.set(labelId, systemId);
      if (systemId && EXCLUDED_FROM_ALL.has(systemId)) excluded = true;
    }
    if (!excluded) inAll = true;
  }
  const subject = ordered.find((message) => message.subject.trim() !== '')?.subject ?? '';
  return {
    subject,
    participants: [...senders.values()].slice(-MAX_PARTICIPANTS),
    snippet: latest.snippet,
    lastMessageAt: latest.internalDate,
    messageCount: ordered.length,
    unreadCount,
    starred,
    hasAttachments,
    labelIds: [...threadLabelsMap.keys()].sort(),
    inAll,
    lastSenderAuthenticated: latest.fromAuthenticated === true,
    labels: threadLabelsMap,
  };
}

function sameSummary(row: typeof threads.$inferSelect, summary: Summary): boolean {
  return (
    row.subject === summary.subject &&
    row.snippet === summary.snippet &&
    row.lastMessageAt.getTime() === summary.lastMessageAt.getTime() &&
    row.messageCount === summary.messageCount &&
    row.unreadCount === summary.unreadCount &&
    row.starred === summary.starred &&
    row.hasAttachments === summary.hasAttachments &&
    row.inAll === summary.inAll &&
    row.lastSenderAuthenticated === summary.lastSenderAuthenticated &&
    JSON.stringify([...row.labelIds].sort()) === JSON.stringify(summary.labelIds) &&
    stableJson(row.participants) === stableJson(summary.participants)
  );
}

export interface RecomputeResult {
  updated: Id<'thr'>[];
  deleted: Id<'thr'>[];
}

/**
 * Recomputes the given threads inside `tx` and records `thread` (and `label` count) changes in
 * `changes`. With `force: false`, threads whose summary is unchanged are skipped (repair). Threads left without live messages are deleted. Keep batches small (about 100
 * threads): every thread's messages and memberships are read.
 */
export async function recomputeThreads(
  tx: Transaction,
  changes: ChangeBuffer,
  threadIds: Iterable<string>,
  options: { force?: boolean } = {},
): Promise<RecomputeResult> {
  // Callers pass threads whose messages or memberships changed: those get a new revision and
  // an upsert even when the summary is identical (thread detail carries per-message state).
  const force = options.force ?? true;
  const ids = [...new Set(threadIds)].sort() as Id<'thr'>[];
  const result: RecomputeResult = { updated: [], deleted: [] };
  if (ids.length === 0) return result;
  // The workspace the changes are recorded in: only its threads are recomputed.
  const scope = organizationScope(changes.organizationId);

  const current = await tx
    .select()
    .from(threads)
    .where(scope.where(threads, inArray(threads.id, ids)))
    .orderBy(threads.id)
    .for('update');
  if (current.length === 0) return result;
  const liveIds = current.map((row) => row.id);

  const facts = await tx
    .select({
      id: messages.id,
      threadId: messages.threadId,
      subject: messages.subject,
      snippet: messages.snippet,
      internalDate: messages.internalDate,
      unread: messages.unread,
      starred: messages.starred,
      hasAttachments: messages.hasAttachments,
      from: sql<Address | null>`${messages.addresses} -> 'from'`,
      fromAuthenticated: messages.fromAuthenticated,
    })
    .from(messages)
    .where(scope.where(messages, inArray(messages.threadId, liveIds), isNull(messages.deletedAt)));

  const membershipRows = await tx
    .select({
      messageId: messageLabels.messageId,
      labelId: messageLabels.labelId,
      systemId: labels.systemId,
    })
    .from(messageLabels)
    .innerJoin(messages, scope.where(messages, eq(messages.id, messageLabels.messageId)))
    .innerJoin(labels, scope.where(labels, eq(labels.id, messageLabels.labelId)))
    .where(
      and(
        inArray(messages.threadId, liveIds),
        isNull(messages.deletedAt),
        ne(messageLabels.providerState, 'pending_remove'),
      ),
    );

  const previousLabels = await tx
    .select({
      threadId: threadLabels.threadId,
      labelId: threadLabels.labelId,
      systemId: threadLabels.systemId,
      unread: threadLabels.unread,
    })
    .from(threadLabels)
    .where(scope.where(threadLabels, inArray(threadLabels.threadId, liveIds)));

  const byThread = new Map<string, MessageFacts[]>();
  for (const fact of facts) {
    const list = byThread.get(fact.threadId!) ?? [];
    list.push({ ...fact, threadId: fact.threadId!, from: fact.from ?? null });
    byThread.set(fact.threadId!, list);
  }
  const memberships = new Map<string, Map<string, SystemLabel | null>>();
  for (const row of membershipRows) {
    const own = memberships.get(row.messageId) ?? new Map<string, SystemLabel | null>();
    own.set(row.labelId, row.systemId);
    memberships.set(row.messageId, own);
  }
  const previousByThread = new Map<
    string,
    { labelId: string; systemId: SystemLabel | null; unread: boolean }[]
  >();
  for (const row of previousLabels) {
    const list = previousByThread.get(row.threadId) ?? [];
    list.push(row);
    previousByThread.set(row.threadId, list);
  }

  // Label count deltas: [threads, unread threads].
  const deltas = new Map<string, [number, number]>();
  const addDelta = (labelId: string, total: number, unread: number) => {
    const delta = deltas.get(labelId) ?? [0, 0];
    delta[0] += total;
    delta[1] += unread;
    deltas.set(labelId, delta);
  };

  const removedThreads: Id<'thr'>[] = [];
  const changedThreads: string[] = [];
  /** This call's thread changes, written again below to the scope of each thread granted alone. */
  const threadChanges: { entityId: string; scopeType: 'mailbox'; scopeId: string }[] = [];
  const newThreadLabels: (typeof threadLabels.$inferInsert)[] = [];
  /** Threads that became read, left the Inbox or went away: their notifications clear. */
  const settled: Id<'thr'>[] = [];

  for (const row of current) {
    const list = byThread.get(row.id);
    const previous = previousByThread.get(row.id) ?? [];
    if (!list || list.length === 0) {
      for (const entry of previous) addDelta(entry.labelId, -1, entry.unread ? -1 : 0);
      removedThreads.push(row.id);
      settled.push(row.id);
      const removal = {
        scopeType: 'mailbox' as const,
        scopeId: row.mailboxId,
        entity: ENTITY.thread,
        entityId: row.id,
        op: 'delete' as const,
        revision: row.revision + 1,
      };
      changes.push(removal);
      threadChanges.push(removal);
      continue;
    }
    const summary = summarize(list, memberships);
    if (!force && row.revision > 0 && sameSummary(row, summary)) continue;
    const unread = summary.unreadCount > 0;
    const wasInInbox = previous.some((entry) => entry.systemId === 'inbox');
    const inInbox = [...summary.labels.values()].includes('inbox');
    if ((row.unreadCount > 0 && !unread) || (wasInInbox && !inInbox)) settled.push(row.id);
    for (const entry of previous) addDelta(entry.labelId, -1, entry.unread ? -1 : 0);
    for (const [labelId, systemId] of summary.labels) {
      addDelta(labelId, 1, unread ? 1 : 0);
      newThreadLabels.push({
        threadId: row.id,
        labelId: labelId as Id<'lbl'>,
        organizationId: row.organizationId,
        mailboxId: row.mailboxId,
        systemId,
        lastMessageAt: summary.lastMessageAt,
        // `sort_at` (generated) follows; the snooze wake sets `threads.woke_at` and recomputes.
        wokeAt: row.wokeAt,
        unread,
      });
    }
    changedThreads.push(row.id);
    const [updated] = await tx
      .update(threads)
      .set({
        subject: summary.subject,
        participants: summary.participants,
        snippet: summary.snippet,
        lastMessageAt: summary.lastMessageAt,
        messageCount: summary.messageCount,
        unreadCount: summary.unreadCount,
        starred: summary.starred,
        hasAttachments: summary.hasAttachments,
        labelIds: summary.labelIds,
        inAll: summary.inAll,
        lastSenderAuthenticated: summary.lastSenderAuthenticated,
        revision: row.revision + 1,
        updatedAt: sql`now()`,
      })
      .where(scope.where(threads, eq(threads.id, row.id)))
      .returning();
    result.updated.push(row.id);
    const upsert = {
      scopeType: 'mailbox' as const,
      scopeId: row.mailboxId,
      entity: ENTITY.thread,
      entityId: row.id,
      op: 'upsert' as const,
      revision: updated!.revision,
      data: toThreadSummary(updated!),
    };
    changes.push(upsert);
    threadChanges.push(upsert);
  }

  if (changedThreads.length > 0) {
    await tx
      .delete(threadLabels)
      .where(
        scope.where(threadLabels, inArray(threadLabels.threadId, changedThreads as Id<'thr'>[])),
      );
    if (newThreadLabels.length > 0) {
      await tx.insert(threadLabels).values(scope.rows(newThreadLabels));
    }
  }
  if (removedThreads.length > 0) {
    // Soft-deleted messages keep their row; detach them so the thread can go.
    await tx
      .update(messages)
      .set({ threadId: null })
      .where(scope.where(messages, inArray(messages.threadId, removedThreads)));
    await tx.delete(threads).where(scope.where(threads, inArray(threads.id, removedThreads)));
    result.deleted.push(...removedThreads);
  }
  await applyLabelDeltas(tx, changes, deltas);
  await queueThreadNotificationsCleared(tx, changes.organizationId, settled);
  // A thread granted out of its mailbox: its changes reach the people it is granted to through
  // the thread's extra scopes.
  const extra = await extraThreadScopes(
    tx,
    changes.organizationId,
    threadChanges.map((change) => change.entityId as Id<'thr'>),
  );
  for (const change of threadChanges) {
    for (const scope of extra.get(change.entityId as Id<'thr'>) ?? []) {
      changes.push({
        ...(change as never as object),
        scopeType: scope.type,
        scopeId: scope.id,
      } as never);
    }
  }
  return result;
}

async function applyLabelDeltas(
  tx: Transaction,
  changes: ChangeBuffer,
  deltas: Map<string, [number, number]>,
): Promise<void> {
  const effective = [...deltas].filter(([, [total, unread]]) => total !== 0 || unread !== 0);
  if (effective.length === 0) return;
  const values = sql.join(
    effective.map(([id, [total, unread]]) => sql`(${id}, ${total}::int, ${unread}::int)`),
    sql`, `,
  );
  const updated = await tx.execute<{ id: string }>(sql`
    update ${labels} set
      total_count = greatest(0, ${labels.totalCount} + d.total),
      unread_count = greatest(0, ${labels.unreadCount} + d.unread),
      revision = ${labels.revision} + 1,
      updated_at = now()
    from (values ${values}) as d(id, total, unread)
    where ${labels.id} = d.id collate "C" and ${labels.organizationId} = ${changes.organizationId}
    returning ${labels.id} as id`);
  const ids = rowsOf<{ id: string }>(updated).map((row) => row.id) as Id<'lbl'>[];
  if (ids.length === 0) return;
  const rows = await tx
    .select()
    .from(labels)
    .where(organizationScope(changes.organizationId).where(labels, inArray(labels.id, ids)));
  // App labels carry their mirrors' state in the same entity.
  const mirrored = rows.filter((row) => row.source === 'app' && row.syncToProvider);
  const mirrors = await loadMirrorSummaries(
    tx,
    mirrored.map((row) => row.id),
  );
  for (const row of rows) pushLabel(changes, row, mirrors.get(row.id));
}

export function pushLabel(
  changes: ChangeBuffer,
  row: typeof labels.$inferSelect,
  mirrors?: Label['mirrors'],
): void {
  changes.push({
    scopeType: row.mailboxId ? 'mailbox' : row.ownerType === 'user' ? 'user' : 'organization',
    scopeId: row.mailboxId ?? row.ownerId,
    entity: ENTITY.label,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toLabel(row, mirrors),
  });
}

/** Rows of a raw `execute` result on either driver. */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows?: T[] }).rows ?? [];
}

/**
 * Recounts every label of a mailbox from `thread_labels` (reconcile and repair). Records label
 * changes for labels whose counts moved.
 */
export async function recountLabels(
  tx: Transaction,
  changes: ChangeBuffer,
  mailboxId: Id<'mbx'>,
): Promise<number> {
  const result = await tx.execute<{ id: string }>(sql`
    with counts as (
      select l.id,
        coalesce(count(tl.thread_id), 0)::int as total,
        coalesce(count(tl.thread_id) filter (where tl.unread), 0)::int as unread
      from ${labels} l
      left join ${threadLabels} tl on tl.label_id = l.id and tl.organization_id = l.organization_id
      where l.mailbox_id = ${mailboxId} and l.organization_id = ${changes.organizationId}
      group by l.id
    )
    update ${labels} set total_count = counts.total, unread_count = counts.unread,
      revision = ${labels.revision} + 1, updated_at = now()
    from counts
    where ${labels.id} = counts.id and ${labels.organizationId} = ${changes.organizationId}
      and (${labels.totalCount} <> counts.total or ${labels.unreadCount} <> counts.unread)
    returning ${labels.id} as id`);
  const ids = rowsOf<{ id: string }>(result).map((row) => row.id) as Id<'lbl'>[];
  if (ids.length === 0) return 0;
  const rows = await tx
    .select()
    .from(labels)
    .where(organizationScope(changes.organizationId).where(labels, inArray(labels.id, ids)));
  for (const row of rows) pushLabel(changes, row);
  return ids.length;
}
