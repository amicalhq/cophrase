// SPDX-License-Identifier: AGPL-3.0-only

// What a pending triage command does to a thread summary, so the list can show it before the
// server confirms. Mirrors the server's plans: label providers (Gmail) change memberships,
// folder providers (Graph, IMAP) move the thread's messages from folder to folder; Sent and
// Drafts stay where they are.
import {
  MAIL_COMMANDS,
  type Label,
  type Mailbox,
  type SystemLabel,
  type ThreadState,
  type ThreadSummary,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

type ThreadId = Id<'thr'>;
type LabelId = Id<'lbl'>;
type UndoGroup = { undoGroupId?: Id<'udg'> | undefined };

/** The triage commands the client sends, with their payloads. */
export type TriageCommand =
  | {
      type: typeof MAIL_COMMANDS.archive;
      payload: { threadIds: ThreadId[]; archived: boolean; done?: boolean } & UndoGroup;
    }
  | {
      type: typeof MAIL_COMMANDS.trash;
      payload: { threadIds: ThreadId[]; trashed: boolean } & UndoGroup;
    }
  | {
      type: typeof MAIL_COMMANDS.move;
      payload: { threadIds: ThreadId[]; labelId: LabelId } & UndoGroup;
    }
  | {
      type: typeof MAIL_COMMANDS.setLabels;
      payload: { threadIds: ThreadId[]; add: LabelId[]; remove: LabelId[] } & UndoGroup;
    }
  | {
      type: typeof MAIL_COMMANDS.setRead;
      payload: { threadIds: ThreadId[]; read: boolean } & UndoGroup;
    }
  | {
      type: typeof MAIL_COMMANDS.setStarred;
      payload: { threadIds: ThreadId[]; starred: boolean } & UndoGroup;
    }
  | {
      type: typeof MAIL_COMMANDS.snooze;
      payload: { threadIds: ThreadId[]; until: string | null } & UndoGroup;
    };

export type TriageCommandType = TriageCommand['type'];

/** Commands that take mail out of (or back into) folders: unavailable without IMAP MOVE. */
export const MOVING_COMMANDS: ReadonlySet<string> = new Set([
  MAIL_COMMANDS.archive,
  MAIL_COMMANDS.trash,
  MAIL_COMMANDS.move,
  MAIL_COMMANDS.snooze,
]);

/** Labels and mailboxes, for resolving system labels per mailbox. */
export interface LabelContext {
  labels: ReadonlyMap<string, Pick<Label, 'id' | 'mailboxId' | 'systemId' | 'type'>>;
  mailboxes: ReadonlyMap<string, Pick<Mailbox, 'id' | 'capabilities'>>;
}

/** System labels by mailbox, built once per context. */
export class SystemLabels {
  readonly #byMailbox = new Map<string, Map<SystemLabel, LabelId>>();
  readonly #system = new Map<string, SystemLabel>();
  readonly context: LabelContext;

  constructor(context: LabelContext) {
    this.context = context;
    for (const label of context.labels.values()) {
      if (!label.systemId || !label.mailboxId) continue;
      this.#system.set(label.id, label.systemId);
      let map = this.#byMailbox.get(label.mailboxId);
      if (!map) {
        map = new Map();
        this.#byMailbox.set(label.mailboxId, map);
      }
      map.set(label.systemId, label.id);
    }
  }

  get(mailboxId: string, systemId: SystemLabel): LabelId | undefined {
    return this.#byMailbox.get(mailboxId)?.get(systemId);
  }

  systemOf(labelId: string): SystemLabel | undefined {
    return this.#system.get(labelId);
  }

  /** Folder providers (Graph, IMAP) move mail between exclusive folders. */
  folders(mailboxId: string): boolean {
    const mailbox = this.context.mailboxes.get(mailboxId);
    return mailbox ? !mailbox.capabilities.multiLabel : false;
  }
}

/** The attributes triage changes; what undo restores. */
export type TriageState = Pick<ThreadSummary, 'labelIds' | 'unreadCount' | 'starred'>;

export function triageState(thread: ThreadSummary): TriageState {
  return { labelIds: thread.labelIds, unreadCount: thread.unreadCount, starred: thread.starred };
}

const STAYS: ReadonlySet<SystemLabel> = new Set(['sent', 'draft', 'starred', 'important']);

function withLabels(thread: ThreadSummary, labelIds: LabelId[]): ThreadSummary {
  const unique = [...new Set(labelIds)];
  if (
    unique.length === thread.labelIds.length &&
    unique.every((id, i) => thread.labelIds[i] === id)
  )
    return thread;
  return { ...thread, labelIds: unique };
}

function add(ids: readonly LabelId[], id: LabelId | undefined): LabelId[] {
  return id === undefined || ids.includes(id) ? [...ids] : [...ids, id];
}

function remove(ids: readonly LabelId[], id: LabelId | undefined): LabelId[] {
  return id === undefined ? [...ids] : ids.filter((x) => x !== id);
}

/** Folder providers: every movable folder of the thread becomes `target`. */
function moveFolders(
  thread: ThreadSummary,
  system: SystemLabels,
  target: LabelId,
  only: (labelId: LabelId, systemId: SystemLabel | undefined) => boolean = () => true,
): ThreadSummary {
  let moved = false;
  const kept: LabelId[] = [];
  for (const id of thread.labelIds) {
    const systemId = system.systemOf(id);
    if ((systemId && STAYS.has(systemId)) || !only(id, systemId)) kept.push(id);
    else moved = true;
  }
  return moved ? withLabels(thread, [...kept, target]) : thread;
}

function archive(thread: ThreadSummary, system: SystemLabels, archived: boolean): ThreadSummary {
  const m = thread.mailboxId;
  const inbox = system.get(m, 'inbox');
  if (!inbox) return thread;
  const trash = system.get(m, 'trash');
  const spam = system.get(m, 'spam');
  if (!system.folders(m)) {
    if (archived) return withLabels(thread, remove(thread.labelIds, inbox));
    if (thread.labelIds.some((id) => id === trash || id === spam)) return thread;
    return withLabels(thread, add(thread.labelIds, inbox));
  }
  const archiveFolder = system.get(m, 'archive');
  if (!archiveFolder) return thread;
  if (archived)
    return moveFolders(thread, system, archiveFolder, (id) => id !== trash && id !== spam);
  return moveFolders(thread, system, inbox, (id) => id === archiveFolder);
}

function trash(thread: ThreadSummary, system: SystemLabels, trashed: boolean): ThreadSummary {
  const m = thread.mailboxId;
  const trashLabel = system.get(m, 'trash');
  const inbox = system.get(m, 'inbox');
  if (!trashLabel || !inbox) return thread;
  if (!system.folders(m)) {
    if (trashed) return withLabels(thread, remove(add(thread.labelIds, trashLabel), inbox));
    if (!thread.labelIds.includes(trashLabel)) return thread;
    return withLabels(thread, add(remove(thread.labelIds, trashLabel), inbox));
  }
  if (trashed) return moveFolders(thread, system, trashLabel);
  return moveFolders(thread, system, inbox, (id) => id === trashLabel);
}

function move(thread: ThreadSummary, system: SystemLabels, target: LabelId): ThreadSummary {
  const m = thread.mailboxId;
  const targetSystem = system.systemOf(target);
  if (targetSystem === 'trash') return trash(thread, system, true);
  const inbox = system.get(m, 'inbox');
  if (!inbox) return thread;
  if (system.folders(m)) return moveFolders(thread, system, target);
  if (targetSystem === 'inbox') {
    let ids = remove(thread.labelIds, system.get(m, 'trash'));
    ids = remove(ids, system.get(m, 'spam'));
    return withLabels(thread, add(ids, inbox));
  }
  return withLabels(thread, remove(add(thread.labelIds, target), inbox));
}

/**
 * The summary as it will be once `command` applies; `thread` is returned unchanged when the
 * command does not touch it (another mailbox's move target, an unknown label).
 */
export function applyOptimistic(
  command: TriageCommand,
  thread: ThreadSummary,
  system: SystemLabels,
): ThreadSummary {
  switch (command.type) {
    case MAIL_COMMANDS.archive:
      return archive(thread, system, command.payload.archived);
    case MAIL_COMMANDS.snooze:
      return archive(thread, system, command.payload.until !== null);
    case MAIL_COMMANDS.trash:
      return trash(thread, system, command.payload.trashed);
    case MAIL_COMMANDS.move: {
      const label = system.context.labels.get(command.payload.labelId);
      if (!label || label.mailboxId !== thread.mailboxId) return thread;
      return move(thread, system, command.payload.labelId);
    }
    case MAIL_COMMANDS.setLabels: {
      if (system.folders(thread.mailboxId)) return thread;
      const own = (id: LabelId) => {
        const label = system.context.labels.get(id);
        return label?.mailboxId === thread.mailboxId && label.type === 'user';
      };
      let ids = [...thread.labelIds];
      for (const id of command.payload.add.filter(own)) ids = add(ids, id);
      for (const id of command.payload.remove.filter(own)) ids = remove(ids, id);
      return withLabels(thread, ids);
    }
    case MAIL_COMMANDS.setRead: {
      // Read marks every message read; unread marks only the latest one.
      const unreadCount = command.payload.read ? 0 : Math.max(1, thread.unreadCount);
      return unreadCount === thread.unreadCount ? thread : { ...thread, unreadCount };
    }
    case MAIL_COMMANDS.setStarred: {
      const { starred } = command.payload;
      const label = system.get(thread.mailboxId, 'starred');
      const labelIds = starred ? add(thread.labelIds, label) : remove(thread.labelIds, label);
      if (thread.starred === starred && labelIds.length === thread.labelIds.length) return thread;
      return { ...thread, starred, labelIds };
    }
  }
}

/** The per-user thread state triage changes (Done and Snoozed views read it). */
export type TriageThreadState = Pick<ThreadState, 'snoozedUntil' | 'doneAt'>;

/**
 * How `command` changes the thread's state, as the server does: done records `doneAt` and
 * clears a snooze, snooze sets `snoozedUntil` (unsnoozing keeps `doneAt`), back to the Inbox
 * clears both, trash and moves clear a snooze. Undefined when the state is untouched.
 */
export function optimisticState(
  command: TriageCommand,
  now: Date = new Date(),
  system?: SystemLabels,
): Partial<TriageThreadState> | undefined {
  const movesToInbox =
    command.type === MAIL_COMMANDS.move && system?.systemOf(command.payload.labelId) === 'inbox';
  switch (command.type) {
    case MAIL_COMMANDS.archive:
      if (!command.payload.archived) return { doneAt: null, snoozedUntil: null };
      return command.payload.done ? { doneAt: now.toISOString(), snoozedUntil: null } : undefined;
    case MAIL_COMMANDS.snooze:
      return command.payload.until === null
        ? { snoozedUntil: null }
        : { snoozedUntil: command.payload.until, doneAt: null };
    case MAIL_COMMANDS.trash:
      return { snoozedUntil: null };
    case MAIL_COMMANDS.move:
      return movesToInbox ? { snoozedUntil: null, doneAt: null } : { snoozedUntil: null };
    default:
      return undefined;
  }
}

/** Undo: the thread's triage attributes as they were before the undone command. */
export function restoreState(thread: ThreadSummary, before: TriageState): ThreadSummary {
  return { ...thread, ...before };
}
