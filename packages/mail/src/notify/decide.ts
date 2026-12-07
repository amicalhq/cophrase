// SPDX-License-Identifier: AGPL-3.0-only

// Notification policy for new mail, in one place: whether a message the sync engine just stored
// becomes a `new_mail` notification, and what it says. Only the incremental change feed decides
// (backfills and reconcile listings never notify: that mail is not new to the user), and only
// once per message (the row id is derived from the message id).
//
// Decision table, first match wins (tests: decide.test.ts):
//
// | # | Condition                                                       | Result              |
// |---|-----------------------------------------------------------------|---------------------|
// | 1 | not from the incremental feed (backfill, reconcile, search)     | silent              |
// | 2 | not newly stored (a known message changed or came back)         | silent              |
// | 3 | sent by the mailbox itself, a draft, already read, not in Inbox | silent              |
// | 4 | notifications off                                               | silent              |
// | 5 | sender blocked                                                  | silent              |
// | 6 | thread screened (pending in Screener, or blocked)               | silent              |
// | 7 | mailbox policy `none`; or `vip` and the sender is not VIP       | silent              |
// | 8 | check-ins on and the sender is not VIP (the check-in summarises)| silent, held        |
// | 9 | inside quiet hours (VIP included)                               | silent              |
// | 10| otherwise                                                       | notify              |
//
// Check-ins send one `check_in` summary each (check-in.ts); snooze wakes notify from the wake
// job. Content: the sender's display name (else address) and the subject, trimmed and capped.
// Whether a device shows them is the client's `notifications.showContent` setting; lock-screen
// previews then follow the operating system's own setting.
import type { NotificationData } from '@cophrase/contracts';

type NewMailData = Extract<NotificationData, { kind: 'new_mail' }>;

export type NotificationsSetting = {
  enabled: boolean;
  quietHours: { start: string; end: string; timeZone: string } | null;
  mailboxes: Record<string, 'all' | 'vip' | 'none'>;
};

export interface NewMailCandidate {
  incremental: boolean;
  /** Newly stored by this batch. */
  arrival: boolean;
  /** From the mailbox's own address. */
  outbound: boolean;
  draft: boolean;
  unread: boolean;
  inInbox: boolean;
  mailboxId: string;
  senderBlocked: boolean;
  senderVip: boolean;
  screen: 'pending' | 'blocked' | null;
}

export interface DecisionContext {
  settings: NotificationsSetting;
  /** Check-ins are on: new mail is held until the next check-in. */
  holdActive: boolean;
  now: Date;
}

export type SilentReason =
  | 'not_incremental'
  | 'not_new'
  | 'outbound'
  | 'draft'
  | 'read'
  | 'not_inbox'
  | 'disabled'
  | 'blocked'
  | 'screened'
  | 'mailbox_off'
  | 'not_vip'
  | 'held'
  | 'quiet_hours';

export type Decision = { notify: true } | { notify: false; reason: SilentReason };

const silent = (reason: SilentReason): Decision => ({ notify: false, reason });

export function decideNewMail(candidate: NewMailCandidate, context: DecisionContext): Decision {
  if (!candidate.incremental) return silent('not_incremental');
  if (!candidate.arrival) return silent('not_new');
  if (candidate.outbound) return silent('outbound');
  if (candidate.draft) return silent('draft');
  if (!candidate.unread) return silent('read');
  if (!candidate.inInbox) return silent('not_inbox');
  if (!context.settings.enabled) return silent('disabled');
  if (candidate.senderBlocked) return silent('blocked');
  if (candidate.screen !== null) return silent('screened');
  const policy = context.settings.mailboxes[candidate.mailboxId] ?? 'all';
  if (policy === 'none') return silent('mailbox_off');
  if (policy === 'vip' && !candidate.senderVip) return silent('not_vip');
  if (context.holdActive && !candidate.senderVip) return silent('held');
  if (inQuietHours(context.now, context.settings.quietHours)) return silent('quiet_hours');
  return { notify: true };
}

function minutesIn(now: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: 'numeric',
      minute: 'numeric',
    }).formatToParts(now);
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return get('hour') * 60 + get('minute');
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

const toMinutes = (time: string) => {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  return hour * 60 + minute;
};

/** Quiet hours `[start, end)` in their time zone; a window past midnight wraps. */
export function inQuietHours(now: Date, quiet: NotificationsSetting['quietHours']): boolean {
  if (!quiet) return false;
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start === end) return false;
  const at = minutesIn(now, quiet.timeZone);
  return start < end ? at >= start && at < end : at >= start || at < end;
}

/** Visible text only: control and bidi-override characters removed, whitespace collapsed. */
function clean(value: string, max: number): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  );
}

/** The `new_mail` payload: sender name (else address) and subject, cleaned and capped. */
export function newMailData(input: {
  mailboxId: NewMailData['mailboxId'];
  threadId: NewMailData['threadId'];
  from: { name?: string; email: string } | null;
  subject: string;
}): NewMailData {
  const name = clean(input.from?.name ?? '', 200);
  return {
    kind: 'new_mail',
    mailboxId: input.mailboxId,
    threadId: input.threadId,
    senderName: name || clean(input.from?.email ?? '', 200),
    subject: clean(input.subject, 300),
  };
}

/** At most this many `new_mail` notifications per user per sync batch; a burst is cut. */
export const MAX_NOTIFICATIONS_PER_BATCH = 5;
