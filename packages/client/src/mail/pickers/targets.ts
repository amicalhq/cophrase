// SPDX-License-Identifier: AGPL-3.0-only

// Options for the move and label pickers, from the target threads' mailboxes and labels.
// Gmail labels are many-per-thread (the label picker toggles them); Graph and IMAP folders are
// exclusive, so their label picker is "Move to".
import type { Label, Mailbox, SystemLabel, ThreadSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { PickerOption } from '../../keyboard/pickers.ts';

/** System folders a thread can be moved to, in picker order. */
export const MOVE_SYSTEM_TARGETS = ['inbox', 'archive', 'spam', 'trash'] as const;
export type MoveSystemTarget = (typeof MOVE_SYSTEM_TARGETS)[number];

const SYSTEM_NAMES: Record<MoveSystemTarget, string> = {
  inbox: 'Inbox',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

/** Never a move target (the server refuses them). */
const NOT_MOVABLE: ReadonlySet<SystemLabel> = new Set([
  'sent',
  'draft',
  'starred',
  'all',
  'important',
]);

export type TargetOptionId = `system:${MoveSystemTarget}` | `label:${Id<'lbl'>}`;

export function parseTargetOption(
  id: string,
):
  { kind: 'system'; system: MoveSystemTarget } | { kind: 'label'; labelId: Id<'lbl'> } | undefined {
  if (id.startsWith('system:')) {
    const system = id.slice(7) as MoveSystemTarget;
    return MOVE_SYSTEM_TARGETS.includes(system) ? { kind: 'system', system } : undefined;
  }
  if (id.startsWith('label:lbl_')) return { kind: 'label', labelId: id.slice(6) as Id<'lbl'> };
  return undefined;
}

/** "Parent / Child" for nested labels and folders. */
export function labelPath(label: Label, byId: ReadonlyMap<string, Label>): string {
  const names = [label.name];
  let parent = label.parentId ? byId.get(label.parentId) : undefined;
  for (let depth = 0; parent && depth < 8; depth++) {
    names.unshift(parent.name);
    parent = parent.parentId ? byId.get(parent.parentId) : undefined;
  }
  return names.join(' / ');
}

function mailboxIdsOf(threads: readonly Pick<ThreadSummary, 'mailboxId'>[]): Id<'mbx'>[] {
  return [...new Set(threads.map((t) => t.mailboxId))];
}

/** Whether a mailbox uses exclusive folders (Graph, IMAP) rather than Gmail labels. */
export function usesFolders(mailbox: Pick<Mailbox, 'capabilities'> | undefined): boolean {
  return mailbox ? !mailbox.capabilities.multiLabel : false;
}

/**
 * Move targets: Inbox, Archive, Spam and Trash for every mailbox, plus (when all threads are in
 * one mailbox) its own labels or folders. System targets resolve per mailbox when chosen.
 */
export function moveOptions(
  threads: readonly ThreadSummary[],
  labels: readonly Label[],
  mailboxes: ReadonlyMap<string, Pick<Mailbox, 'id' | 'capabilities'>> = new Map(),
): PickerOption[] {
  const mailboxIds = mailboxIdsOf(threads);
  const out: PickerOption[] = MOVE_SYSTEM_TARGETS.map((system) => ({
    id: `system:${system}`,
    label: SYSTEM_NAMES[system],
    group: 'Folders',
    keywords: system === 'spam' ? ['junk'] : system === 'trash' ? ['delete', 'bin'] : [],
  }));
  if (mailboxIds.length !== 1) return out;
  const mailboxId = mailboxIds[0]!;
  const byId = new Map(labels.map((l) => [l.id as string, l]));
  const own = labels
    .filter((l) => l.mailboxId === mailboxId && l.type === 'user' && !l.systemId)
    .map((l) => ({ label: l, path: labelPath(l, byId) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const folders = usesFolders(mailboxes.get(mailboxId));
  for (const { label, path } of own) {
    if (label.systemId && NOT_MOVABLE.has(label.systemId)) continue;
    out.push({ id: `label:${label.id}`, label: path, group: folders ? 'Folders' : 'Labels' });
  }
  return out;
}

/**
 * Gmail label toggles: each user label of the threads' label mailboxes, checked when every target
 * thread in that mailbox carries it.
 */
export function labelOptions(
  threads: readonly ThreadSummary[],
  labels: readonly Label[],
  mailboxes: ReadonlyMap<string, Pick<Mailbox, 'id' | 'capabilities'> & { name?: string }>,
): PickerOption[] {
  const byId = new Map(labels.map((l) => [l.id as string, l]));
  const ids = mailboxIdsOf(threads).filter((id) => !usesFolders(mailboxes.get(id)));
  const many = ids.length > 1;
  const out: PickerOption[] = [];
  for (const mailboxId of ids) {
    const inMailbox = threads.filter((t) => t.mailboxId === mailboxId);
    const own = labels
      .filter((l) => l.mailboxId === mailboxId && l.type === 'user' && !l.systemId)
      .map((l) => ({ label: l, path: labelPath(l, byId) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    for (const { label, path } of own) {
      out.push({
        id: `label:${label.id}`,
        label: path,
        group: many ? (mailboxes.get(mailboxId)?.name ?? 'Labels') : 'Labels',
        checked: inMailbox.length > 0 && inMailbox.every((t) => t.labelIds.includes(label.id)),
      });
    }
  }
  return out;
}

/** True when the label picker should act as "Move to" (only folder mailboxes targeted). */
export function labelPickerMoves(
  threads: readonly ThreadSummary[],
  mailboxes: ReadonlyMap<string, Pick<Mailbox, 'capabilities'>>,
): boolean {
  const ids = mailboxIdsOf(threads);
  return ids.length > 0 && ids.every((id) => usesFolders(mailboxes.get(id)));
}
