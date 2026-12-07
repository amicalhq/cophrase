// SPDX-License-Identifier: AGPL-3.0-only

// Action items on a thread (the built-in `extract_actions` skill's `json` answer): parsing the
// answer as the server does, matching each item to its citation, and "Remind me", which the
// client issues as an ordinary user command (`mail.thread.set_reminder`), never through the run.
import {
  ActionItems,
  MAIL_COMMANDS,
  type Citation,
  type SetReminderPayload,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { customSnooze } from '../mail/pickers/snooze.ts';

export type ActionItem = ActionItems['items'][number];

/** Local hour of the due day a "Remind me" fires at (the server's `REMINDER_HOUR`). */
export const REMINDER_HOUR = 9;

const Item = ActionItems.shape.items.element;

/**
 * The skill's answer as `ActionItems`: left-out fields become null, text over 300 characters is
 * cut, items that still don't fit are dropped, at most 20 kept. Null when there is no list.
 */
export function parseActionItems(json: unknown): ActionItems | null {
  const items = (json as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items)) return null;
  const kept: ActionItem[] = [];
  for (const raw of items as Record<string, unknown>[]) {
    const text = typeof raw?.text === 'string' ? raw.text.trim().slice(0, 300) : raw?.text;
    const parsed = Item.safeParse({
      text,
      due: raw?.due ?? null,
      owner: raw?.owner ?? null,
      sourceRef: raw?.sourceRef ?? null,
    });
    if (parsed.success) kept.push(parsed.data);
    if (kept.length === 20) break;
  }
  return { items: kept };
}

/**
 * The citation of each item's source, by item index. The server lists an answer's citations in
 * the order their tags (`m2`) first appear in it; they map onto items only when the counts agree.
 */
export function actionItemCitations(
  items: readonly ActionItem[],
  citations: readonly Citation[],
): (Citation | null)[] {
  const order: string[] = [];
  for (const item of items) {
    const ref = item.sourceRef;
    if (ref && /^[mte]\d{1,4}$/.test(ref) && !order.includes(ref)) order.push(ref);
  }
  if (order.length !== citations.length) return items.map(() => null);
  return items.map((item) => {
    const at = item.sourceRef ? order.indexOf(item.sourceRef) : -1;
    return at >= 0 ? (citations[at] ?? null) : null;
  });
}

export interface RemindMeCommand {
  type: typeof MAIL_COMMANDS.setReminder;
  payload: SetReminderPayload;
}

/** The reminder time for a due date: 09:00 on that day in `timeZone`, if still ahead. */
export function dueReminderAt(due: string, timeZone: string, now: Date): Date | undefined {
  return customSnooze(due, `${String(REMINDER_HOUR).padStart(2, '0')}:00`, timeZone, now);
}

/**
 * "Remind me" for an item: `mail.thread.set_reminder` at 09:00 on the due day in the user's zone,
 * `ifNoReply: false` (the item stays due whoever answers). Null without a due date or when that
 * time has passed: the client then asks for a time (`reminderCommandAt`).
 */
export function remindMeCommand(
  threadId: Id<'thr'>,
  item: Pick<ActionItem, 'due'>,
  timeZone: string,
  now: Date,
): RemindMeCommand | null {
  if (!item.due) return null;
  const at = dueReminderAt(item.due, timeZone, now);
  return at ? reminderCommandAt(threadId, at) : null;
}

/** A reminder at a time the user picked. */
export function reminderCommandAt(threadId: Id<'thr'>, at: Date): RemindMeCommand {
  return {
    type: MAIL_COMMANDS.setReminder,
    payload: { threadId, at: at.toISOString(), ifNoReply: false },
  };
}

/** "Due Fri, Nov 13" for a YYYY-MM-DD date (a calendar date: no zone shift). */
export function dueText(due: string, locale?: string): string {
  const [y, m, d] = due.split('-').map(Number) as [number, number, number];
  return `Due ${new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(Date.UTC(y, m - 1, d)))}`;
}
