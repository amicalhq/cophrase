// SPDX-License-Identifier: AGPL-3.0-only

// What the triage handlers and the write-back job read about messages before changing them:
// the message rows (locked, in id order: the first step of the lock order in repository.ts),
// their memberships, and the labels involved.
import type { SystemLabel } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { labels, messageLabels, messages } from '../schema.ts';

export type MessageRow = typeof messages.$inferSelect;
export type MembershipRow = typeof messageLabels.$inferSelect;

export interface LabelInfo {
  id: Id<'lbl'>;
  mailboxId: Id<'mbx'>;
  systemId: SystemLabel | null;
  type: 'system' | 'user';
  isFolder: boolean;
  providerId: string;
  uidvalidity: string | null;
}

/** A locked message and its memberships by label id. */
export interface MessageState {
  row: MessageRow;
  memberships: Map<Id<'lbl'>, MembershipRow>;
}

/** Whether a membership counts locally (pending adds do, pending removes do not). */
export function effectivelyIn(state: MessageState, labelId: Id<'lbl'>): boolean {
  const row = state.memberships.get(labelId);
  return row !== undefined && row.providerState !== 'pending_remove';
}

/**
 * Locks messages (live ones unless `includeDeleted`) in id order and loads their memberships.
 * Pass message ids, or thread ids to expand threads to the messages known right now.
 */
export async function lockMessages(
  tx: Transaction,
  by: { threadIds?: readonly Id<'thr'>[]; messageIds?: readonly Id<'msg'>[] },
  options: { includeDeleted?: boolean } = {},
): Promise<Map<Id<'msg'>, MessageState>> {
  const threadIds = by.threadIds ?? [];
  const messageIds = by.messageIds ?? [];
  if (threadIds.length === 0 && messageIds.length === 0) return new Map();
  const rows = await tx
    .select()
    .from(messages)
    .where(
      and(
        threadIds.length > 0
          ? inArray(messages.threadId, [...threadIds])
          : inArray(messages.id, [...messageIds]),
        options.includeDeleted ? undefined : isNull(messages.deletedAt),
      ),
    )
    .orderBy(asc(messages.id))
    .for('update');
  const result = new Map<Id<'msg'>, MessageState>();
  for (const row of rows) result.set(row.id, { row, memberships: new Map() });
  if (rows.length === 0) return result;
  const memberships = await tx
    .select()
    .from(messageLabels)
    .where(
      inArray(
        messageLabels.messageId,
        rows.map((row) => row.id),
      ),
    );
  for (const membership of memberships) {
    result.get(membership.messageId)?.memberships.set(membership.labelId, membership);
  }
  return result;
}

/** Provider labels and folders of the given mailboxes, by id. */
export async function loadLabels(
  tx: Transaction,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<Map<Id<'lbl'>, LabelInfo>> {
  if (mailboxIds.length === 0) return new Map();
  const rows = await tx
    .select({
      id: labels.id,
      mailboxId: labels.mailboxId,
      systemId: labels.systemId,
      type: labels.type,
      isFolder: labels.isFolder,
      providerId: labels.providerId,
      uidvalidity: labels.uidvalidity,
    })
    .from(labels)
    .where(and(inArray(labels.mailboxId, [...mailboxIds]), eq(labels.source, 'provider')));
  return new Map(
    rows.map((row) => [
      row.id,
      { ...row, mailboxId: row.mailboxId!, providerId: row.providerId! } satisfies LabelInfo,
    ]),
  );
}

/** Labels of one mailbox by system role. */
export function systemLabels(
  all: ReadonlyMap<Id<'lbl'>, LabelInfo>,
  mailboxId: Id<'mbx'>,
): Map<SystemLabel, LabelInfo> {
  const result = new Map<SystemLabel, LabelInfo>();
  for (const label of all.values()) {
    if (label.mailboxId === mailboxId && label.systemId) result.set(label.systemId, label);
  }
  return result;
}
