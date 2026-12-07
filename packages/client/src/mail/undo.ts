// SPDX-License-Identifier: AGPL-3.0-only

// Triage actions over the outbox: commands split at the server's per-command limit under one
// undo group, and the undo stack. Undo is an inverse command (`mail.command.undo`), not a delay.
import {
  MAIL_COMMANDS,
  MAX_TRIAGE_TARGETS,
  type ApiError,
  type ThreadSummary,
  type TriageResult,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import {
  applyOptimistic,
  optimisticState,
  type SystemLabels,
  type TriageCommand,
} from './optimistic.ts';
import type { OutboxOutcome, OverlayThreadState, TriageOutbox } from './outbox.ts';

type ThreadId = Id<'thr'>;

/** One part of an action: threads and the command that applies to them (built per chunk). */
export interface TriagePart {
  threads: readonly ThreadSummary[];
  command: (threadIds: ThreadId[], undoGroupId: Id<'udg'> | undefined) => TriageCommand;
}

export interface TriageAction {
  /** Shown in the toast and the undo stack, e.g. "Marked done". */
  label: string;
  parts: readonly TriagePart[];
  /** Pushed on the undo stack. Default true. */
  undoable?: boolean;
}

export interface UndoEntry {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly commandIds: readonly Id<'cmd'>[];
  readonly undoGroupId: Id<'udg'> | undefined;
}

export interface TriageRun {
  entry: UndoEntry;
  /** Every command's outcome, once all have settled. */
  settled: Promise<OutboxOutcome[]>;
}

export interface TriageConfig {
  outbox: TriageOutbox;
  /** System labels per mailbox for the optimistic overlay. */
  system: () => SystemLabels;
  /** A thread's state (done, snooze) as shown now, for undo. */
  stateOf?: (threadId: ThreadId) => OverlayThreadState | undefined;
  /** Undo groups kept. Default 20. */
  undoLimit?: number;
}

export interface Triage {
  run(action: TriageAction): TriageRun | undefined;
  /** Undo the latest action, or `entry`. Resolves with the undo command's outcome. */
  undo(entry?: UndoEntry): { entry: UndoEntry; settled: Promise<OutboxOutcome> } | undefined;
  canUndo(): boolean;
  stack(): readonly UndoEntry[];
  subscribe(listener: () => void): () => void;
}

/** What one action changed on a thread, as shown: undo reverts exactly these fields. */
interface ThreadChange {
  added: Id<'lbl'>[];
  removed: Id<'lbl'>[];
  /** Before-values of the flags the action changed. */
  unread?: boolean;
  starred?: boolean;
  /** Before-values of the state fields the action changed. */
  state: Partial<OverlayThreadState>;
}

interface StackItem extends UndoEntry {
  before: Map<ThreadId, ThreadSummary>;
  changes: Map<ThreadId, ThreadChange>;
}

function diff(
  shown: ThreadSummary,
  after: ThreadSummary,
  stateBefore: OverlayThreadState,
  statePatch: Partial<OverlayThreadState> | undefined,
): ThreadChange {
  const change: ThreadChange = {
    added: after.labelIds.filter((id) => !shown.labelIds.includes(id)),
    removed: shown.labelIds.filter((id) => !after.labelIds.includes(id)),
    state: {},
  };
  if (shown.unreadCount > 0 !== after.unreadCount > 0) change.unread = shown.unreadCount > 0;
  if (shown.starred !== after.starred) change.starred = shown.starred;
  for (const key of ['snoozedUntil', 'doneAt'] as const) {
    if (statePatch && key in statePatch && statePatch[key] !== stateBefore[key])
      change.state[key] = stateBefore[key];
  }
  return change;
}

/** Reverts a recorded change on top of the thread as it is now. */
function revert(thread: ThreadSummary, change: ThreadChange): ThreadSummary {
  let labelIds = thread.labelIds.filter((id) => !change.added.includes(id));
  for (const id of change.removed) if (!labelIds.includes(id)) labelIds = [...labelIds, id];
  return {
    ...thread,
    labelIds,
    ...(change.unread !== undefined
      ? { unreadCount: change.unread ? Math.max(1, thread.unreadCount) : 0 }
      : {}),
    ...(change.starred !== undefined ? { starred: change.starred } : {}),
  };
}

/** Splits into chunks of at most `size`. */
export function chunk<T>(items: readonly T[], size = MAX_TRIAGE_TARGETS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createTriage(config: TriageConfig): Triage {
  const { outbox } = config;
  const undoLimit = config.undoLimit ?? 20;
  let stack: StackItem[] = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    run(action) {
      const chunks = action.parts.flatMap((part) =>
        chunk(dedupe(part.threads)).map((threads) => ({ part, threads })),
      );
      if (chunks.length === 0) return undefined;
      const undoGroupId = chunks.length > 1 ? newId('udg') : undefined;
      const before = new Map<ThreadId, ThreadSummary>();
      const changes = new Map<ThreadId, ThreadChange>();
      const settled: Promise<OutboxOutcome>[] = [];
      const commandIds: Id<'cmd'>[] = [];
      for (const { part, threads } of chunks) {
        const command = part.command(
          threads.map((t) => t.id),
          undoGroupId,
        );
        const system = config.system();
        const statePatch = optimisticState(command, new Date(), system);
        for (const thread of threads) {
          if (before.has(thread.id)) continue;
          // `thread` is the server's row; what the user sees has pending changes applied.
          const shown = outbox.apply(thread);
          before.set(thread.id, thread);
          const stateBefore = {
            snoozedUntil: null,
            doneAt: null,
            ...pick(config.stateOf?.(thread.id)),
          };
          changes.set(
            thread.id,
            diff(shown, applyOptimistic(command, shown, system), stateBefore, statePatch),
          );
        }
        const queued = outbox.enqueue({
          type: command.type,
          payload: command.payload,
          targets: threads,
          patch: (thread) => applyOptimistic(command, thread, config.system()),
          ...(statePatch ? { statePatch: (_id, state) => ({ ...state, ...statePatch }) } : {}),
        });
        commandIds.push(queued.id);
        settled.push(queued.settled);
      }
      const item: StackItem = {
        id: newId('udg'),
        label: action.label,
        count: before.size,
        commandIds,
        undoGroupId,
        before,
        changes,
      };
      const all = Promise.all(settled);
      if (action.undoable ?? true) {
        stack = [...stack, item].slice(-undoLimit);
        notify();
        // Nothing to undo when every command was refused or changed nothing.
        void all.then((outcomes) => {
          const changed = outcomes.some((o) => o.status === 'applied' && o.result.affected > 0);
          if (changed || !stack.includes(item)) return;
          stack = stack.filter((s) => s !== item);
          notify();
        });
      }
      return { entry: item, settled: all };
    },
    undo(entry) {
      const item = entry ? stack.find((s) => s.id === entry.id) : stack.at(-1);
      if (!item) return undefined;
      stack = stack.filter((s) => s !== item);
      notify();
      const payload = item.undoGroupId
        ? { undoGroupId: item.undoGroupId }
        : { commandIds: [...item.commandIds] };
      const queued = outbox.enqueue({
        type: MAIL_COMMANDS.undo,
        payload,
        targets: [...item.before.values()],
        patch: (thread) => {
          const change = item.changes.get(thread.id);
          return change ? revert(thread, change) : thread;
        },
        statePatch: (threadId, state) => ({ ...state, ...item.changes.get(threadId)?.state }),
      });
      return { entry: item, settled: queued.settled };
    },
    canUndo: () => stack.length > 0,
    stack: () => stack,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function pick(state: OverlayThreadState | undefined): Partial<OverlayThreadState> {
  return state ? { snoozedUntil: state.snoozedUntil, doneAt: state.doneAt } : {};
}

function dedupe(threads: readonly ThreadSummary[]): ThreadSummary[] {
  const seen = new Set<string>();
  return threads.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

/** Skipped targets across a run's outcomes, by reason. */
export function skippedOf(outcomes: readonly OutboxOutcome[]): TriageResult['skipped'] {
  return outcomes.flatMap((o) => (o.status === 'applied' ? o.result.skipped : []));
}

/** The first rejection among a run's outcomes. */
export function rejectionOf(outcomes: readonly OutboxOutcome[]): ApiError | undefined {
  for (const o of outcomes) if (o.status === 'rejected') return o.error;
  return undefined;
}
