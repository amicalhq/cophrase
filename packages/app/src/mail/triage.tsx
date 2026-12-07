// SPDX-License-Identifier: AGPL-3.0-only

// Triage in the app: the dispatcher behind every triage key, button and palette action, the
// move/label/snooze pickers, the bulk selection bar, auto-advance in the reader, and the prompts
// for read-only mailboxes. Commands go through the store's outbox; the lists show them at once.
import {
  canAllowChanges,
  labelOptions,
  labelPickerMoves,
  localTimeZone,
  moveOptions,
  parseTargetOption,
  partitionTargets,
  setPickerHost,
  setTriageDispatcher,
  snoozePresets,
  formatSnoozeTime,
  type MoveSystemTarget,
  type PickerHost,
  type PickerKind,
  type PickerOption,
  type ThreadList,
  type ThreadListSource,
  type TriageActionId,
  type TriageContext,
  type TriageDispatcher,
  type TriagePart,
  type UndoEntry,
} from '@cophrase/client';
import { MAIL_COMMANDS, type Mailbox, type ThreadSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { toast } from '@cophrase/ui';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { openPalette, selection } from '../keyboard/engine.ts';
import { promptAllowChanges } from './allow-changes.ts';
import { existingMailStore, mailStore } from './store.ts';
import { reportOutcomes, showActionToast, showBlocked } from './triage-feedback.ts';

type ThreadId = Id<'thr'>;

// ---- The list and reader on screen ------------------------------------------------------------

/** What the mail list on screen offers the triage layer. */
export interface ActiveList {
  source: ThreadListSource;
  /** Rows in the list (as shown). */
  total: () => number;
  /** Loaded thread ids in order, for ranges. */
  loaded: () => ThreadId[];
  /** The thread to open after `threadId` leaves the list, if any. */
  nextAfter: (threadId: ThreadId) => ThreadId | undefined;
  /** Open a thread in the reader, or close it. */
  open: (threadId: ThreadId | undefined) => void;
}

let active: ActiveList | undefined;
const activeListeners = new Set<() => void>();

export function registerActiveList(list: ActiveList): () => void {
  active = list;
  for (const listener of activeListeners) listener();
  return () => {
    if (active !== list) return;
    active = undefined;
    for (const listener of activeListeners) listener();
  };
}

export function useActiveList(): ActiveList | undefined {
  return useSyncExternalStore(
    (listener) => {
      activeListeners.add(listener);
      return () => activeListeners.delete(listener);
    },
    () => active,
  );
}

/** Registers the list on screen with the triage layer while mounted. */
export function useTriageList({
  list,
  source,
  total,
  openThread,
}: {
  /** The list's rows by index (a windowed list, or a paged one's loaded rows). */
  list: Pick<ThreadList, 'rowAt' | 'indexOf'>;
  source: ThreadListSource;
  total: number;
  openThread: (threadId: ThreadId | undefined) => void;
}) {
  const ref = useRef({ total, openThread });
  ref.current = { total, openThread };
  useEffect(
    () =>
      registerActiveList({
        source,
        total: () => ref.current.total,
        loaded: () => {
          const out: ThreadId[] = [];
          for (let i = 0; i < ref.current.total; i++) {
            const row = list.rowAt(i);
            if (row) out.push(row.id);
          }
          return out;
        },
        nextAfter: (threadId) => {
          const index = list.indexOf(threadId);
          if (index === undefined) return undefined;
          return (list.rowAt(index + 1) ?? list.rowAt(index - 1))?.id;
        },
        open: (threadId) => ref.current.openThread(threadId),
      }),
    [list, source],
  );
}

/** Server rows of threads selected beyond the loaded rows ("Select all"), until it clears. */
const extra = new Map<ThreadId, ThreadSummary>();
selection.subscribe(() => {
  if (selection.get().size === 0) extra.clear();
});

export function rememberThreads(threads: readonly ThreadSummary[]) {
  for (const thread of threads) extra.set(thread.id, thread);
}

/** The server's rows for these ids (commands are built on these). */
export function baseRowsOf(ids: readonly ThreadId[]): ThreadSummary[] {
  const store = mailStore();
  const out: ThreadSummary[] = [];
  for (const id of ids) {
    const row = store.threads.base(id) ?? extra.get(id);
    if (row) out.push(row);
  }
  return out;
}

/** The summaries for these ids as shown (pending changes applied once). */
export function summariesOf(ids: readonly ThreadId[]): ThreadSummary[] {
  const outbox = mailStore().outbox;
  return baseRowsOf(ids).map((row) => outbox.apply(row));
}

function mailboxMap(): ReadonlyMap<string, Mailbox> {
  return mailStore().mailboxes.state;
}

// ---- Running actions ----------------------------------------------------------------------------

interface Perform {
  label: string;
  threads: readonly ThreadSummary[];
  /** Takes mail out of folders (unavailable without IMAP MOVE). */
  moving: boolean;
  /** Takes threads out of the list on screen (auto-advance applies in the reader). */
  removes: boolean;
  parts: (threads: readonly ThreadSummary[]) => TriagePart[];
  context: TriageContext;
}

function perform({ label, threads, moving, removes, parts, context }: Perform) {
  const store = mailStore();
  const { allowed, blocked } = partitionTargets(threads, mailboxMap(), moving);
  if (blocked.length > 0) {
    const readOnly = blocked.filter((b) => b.reason === 'no_write_access');
    const promptable = readOnly.filter((b) => {
      const mailbox = mailboxMap().get(b.mailboxId);
      return mailbox !== undefined && canAllowChanges(mailbox);
    });
    if (allowed.length === 0 && promptable.length === blocked.length) {
      promptAllowChanges(promptable.map((b) => b.mailboxId));
    } else {
      showBlocked(blocked.map((b) => ({ mailboxId: b.mailboxId, reason: b.reason })));
    }
  }
  if (allowed.length === 0) return;
  const built = parts(allowed).filter((part) => part.threads.length > 0);
  if (built.length === 0) return;

  // Auto-advance: pick the next thread before the open one leaves the list.
  const open = context.openThreadId;
  const list = active;
  let next: ThreadId | undefined;
  const advancing =
    removes &&
    context.scope === 'reader' &&
    open !== undefined &&
    list !== undefined &&
    built.some((part) => part.threads.some((t) => t.id === open));
  if (advancing) next = list.nextAfter(open);

  const run = store.triage.run({ label, parts: built });
  if (!run) return;
  if (context.fromSelection) selection.clear();
  if (advancing) list.open(next);
  showActionToast(run.entry, undo);
  const mailboxes = new Map(
    built.flatMap((p) => p.threads.map((t) => [t.id as string, t.mailboxId])),
  );
  const type = built[0]!.command([], undefined).type;
  void run.settled.then((outcomes) => reportOutcomes(outcomes, (id) => mailboxes.get(id), type));
}

/**
 * Marks a thread read because it was read in the reader: no toast and no undo entry. Skipped
 * for mailboxes that can't take changes (nothing to prompt about here).
 */
export function markThreadRead(threadId: ThreadId) {
  const store = mailStore();
  const base = baseRowsOf([threadId]);
  const shown = summariesOf([threadId]);
  if (base.length === 0 || shown.every((t) => t.unreadCount === 0)) return;
  const { allowed } = partitionTargets(base, mailboxMap(), false);
  if (allowed.length === 0) return;
  const run = store.triage.run({
    label: 'Marked as read',
    undoable: false,
    parts: single((threadIds, undoGroupId) => ({
      type: MAIL_COMMANDS.setRead,
      payload: { threadIds, read: true, ...group(undoGroupId) },
    }))(allowed),
  });
  if (!run) return;
  const mailboxes = new Map(allowed.map((t) => [t.id as string, t.mailboxId]));
  void run.settled.then((outcomes) =>
    reportOutcomes(outcomes, (id) => mailboxes.get(id), MAIL_COMMANDS.setRead),
  );
}

function undo(entry?: UndoEntry) {
  const store = mailStore();
  const undone = store.triage.undo(entry);
  if (!undone) {
    toast('Nothing to undo', { id: 'triage-action' });
    return;
  }
  toast(`Undid: ${undone.entry.label}`, { id: 'triage-action', duration: 4000 });
  void undone.settled.then((outcome) =>
    reportOutcomes(
      [outcome],
      (id) => store.threads.base(id as ThreadId)?.mailboxId ?? extra.get(id as ThreadId)?.mailboxId,
      MAIL_COMMANDS.undo,
    ),
  );
}

const single =
  (command: TriagePart['command']) =>
  (threads: readonly ThreadSummary[]): TriagePart[] => [{ threads, command }];

const group = (undoGroupId: Id<'udg'> | undefined) => (undoGroupId ? { undoGroupId } : {});

/** Commands for a move target, resolved per mailbox. */
export function moveParts(
  threads: readonly ThreadSummary[],
  target: { kind: 'system'; system: MoveSystemTarget } | { kind: 'label'; labelId: Id<'lbl'> },
): TriagePart[] {
  const store = mailStore();
  if (target.kind === 'label') {
    const label = store.labels.state.get(target.labelId);
    if (!label) return [];
    return [
      {
        threads: threads.filter((t) => t.mailboxId === label.mailboxId),
        command: (threadIds, undoGroupId) => ({
          type: MAIL_COMMANDS.move,
          payload: { threadIds, labelId: target.labelId, ...group(undoGroupId) },
        }),
      },
    ];
  }
  if (target.system === 'archive') {
    return single((threadIds, undoGroupId) => ({
      type: MAIL_COMMANDS.archive,
      payload: { threadIds, archived: true, ...group(undoGroupId) },
    }))(threads);
  }
  if (target.system === 'trash') {
    return single((threadIds, undoGroupId) => ({
      type: MAIL_COMMANDS.trash,
      payload: { threadIds, trashed: true, ...group(undoGroupId) },
    }))(threads);
  }
  const system = store.systemLabels();
  const byMailbox = new Map<string, ThreadSummary[]>();
  for (const thread of threads) {
    const list = byMailbox.get(thread.mailboxId) ?? [];
    list.push(thread);
    byMailbox.set(thread.mailboxId, list);
  }
  const out: TriagePart[] = [];
  for (const [mailboxId, inMailbox] of byMailbox) {
    const labelId = system.get(mailboxId, target.system);
    if (!labelId) continue;
    out.push({
      threads: inMailbox,
      command: (threadIds, undoGroupId) => ({
        type: MAIL_COMMANDS.move,
        payload: { threadIds, labelId, ...group(undoGroupId) },
      }),
    });
  }
  return out;
}

const SYSTEM_TITLES: Record<MoveSystemTarget, string> = {
  inbox: 'Moved to Inbox',
  archive: 'Archived',
  spam: 'Reported as spam',
  trash: 'Moved to Trash',
};

function viewLabel(view: string | undefined): Id<'lbl'> | undefined {
  return view?.startsWith('label:') ? (view.slice(6) as Id<'lbl'>) : undefined;
}

/** Runs one triage action for its context. */
export function runTriage(actionId: TriageActionId, context: TriageContext) {
  if (actionId === 'undo') return undo();
  // Decisions (star or unstar, read or unread) follow what is shown; commands use server rows.
  const threads = summariesOf(context.threadIds);
  if (threads.length === 0) return;
  const base = { threads: baseRowsOf(context.threadIds), context };
  switch (actionId) {
    case 'thread.move':
      return openPalette('move');
    case 'thread.label':
      return openPalette('label');
    case 'thread.snooze':
      return openPalette('snooze');
    case 'thread.done':
      return perform({
        ...base,
        label: 'Marked done',
        moving: true,
        removes: true,
        parts: single((threadIds, undoGroupId) => ({
          type: MAIL_COMMANDS.archive,
          payload: { threadIds, archived: true, done: true, ...group(undoGroupId) },
        })),
      });
    case 'thread.archive':
      return perform({
        ...base,
        label: 'Archived',
        moving: true,
        removes: true,
        parts: (t) => moveParts(t, { kind: 'system', system: 'archive' }),
      });
    case 'thread.unarchive':
      return perform({
        ...base,
        label: 'Moved to Inbox',
        moving: true,
        removes: context.view !== 'inbox',
        parts: single((threadIds, undoGroupId) => ({
          type: MAIL_COMMANDS.archive,
          payload: { threadIds, archived: false, ...group(undoGroupId) },
        })),
      });
    case 'thread.trash': {
      const restoring = context.view === 'trash';
      return perform({
        ...base,
        label: restoring ? 'Restored from Trash' : 'Moved to Trash',
        moving: true,
        removes: true,
        parts: single((threadIds, undoGroupId) => ({
          type: MAIL_COMMANDS.trash,
          payload: { threadIds, trashed: !restoring, ...group(undoGroupId) },
        })),
      });
    }
    case 'thread.spam': {
      const notSpam = context.view === 'spam';
      return perform({
        ...base,
        label: notSpam ? 'Not spam' : 'Reported as spam',
        moving: true,
        removes: true,
        parts: (t) => moveParts(t, { kind: 'system', system: notSpam ? 'inbox' : 'spam' }),
      });
    }
    case 'thread.remove_label': {
      const labelId = viewLabel(context.view);
      const label = labelId ? mailStore().labels.state.get(labelId) : undefined;
      if (!label) return;
      const folders = !mailboxMap().get(label.mailboxId ?? '')?.capabilities.multiLabel;
      return perform({
        ...base,
        label: `Removed “${label.name}”`,
        moving: folders,
        removes: true,
        parts: (t) =>
          folders
            ? moveParts(t, { kind: 'system', system: 'archive' })
            : [
                {
                  threads: t.filter((x) => x.mailboxId === label.mailboxId),
                  command: (threadIds, undoGroupId) => ({
                    type: MAIL_COMMANDS.setLabels,
                    payload: { threadIds, add: [], remove: [label.id], ...group(undoGroupId) },
                  }),
                },
              ],
      });
    }
    case 'thread.star': {
      const starred = !threads.every((t) => t.starred);
      return perform({
        ...base,
        label: starred ? 'Starred' : 'Unstarred',
        moving: false,
        removes: !starred && context.view === 'starred',
        parts: single((threadIds, undoGroupId) => ({
          type: MAIL_COMMANDS.setStarred,
          payload: { threadIds, starred, ...group(undoGroupId) },
        })),
      });
    }
    case 'thread.read_toggle':
    case 'thread.mark_read':
    case 'thread.mark_unread': {
      const read =
        actionId === 'thread.mark_read'
          ? true
          : actionId === 'thread.mark_unread'
            ? false
            : threads.some((t) => t.unreadCount > 0);
      return perform({
        ...base,
        label: read ? 'Marked as read' : 'Marked as unread',
        moving: false,
        removes: read && context.view === 'unread',
        parts: single((threadIds, undoGroupId) => ({
          type: MAIL_COMMANDS.setRead,
          payload: { threadIds, read, ...group(undoGroupId) },
        })),
      });
    }
  }
}

const dispatcher: TriageDispatcher = {
  canDispatch(actionId, context) {
    if (actionId === 'undo') return existingMailStore()?.triage.canUndo() ?? false;
    if (actionId === 'thread.remove_label') return viewLabel(context.view) !== undefined;
    return true;
  },
  dispatch: runTriage,
};

// ---- Pickers ------------------------------------------------------------------------------------

/** Choosing "Custom…" in the snooze picker opens this dialog's state. */
let customSnooze: TriageContext | null = null;
const customListeners = new Set<() => void>();
export function setCustomSnooze(next: TriageContext | null) {
  customSnooze = next;
  for (const listener of customListeners) listener();
}
export function useCustomSnooze(): TriageContext | null {
  return useSyncExternalStore(
    (listener) => {
      customListeners.add(listener);
      return () => customListeners.delete(listener);
    },
    () => customSnooze,
  );
}

/** Snooze the context's threads until `until` (null: back to the Inbox now). */
export function snooze(context: TriageContext, until: Date | null, label?: string) {
  const threads = baseRowsOf(context.threadIds);
  perform({
    threads,
    context,
    label:
      label ??
      (until
        ? `Snoozed until ${formatSnoozeTime(until, new Date(), localTimeZone())}`
        : 'Unsnoozed'),
    moving: true,
    removes: until !== null,
    parts: single((threadIds, undoGroupId) => ({
      type: MAIL_COMMANDS.snooze,
      payload: { threadIds, until: until ? until.toISOString() : null, ...group(undoGroupId) },
    })),
  });
}

function mailboxNames(): Map<string, Mailbox & { name: string }> {
  const store = mailStore();
  const out = new Map<string, Mailbox & { name: string }>();
  for (const mailbox of store.mailboxes.state.values()) {
    const preference = store.preferences.state.get(mailbox.id);
    out.set(mailbox.id, {
      ...mailbox,
      name: preference?.displayName?.trim() || mailbox.displayName || mailbox.address,
    });
  }
  return out;
}

const pickerHost: PickerHost = {
  title(kind, context) {
    if (kind === 'snooze') return 'Snooze until';
    if (kind === 'move') return 'Move to';
    return labelPickerMoves(summariesOf(context.threadIds), mailboxMap()) ? 'Move to' : 'Label as';
  },
  options(kind, context): PickerOption[] {
    const threads = summariesOf(context.threadIds);
    const labels = [...mailStore().labels.state.values()];
    if (kind === 'snooze') {
      const now = new Date();
      const zone = localTimeZone();
      return [
        ...snoozePresets(now, zone).map((preset) => ({
          id: `at:${preset.until.toISOString()}`,
          label: preset.label,
          detail: formatSnoozeTime(preset.until, now, zone),
          group: 'Snooze until',
          keywords: ['later', 'remind'],
        })),
        {
          id: 'custom',
          label: 'Pick a date and time…',
          group: 'Snooze until',
          keywords: ['custom', 'date', 'time'],
        },
      ];
    }
    if (kind === 'move' || labelPickerMoves(threads, mailboxMap()))
      return moveOptions(threads, labels, mailboxMap());
    return labelOptions(threads, labels, mailboxNames());
  },
  choose(kind: PickerKind, optionId, context) {
    if (kind === 'snooze') {
      if (optionId === 'custom') {
        setCustomSnooze(context);
        return;
      }
      if (optionId.startsWith('at:')) snooze(context, new Date(optionId.slice(3)));
      return;
    }
    const threads = summariesOf(context.threadIds);
    const target = parseTargetOption(optionId);
    if (!target) return;
    const moves = kind === 'move' || labelPickerMoves(threads, mailboxMap());
    if (moves) {
      const labelName =
        target.kind === 'label' ? mailStore().labels.state.get(target.labelId)?.name : undefined;
      perform({
        threads: baseRowsOf(context.threadIds),
        context,
        label:
          target.kind === 'system'
            ? SYSTEM_TITLES[target.system]
            : `Moved to “${labelName ?? 'label'}”`,
        moving: true,
        removes: !(
          target.kind === 'system' &&
          target.system === 'inbox' &&
          context.view === 'inbox'
        ),
        parts: (t) => moveParts(t, target),
      });
      return;
    }
    if (target.kind !== 'label') return;
    const label = mailStore().labels.state.get(target.labelId);
    if (!label) return;
    const inMailbox = threads.filter((t) => t.mailboxId === label.mailboxId);
    const has = inMailbox.length > 0 && inMailbox.every((t) => t.labelIds.includes(label.id));
    perform({
      threads: baseRowsOf(inMailbox.map((t) => t.id)),
      context,
      label: has ? `Removed “${label.name}”` : `Labeled “${label.name}”`,
      moving: false,
      removes: has && context.view === `label:${label.id}`,
      parts: single((threadIds, undoGroupId) => ({
        type: MAIL_COMMANDS.setLabels,
        payload: {
          threadIds,
          add: has ? [] : [label.id],
          remove: has ? [label.id] : [],
          ...group(undoGroupId),
        },
      })),
    });
  },
};

/** Installs the triage dispatcher and picker host for the app's lifetime. */
export function useTriage() {
  useEffect(() => setTriageDispatcher(dispatcher), []);
  useEffect(() => setPickerHost(pickerHost), []);
}
