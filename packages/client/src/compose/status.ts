// SPDX-License-Identifier: AGPL-3.0-only

// Where a draft is listed (Drafts, Outbox, Scheduled) and what its row says and offers: the undo
// window, "Not sent yet" for a send still queued or sending more than a minute after its time,
// each failure code with its actions, and "Reconnect to send" while the mailbox's grant is lost.
import type { Draft, DraftFailureCode, Mailbox } from '@cophrase/contracts';
import { zonedInstant, wallClock, type WallClock } from '../mail/pickers/snooze.ts';

export type DraftList = 'drafts' | 'outbox' | 'scheduled';

/** The list a draft shows in; sent drafts show in none. */
export function draftListOf(draft: Pick<Draft, 'state' | 'scheduled'>): DraftList | null {
  switch (draft.state) {
    case 'editing':
      return 'drafts';
    case 'queued':
      return draft.scheduled ? 'scheduled' : 'outbox';
    case 'sending':
    case 'failed':
      return 'outbox';
    default:
      return null;
  }
}

export type DraftAction =
  /** `mail.draft.unsend` (back to Drafts). */
  | 'undo'
  /** Open in the composer (a queued draft is unsent first). */
  | 'edit'
  /** Send at once (scheduled or held). */
  | 'send_now'
  | 'reschedule'
  /** Send again after a failure. */
  | 'send_again'
  | 'discard'
  /** Re-link the mailbox (grant lost or no send permission). */
  | 'reconnect';

export type DraftTone = 'muted' | 'warning' | 'danger';

export interface DraftStatus {
  label: string;
  tone: DraftTone;
  actions: DraftAction[];
}

/** A queued or sending draft is late when its time passed more than this long ago. */
export const NOT_SENT_YET_MS = 60_000;

export const FAILURE_TEXT: Record<DraftFailureCode, { label: string; actions: DraftAction[] }> = {
  outcome_unknown: { label: 'May have been sent', actions: ['send_again', 'discard'] },
  overdue: { label: 'Scheduled send is late', actions: ['send_now', 'reschedule', 'edit'] },
  invalid_recipient: { label: 'A recipient’s address isn’t valid', actions: ['edit', 'discard'] },
  too_large: { label: 'Too large to send', actions: ['edit', 'discard'] },
  sending_limit: { label: 'Sending limit reached', actions: ['send_again', 'edit'] },
  send_not_allowed: {
    label: 'Sending isn’t allowed for this account',
    actions: ['reconnect', 'edit'],
  },
  identity_refused: { label: 'The server refused this From address', actions: ['edit', 'discard'] },
  provider: { label: 'Couldn’t send', actions: ['send_again', 'edit', 'discard'] },
};

export interface DescribeOptions {
  now: number;
  mailbox?: Pick<Mailbox, 'status' | 'capabilities'> | undefined;
  /** Formats a scheduled time for display. */
  formatTime: (iso: string) => string;
}

/** What a draft's row says and offers in the Drafts, Outbox and Scheduled lists. */
export function describeDraft(draft: Draft, options: DescribeOptions): DraftStatus {
  const grantLost = options.mailbox?.status === 'reconnect_required';
  const sendAt = draft.sendAt ? Date.parse(draft.sendAt) : NaN;
  const late = Number.isFinite(sendAt) && options.now - sendAt > NOT_SENT_YET_MS;
  if (
    grantLost &&
    (draft.state === 'queued' || draft.state === 'sending' || draft.state === 'failed')
  )
    return { label: 'Reconnect to send', tone: 'warning', actions: ['reconnect', 'edit'] };
  if (
    options.mailbox?.capabilities.smtpLoginRejected &&
    (draft.state === 'queued' || draft.state === 'sending')
  )
    return { label: 'Fix the SMTP login to send', tone: 'warning', actions: ['edit'] };
  switch (draft.state) {
    case 'editing':
      return { label: 'Draft', tone: 'muted', actions: ['edit', 'discard'] };
    case 'queued': {
      if (draft.scheduled && !late)
        return {
          label: `Scheduled for ${options.formatTime(draft.sendAt ?? '')}`,
          tone: 'muted',
          actions: ['send_now', 'reschedule', 'edit'],
        };
      if (late) return { label: 'Not sent yet', tone: 'warning', actions: ['edit'] };
      const seconds = Math.max(0, Math.ceil((sendAt - options.now) / 1000));
      return {
        label: seconds > 0 ? `Sending in ${seconds} s` : 'Sending…',
        tone: 'muted',
        actions: seconds > 0 ? ['undo'] : [],
      };
    }
    case 'sending':
      return late
        ? { label: 'Not sent yet', tone: 'warning', actions: [] }
        : { label: 'Sending…', tone: 'muted', actions: [] };
    case 'failed': {
      const text = FAILURE_TEXT[draft.failure?.code ?? 'provider'];
      return { label: text.label, tone: 'danger', actions: [...text.actions] };
    }
    default:
      return { label: 'Sent', tone: 'muted', actions: [] };
  }
}

// ---- Send later and reminders -------------------------------------------------------------------

export interface TimePreset {
  key: string;
  label: string;
  at: Date;
}

function addDays(clock: Pick<WallClock, 'year' | 'month' | 'day'>, days: number) {
  const d = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * Send-later presets from `now` in `timeZone` (the user's `general.timeZone`): this afternoon
 * (13:00, while it is before noon), this evening (18:00, before 17:00), tomorrow morning (8:00),
 * tomorrow afternoon (13:00) and Monday morning (8:00).
 */
export function sendLaterPresets(now: Date, timeZone: string): TimePreset[] {
  const clock = wallClock(now, timeZone);
  const at = (date: { year: number; month: number; day: number }, hour: number) =>
    zonedInstant(date.year, date.month, date.day, hour, 0, timeZone);
  const out: TimePreset[] = [];
  if (clock.hour < 12)
    out.push({ key: 'this_afternoon', label: 'This afternoon', at: at(clock, 13) });
  if (clock.hour < 17) out.push({ key: 'this_evening', label: 'This evening', at: at(clock, 18) });
  const tomorrow = addDays(clock, 1);
  out.push({ key: 'tomorrow_morning', label: 'Tomorrow morning', at: at(tomorrow, 8) });
  out.push({ key: 'tomorrow_afternoon', label: 'Tomorrow afternoon', at: at(tomorrow, 13) });
  const toMonday = (8 - clock.weekday) % 7 || 7;
  out.push({ key: 'monday_morning', label: 'Monday morning', at: at(addDays(clock, toMonday), 8) });
  return out;
}

/** Remind-if-no-reply presets: in 1, 3 and 7 days at 8:00 in `timeZone`. */
export function reminderPresets(now: Date, timeZone: string): TimePreset[] {
  const clock = wallClock(now, timeZone);
  return [1, 3, 7].map((days) => {
    const date = addDays(clock, days);
    return {
      key: `in_${days}_days`,
      label: days === 1 ? 'Tomorrow' : `In ${days} days`,
      at: zonedInstant(date.year, date.month, date.day, 8, 0, timeZone),
    };
  });
}
