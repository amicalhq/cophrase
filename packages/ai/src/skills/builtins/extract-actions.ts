// SPDX-License-Identifier: AGPL-3.0-only

// `extract_actions`: the action items of the invoked thread as `json` output (the `ActionItems`
// contract). The run keeps the answer and `runSkill` reuses it while the thread is unchanged (like
// summarize). The thread card shows each item with "Remind me", which is a user action from the
// client: `mail.thread.set_reminder` on the thread at the due date (`remindMeCommand`), never a
// model action. Nothing is stored beyond the run (no tasks table).
import {
  ActionItems,
  MAIL_COMMANDS,
  type OutputSchemaNode,
  type SetReminderPayload,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { BuiltInSkill } from '../registry.ts';

/** Hour of the due day (user's local time) a "Remind me" fires at. */
export const REMINDER_HOUR = 9;

/**
 * The model's answer shape. `due`, `owner` and `sourceRef` may be left out (the schema subset has
 * no null); `parseActionItems` turns that into the contract's nulls.
 */
export const ACTION_ITEMS_SCHEMA: OutputSchemaNode = {
  type: 'object',
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      description: 'The action items, at most 20, in the order of the thread. Empty when none.',
      items: {
        type: 'object',
        required: ['text'],
        properties: {
          text: {
            type: 'string',
            description: 'What has to be done, one short sentence (at most 300 characters).',
          },
          due: {
            type: 'string',
            description:
              'Due date as YYYY-MM-DD in the user’s time zone, only when the thread names or ' +
              'clearly implies one. Leave out otherwise.',
          },
          owner: {
            type: 'string',
            enum: ['me', 'other'],
            description:
              '"me" when the user has to do it, "other" when someone else does. Leave out when unclear.',
          },
          sourceRef: {
            type: 'string',
            description: 'Reference tag of the message it comes from, for example m2.',
          },
        },
      },
    },
  },
};

export const extractActions: BuiltInSkill = {
  key: 'extract_actions',
  name: 'Extract action items',
  description:
    'List the action items in an email thread: what has to be done, by whom and by when.',
  prompt:
    'List the action items of the email thread: concrete things someone has to do, asked or ' +
    'promised in the messages. For each, write one short sentence, say whether the user ("me") ' +
    'or someone else ("other") has to do it when the thread makes that clear, give the due date ' +
    'as YYYY-MM-DD when the thread names or clearly implies one (resolve "Friday" or "next ' +
    'week" from today’s date in the user’s time zone, given below), and name the message it ' +
    'comes from by its reference tag (for example m2). Skip pleasantries, newsletters and ' +
    'anything already done. Give at most 20 items, and an empty list when there are none. Do ' +
    'not invent items or dates that are not in the thread.',
  config: {
    context: [{ kind: 'thread' }],
    tools: 'none',
    output: 'json',
    outputSchema: ACTION_ITEMS_SCHEMA,
    surfaces: ['thread', 'palette', 'chat'],
    // A small, quick model is enough to pull out action items.
    tier: 'fast',
    toolApprovals: {},
    memories: false,
  },
};

const ActionItem = ActionItems.shape.items.element;

/**
 * The run's answer (`SkillResult.json`) as `ActionItems`: left-out fields become null, a text
 * over 300 characters is cut, an item that still does not fit the contract (a blank text, a date
 * that is not YYYY-MM-DD) is dropped, and at most 20 items are kept. Null when there is no list.
 */
export function parseActionItems(json: unknown): ActionItems | null {
  const items = (json as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const kept: ActionItems['items'] = [];
  for (const raw of items as Record<string, unknown>[]) {
    const text = typeof raw?.text === 'string' ? raw.text.trim().slice(0, 300) : raw?.text;
    const parsed = ActionItem.safeParse({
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

function offsetMs(instant: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const local = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return local - Math.floor(instant / 1000) * 1000;
}

/** The instant of `hour`:00 on the local date `due` (YYYY-MM-DD) in `zone`. */
export function dueInstant(due: string, zone: string, hour = REMINDER_HOUR): Date {
  const [y, m, d] = due.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, hour);
  let guess = wall - offsetMs(wall, zone);
  guess = wall - offsetMs(guess, zone);
  return new Date(guess);
}

/** An instant as ISO text with the zone's offset, e.g. `2026-11-06T09:00:00-05:00`. */
function isoInZone(instant: Date, zone: string): string {
  const offset = offsetMs(instant.getTime(), zone);
  const sign = offset < 0 ? '-' : '+';
  const minutes = Math.abs(offset) / 60_000;
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `${new Date(instant.getTime() + offset).toISOString().slice(0, 19)}${sign}${hh}:${mm}`;
}

export interface RemindMe {
  /** The command the client issues as the user (never a model action). */
  type: typeof MAIL_COMMANDS.setReminder;
  payload: SetReminderPayload;
}

/**
 * "Remind me" for an item with a due date: `mail.thread.set_reminder` on the thread at 09:00 on
 * the due day in the user's zone, `ifNoReply: false` (the item stays due whoever answers).
 * Null for an item without a due date, or one whose reminder time has passed at `now` (the client
 * then asks for a time and sets the reminder itself).
 */
export function remindMeCommand(
  threadId: Id<'thr'>,
  item: Pick<ActionItems['items'][number], 'due'>,
  timeZone: string,
  now: Date,
): RemindMe | null {
  if (!item.due) return null;
  const at = dueInstant(item.due, timeZone);
  if (at.getTime() <= now.getTime()) return null;
  return {
    type: MAIL_COMMANDS.setReminder,
    payload: { threadId, at: isoInZone(at, timeZone), ifNoReply: false },
  };
}
