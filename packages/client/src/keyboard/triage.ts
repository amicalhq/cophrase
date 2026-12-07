// SPDX-License-Identifier: AGPL-3.0-only

// The seam between the keyboard layer and triage. The keyboard layer decides *which* threads
// an action targets and calls `dispatchTriage`; the triage layer (outbox, overlay, undo stack)
// installs the dispatcher that turns it into commands.
import type { MailView, ShortcutActionId } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

/** Actions the keyboard layer forwards to the triage dispatcher. */
export const TRIAGE_ACTION_IDS = [
  'thread.done',
  'thread.archive',
  'thread.unarchive',
  'thread.trash',
  'thread.spam',
  'thread.move',
  'thread.label',
  'thread.remove_label',
  'thread.star',
  'thread.read_toggle',
  'thread.mark_read',
  'thread.mark_unread',
  'thread.snooze',
  'undo',
] as const satisfies readonly ShortcutActionId[];
export type TriageActionId = (typeof TRIAGE_ACTION_IDS)[number];

export function isTriageAction(actionId: ShortcutActionId): actionId is TriageActionId {
  return (TRIAGE_ACTION_IDS as readonly string[]).includes(actionId);
}

/** The threads an action applies to, as the list and reader see them. */
export interface TriageTarget {
  /**
   * The selection when there is one, otherwise the thread under the cursor or open in the
   * reader. Empty for `undo` and when nothing is focused.
   */
  threadIds: readonly Id<'thr'>[];
  /** Whether `threadIds` is the multi-selection (rather than the focused thread). */
  fromSelection: boolean;
  /** The thread open in the reader, if any. */
  openThreadId?: Id<'thr'> | undefined;
  /** The list on screen, so the triage layer can auto-advance and pick view-relative labels. */
  view?: MailView | undefined;
  mailboxId?: Id<'mbx'> | undefined;
}

export interface TriageContext extends TriageTarget {
  /** How the action was invoked. */
  source: 'keyboard' | 'palette' | 'pointer';
  /** `reader` when the reader is open, `list` for a list, `global` for `undo`. */
  scope: 'list' | 'reader' | 'global';
}

/** Implemented by the triage layer and installed with `setTriageDispatcher`. */
export interface TriageDispatcher {
  /**
   * Whether the action can run for this target now (for example false for `thread.star` on a
   * mailbox without write access). Unavailable actions do not fire and are hidden from the
   * palette. Defaults to true.
   */
  canDispatch?(actionId: TriageActionId, context: TriageContext): boolean;
  /** Runs the action. `thread.move`, `thread.label` and `thread.snooze` open a picker. */
  dispatch(actionId: TriageActionId, context: TriageContext): void | Promise<void>;
}

let dispatcher: TriageDispatcher | null = null;
const listeners = new Set<() => void>();

/** Installs the dispatcher; returns the function that removes it again. */
export function setTriageDispatcher(next: TriageDispatcher | null): () => void {
  dispatcher = next;
  for (const listener of listeners) listener();
  return () => {
    if (dispatcher !== next) return;
    dispatcher = null;
    for (const listener of listeners) listener();
  };
}

export function subscribeTriageDispatcher(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether `dispatchTriage` would run the action for this context. */
export function canDispatchTriage(actionId: TriageActionId, context: TriageContext): boolean {
  if (!dispatcher) return false;
  if (actionId !== 'undo' && context.threadIds.length === 0) return false;
  return dispatcher.canDispatch?.(actionId, context) ?? true;
}

/**
 * Forwards a triage action to the installed dispatcher. Returns false when none is installed
 * or it cannot run the action for this context.
 */
export function dispatchTriage(
  actionId: TriageActionId,
  context: TriageContext,
): false | void | Promise<void> {
  if (!dispatcher || !canDispatchTriage(actionId, context)) return false;
  return dispatcher.dispatch(actionId, context);
}
