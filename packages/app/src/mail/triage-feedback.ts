// SPDX-License-Identifier: AGPL-3.0-only

// Toasts for triage: the action with its Undo button, skipped threads, rejections and
// write-back failures. Imperative, so the store's outbox can call it without React.
import {
  blockMessage,
  type OutboxOutcome,
  type TriageBlock,
  type UndoEntry,
} from '@cophrase/client';
import {
  MAIL_COMMANDS,
  NO_ARCHIVE_FOLDER_CODE,
  type ApiError,
  type NotificationData,
} from '@cophrase/contracts';
import { toast } from '@cophrase/ui';
import { promptAllowChanges } from './allow-changes.ts';
import { mailStore } from './store.ts';

/** How long the action toast (and its Undo button) stays. */
export const UNDO_TOAST_MS = 10_000;

const VERBS: Record<string, string> = {
  [MAIL_COMMANDS.archive]: 'archive',
  [MAIL_COMMANDS.trash]: 'move to Trash',
  [MAIL_COMMANDS.move]: 'move',
  [MAIL_COMMANDS.setLabels]: 'change labels',
  [MAIL_COMMANDS.setRead]: 'change read state',
  [MAIL_COMMANDS.setStarred]: 'change the star',
  [MAIL_COMMANDS.snooze]: 'snooze',
  [MAIL_COMMANDS.undo]: 'undo',
};

export function mailboxName(mailboxId: string): string {
  const store = mailStore();
  const preference = store.preferences.state.get(mailboxId as never);
  const mailbox = store.mailboxes.state.get(mailboxId as never);
  return (
    preference?.displayName?.trim() || mailbox?.displayName || mailbox?.address || 'This mailbox'
  );
}

const threadsWord = (n: number) => (n === 1 ? '1 thread' : `${n.toLocaleString()} threads`);

/** What a mailbox without an Archive folder needs (the server skips archive, Done and snooze). */
const noArchiveFolder = (name: string) =>
  `${name} has no Archive folder, so they stayed in the Inbox. Create a folder named Archive on the mail server; Done works after the next sync.`;

/** One toast per mailbox and reason: a server notice about the same skip replaces it. */
const skipToastId = (mailboxId: string, reason: string) => `triage-skip-${mailboxId}-${reason}`;

/** Explains threads an action could not change, grouped by mailbox and reason. */
export function showBlocked(
  blocked: readonly { mailboxId: string; reason: TriageBlock | 'not_found' | 'superseded' }[],
  /** Reported by the server (a skip): `move_unsupported` may also mean no Archive folder. */
  fromServer = false,
) {
  const groups = new Map<string, { mailboxId: string; reason: string; count: number }>();
  for (const b of blocked) {
    const key = `${b.mailboxId}|${b.reason}`;
    const group = groups.get(key) ?? { mailboxId: b.mailboxId, reason: b.reason, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  const readOnly = [...groups.values()].filter((g) => g.reason === 'no_write_access');
  for (const group of groups.values()) {
    const name = mailboxName(group.mailboxId);
    const description =
      group.reason === 'not_found'
        ? 'They’re no longer available.'
        : group.reason === 'superseded'
          ? 'They changed again since.'
          : fromServer && group.reason === 'move_unsupported'
            ? // The client lets a move through only when the server can move mail: what's
              // missing then is a system folder (in practice Archive).
              mailStore().mailboxes.state.get(group.mailboxId as never)?.capabilities.move !== false
              ? noArchiveFolder(name)
              : `${name} can’t take this change: its server can’t move mail. Read and star still work.`
            : blockMessage(group.reason as TriageBlock, name);
    toast.warning(`${threadsWord(group.count)} in ${name} weren’t changed`, {
      id: skipToastId(group.mailboxId, group.reason),
      description,
      ...(group.reason === 'no_write_access'
        ? {
            action: {
              label: 'Allow changes',
              onClick: () => promptAllowChanges(readOnly.map((g) => g.mailboxId)),
            },
          }
        : {}),
    });
  }
}

/**
 * One report for all commands of an action (a bulk action splits into several): skipped
 * threads grouped by mailbox and reason, and at most one rejection toast.
 */
export function reportOutcomes(
  outcomes: readonly OutboxOutcome[],
  mailboxOf: (threadId: string) => string | undefined,
  type: string,
) {
  const skipped = outcomes.flatMap((o) => (o.status === 'applied' ? o.result.skipped : []));
  if (skipped.length > 0)
    showBlocked(
      skipped.map((s) => ({ mailboxId: mailboxOf(s.id) ?? '', reason: s.reason as TriageBlock })),
      true,
    );
  const rejected = outcomes.filter(
    (o): o is Extract<OutboxOutcome, { status: 'rejected' }> => o.status === 'rejected',
  );
  if (rejected.length === 0) return;
  const error: ApiError = rejected[0]!.error;
  const verb = VERBS[type] ?? 'change that';
  toast.error(`Couldn’t ${verb}`, {
    id: `triage-rejected-${type}`,
    description:
      (rejected.length < outcomes.length ? 'Some of the threads went back. ' : '') +
      (error.code === 'bad_request'
        ? 'The change was refused, so it was put back.'
        : 'Nothing changed. Try again in a moment.'),
  });
}

export const triageFeedback = {
  writeFailed(data: Extract<NotificationData, { kind: 'write_failed' }>) {
    if (data.code === NO_ARCHIVE_FOLDER_CODE) {
      // Nothing changed at all: the same toast as the skip this command answered with.
      const name = mailboxName(data.mailboxId);
      toast.warning(`${threadsWord(data.count)} in ${name} weren’t changed`, {
        id: skipToastId(data.mailboxId, 'move_unsupported'),
        description: noArchiveFolder(name),
      });
      return;
    }
    toast.error(`${mailboxName(data.mailboxId)} didn’t accept a change`, {
      id: `triage-failed-${data.commandId}`,
      description: `${threadsWord(data.count)} went back to how they were.`,
    });
  },
};

/** The action toast, with Undo. */
export function showActionToast(entry: UndoEntry, undo: (entry: UndoEntry) => void) {
  const what = entry.count === 1 ? entry.label : `${entry.label} · ${threadsWord(entry.count)}`;
  toast(what, {
    id: `triage-action`,
    duration: UNDO_TOAST_MS,
    action: { label: 'Undo', onClick: () => undo(entry) },
  });
}
