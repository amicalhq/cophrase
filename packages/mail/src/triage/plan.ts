// SPDX-License-Identifier: AGPL-3.0-only

// From a triage command to per-message write intents, for one thread at a time, over the state
// the run locked. Threads expand to the messages known now; later mail is untouched.
//
// Label providers (Gmail) set memberships: archive removes Inbox, a move adds the target and
// removes Inbox, trash is `trash` plus removing Inbox (Gmail's trash drops it too; the explicit
// op keeps the Inbox membership's pending state backed by an op). Folder providers (Graph,
// IMAP) move each message from its current folder; sent mail and drafts stay where they are.
import type { SystemLabel } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { MailboxRow } from '../mappers.ts';
import type { WriteIntent } from '../writeback/outbox.ts';
import {
  effectivelyIn,
  systemLabels,
  type LabelInfo,
  type MessageState,
} from '../writeback/state.ts';
import { modelOf, type SkipReason, type TriageRun } from './run.ts';

export interface Plan {
  intents: WriteIntent[];
  /** Why the thread cannot take this change at all (e.g. no Archive folder). */
  skip?: SkipReason;
  /**
   * The system folder whose absence caused `skip` (a folder provider without an Archive
   * folder): the user is told, as the skip reason alone can't say what to fix.
   */
  missing?: 'archive';
}

/** Folders a folder-provider move never takes mail out of. */
const STAYS: ReadonlySet<SystemLabel> = new Set(['sent', 'draft']);

/** The folder a message is (effectively) in: Inbox first, else the first other folder. */
export function currentFolder(
  state: MessageState,
  labels: ReadonlyMap<Id<'lbl'>, LabelInfo>,
): LabelInfo | null {
  const folders = [...state.memberships.keys()]
    .filter((id) => effectivelyIn(state, id))
    .map((id) => labels.get(id))
    .filter((label): label is LabelInfo => label !== undefined)
    .sort(
      (a, b) =>
        Number(b.systemId === 'inbox') - Number(a.systemId === 'inbox') || (a.id < b.id ? -1 : 1),
    );
  return folders[0] ?? null;
}

function context(run: TriageRun, threadId: Id<'thr'>, mailbox: MailboxRow) {
  return {
    messages: run.messagesOf(threadId).filter((state) => !state.row.draft),
    system: systemLabels(run.labels, mailbox.id),
    model: modelOf(mailbox),
  };
}

/** Folder providers: move each movable message (not in `except`) to `target`. */
function moveAll(
  run: TriageRun,
  messages: MessageState[],
  target: LabelInfo,
  only?: (folder: LabelInfo) => boolean,
): WriteIntent[] {
  const intents: WriteIntent[] = [];
  for (const state of messages) {
    const folder = currentFolder(state, run.labels);
    if (!folder || folder.id === target.id) continue;
    if (folder.systemId && STAYS.has(folder.systemId)) continue;
    if (only && !only(folder)) continue;
    intents.push({ type: 'folder', messageId: state.row.id, from: folder.id, to: target.id });
  }
  return intents;
}

function setLabel(
  messages: MessageState[],
  label: LabelInfo | undefined,
  present: boolean,
): WriteIntent[] {
  if (!label) return [];
  return messages
    .filter((state) => effectivelyIn(state, label.id) !== present)
    .map((state) => ({ type: 'label', messageId: state.row.id, labelId: label.id, present }));
}

/** `archived: true` removes the thread from the Inbox; `false` brings it back. */
export function planArchive(
  run: TriageRun,
  threadId: Id<'thr'>,
  mailbox: MailboxRow,
  archived: boolean,
): Plan {
  const { messages, system, model } = context(run, threadId, mailbox);
  const inbox = system.get('inbox');
  if (!inbox) return { intents: [], skip: 'move_unsupported' };
  if (model === 'labels') {
    if (archived) return { intents: setLabel(messages, inbox, false) };
    const trash = system.get('trash');
    const spam = system.get('spam');
    const eligible = messages.filter(
      (state) =>
        !(trash && effectivelyIn(state, trash.id)) && !(spam && effectivelyIn(state, spam.id)),
    );
    return { intents: setLabel(eligible, inbox, true) };
  }
  if (archived) {
    const archive = system.get('archive');
    if (!archive) return { intents: [], skip: 'move_unsupported', missing: 'archive' };
    return {
      intents: moveAll(
        run,
        messages,
        archive,
        (folder) => folder.systemId !== 'trash' && folder.systemId !== 'spam',
      ),
    };
  }
  const archive = system.get('archive');
  if (!archive) return { intents: [] };
  return { intents: moveAll(run, messages, inbox, (folder) => folder.id === archive.id) };
}

/** `trashed: true` moves to Trash; `false` brings it back to the Inbox. */
export function planTrash(
  run: TriageRun,
  threadId: Id<'thr'>,
  mailbox: MailboxRow,
  trashed: boolean,
): Plan {
  const { messages, system, model } = context(run, threadId, mailbox);
  const trash = system.get('trash');
  const inbox = system.get('inbox');
  if (!trash || !inbox) return { intents: [], skip: 'move_unsupported' };
  if (model === 'labels') {
    if (trashed) {
      return {
        intents: [...setLabel(messages, trash, true), ...setLabel(messages, inbox, false)],
      };
    }
    const inTrash = messages.filter((state) => effectivelyIn(state, trash.id));
    return { intents: [...setLabel(inTrash, trash, false), ...setLabel(inTrash, inbox, true)] };
  }
  if (trashed) return { intents: moveAll(run, messages, trash) };
  return { intents: moveAll(run, messages, inbox, (folder) => folder.id === trash.id) };
}

export class InvalidTarget extends Error {}

/** Moves to a folder or label (Gmail: add it, leave the Inbox). Spam and Trash are moves too. */
export function planMove(
  run: TriageRun,
  threadId: Id<'thr'>,
  mailbox: MailboxRow,
  target: LabelInfo,
): Plan {
  if (target.systemId === 'trash') return planTrash(run, threadId, mailbox, true);
  const { messages, system, model } = context(run, threadId, mailbox);
  const inbox = system.get('inbox');
  if (!inbox) return { intents: [], skip: 'move_unsupported' };
  if (model === 'folders') return { intents: moveAll(run, messages, target) };
  if (target.systemId === 'inbox') {
    // Back to the Inbox from anywhere: out of Trash and Spam too.
    const trash = system.get('trash');
    const spam = system.get('spam');
    const inTrash = trash ? messages.filter((state) => effectivelyIn(state, trash.id)) : [];
    return {
      intents: [
        ...setLabel(inTrash, trash, false),
        ...setLabel(messages, spam, false),
        ...setLabel(messages, inbox, true),
      ],
    };
  }
  return { intents: [...setLabel(messages, target, true), ...setLabel(messages, inbox, false)] };
}

/** Whether a label can be the target of a move (not Sent, Drafts, Starred, All mail). */
export function movable(label: LabelInfo): boolean {
  return (
    !label.systemId || !['sent', 'draft', 'starred', 'all', 'important'].includes(label.systemId)
  );
}

/** Gmail labels (user labels only); folder providers have none. */
export function planLabels(
  run: TriageRun,
  threadId: Id<'thr'>,
  mailbox: MailboxRow,
  add: readonly LabelInfo[],
  remove: readonly LabelInfo[],
): Plan {
  const { messages, model } = context(run, threadId, mailbox);
  const own = (label: LabelInfo) => label.mailboxId === mailbox.id && label.type === 'user';
  const adding = add.filter(own);
  const removing = remove.filter(own);
  if (model === 'folders' || adding.length + removing.length === 0) {
    return { intents: [], skip: 'not_found' };
  }
  return {
    intents: [
      ...adding.flatMap((label) => setLabel(messages, label, true)),
      ...removing.flatMap((label) => setLabel(messages, label, false)),
    ],
  };
}

/**
 * App labels (user, filter and AI labels): local memberships on every message of the thread
 * but drafts, on every provider. `TriageRun.stage` applies them without a write-back op.
 */
export function planAppLabels(
  run: TriageRun,
  threadId: Id<'thr'>,
  add: readonly Id<'lbl'>[],
  remove: readonly Id<'lbl'>[],
): WriteIntent[] {
  const messages = run.messagesOf(threadId).filter((state) => !state.row.draft);
  const intents = (ids: readonly Id<'lbl'>[], present: boolean): WriteIntent[] =>
    ids
      .filter((id) => run.appLabels.has(id))
      .flatMap((labelId) =>
        messages
          .filter((state) => effectivelyIn(state, labelId) !== present)
          .map((state) => ({ type: 'label' as const, messageId: state.row.id, labelId, present })),
      );
  return [...intents(add, true), ...intents(remove, false)];
}

/**
 * Read: a thread marked read marks every unread message read; marked unread, only its latest
 * message (as the list shows it). Star: starring stars the latest message; unstarring clears
 * every starred one. Message targets set exactly those messages.
 */
export function planFlag(
  run: TriageRun,
  target: { threadId: Id<'thr'> } | { messageId: Id<'msg'> },
  attribute: 'unread' | 'starred',
  value: boolean,
): Plan {
  if ('messageId' in target) {
    const state = run.messages.get(target.messageId);
    return { intents: state ? [{ type: 'flag', messageId: state.row.id, attribute, value }] : [] };
  }
  const messages = run.messagesOf(target.threadId).filter((state) => !state.row.draft);
  const latestOnly = (attribute === 'unread' && value) || (attribute === 'starred' && value);
  const chosen = latestOnly ? messages.slice(-1) : messages;
  return {
    intents: chosen
      .filter((state) => state.row[attribute] !== value)
      .map((state) => ({ type: 'flag', messageId: state.row.id, attribute, value })),
  };
}
