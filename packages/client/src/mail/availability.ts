// SPDX-License-Identifier: AGPL-3.0-only

// Which triage actions a mailbox can take. Without write access (a read-only grant) nothing can
// change until the user allows changes; IMAP servers without MOVE or UIDPLUS can only change
// read and star state.
import type { Mailbox, ThreadSummary } from '@cophrase/contracts';

export type TriageBlock =
  /** The grant has no write scope yet: re-consent ("Allow changes"). */
  | 'no_write_access'
  /** Sign-in expired. */
  | 'reconnect_required'
  /** IMAP without MOVE or UIDPLUS: archive, done, trash, move and snooze are unavailable. */
  | 'move_unsupported';

export type MailboxLike = Pick<Mailbox, 'id' | 'provider' | 'status' | 'capabilities'>;

/** Why a mailbox cannot take a change, or undefined when it can. */
export function triageBlock(
  mailbox: MailboxLike | undefined,
  moving: boolean,
): TriageBlock | undefined {
  if (!mailbox) return undefined;
  if (mailbox.status === 'reconnect_required') return 'reconnect_required';
  if (!mailbox.capabilities.write) return 'no_write_access';
  if (moving && mailbox.capabilities.move === false) return 'move_unsupported';
  return undefined;
}

/** Threads split into those a change can apply to and those it cannot, with the reason. */
export function partitionTargets<T extends Pick<ThreadSummary, 'mailboxId'>>(
  threads: readonly T[],
  mailboxes: ReadonlyMap<string, MailboxLike>,
  moving: boolean,
): { allowed: T[]; blocked: { thread: T; reason: TriageBlock; mailboxId: string }[] } {
  const allowed: T[] = [];
  const blocked: { thread: T; reason: TriageBlock; mailboxId: string }[] = [];
  for (const thread of threads) {
    const reason = triageBlock(mailboxes.get(thread.mailboxId), moving);
    if (reason) blocked.push({ thread, reason, mailboxId: thread.mailboxId });
    else allowed.push(thread);
  }
  return { allowed, blocked };
}

/** Whether re-consent can grant write access (OAuth providers; IMAP has no scopes). */
export function canAllowChanges(mailbox: Pick<Mailbox, 'provider' | 'capabilities'>): boolean {
  return mailbox.provider !== 'imap' && !mailbox.capabilities.write;
}

/** Plain-language explanation of a block, for toasts and disabled buttons. */
export function blockMessage(reason: TriageBlock, mailboxName: string): string {
  switch (reason) {
    case 'no_write_access':
      return `${mailboxName} is read-only. Allow changes to archive, label and more.`;
    case 'reconnect_required':
      return `${mailboxName} needs you to sign in again before mail can change.`;
    case 'move_unsupported':
      return `${mailboxName}’s server can’t move mail, so archive, done, trash, move and snooze are off. Read and star still work.`;
  }
}
