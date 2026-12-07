// SPDX-License-Identifier: AGPL-3.0-only

// Steps that are one mail command on the triggering thread, with nothing to validate beyond the
// contract: `archive`, `snooze`, `markRead`, `star` and `setReminder`.
import { MAIL_COMMANDS } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { nextLocalTime } from '../../scheduler/schedule.ts';
import type { PlannedAction } from '../plan.ts';
import type { StepKind } from '../step-kinds.ts';

const DAY_MS = 86_400_000;

function command(
  index: number,
  thread: Id<'thr'> | null,
  commandType: string,
  payload: unknown,
): PlannedAction {
  return { index, kind: 'command', commandType, payload, threadId: thread! };
}

export const archiveStep: StepKind<'archive'> = {
  needsThread: () => true,
  plan: (_step, { index, thread }) =>
    command(index, thread, MAIL_COMMANDS.archive, { threadIds: [thread!], archived: true }),
};

export const snoozeStep: StepKind<'snooze'> = {
  needsThread: () => true,
  plan: (step, { index, thread, now, zone }) => {
    const until =
      step.forMinutes !== undefined
        ? new Date(now.getTime() + step.forMinutes * 60_000)
        : nextLocalTime(step.untilTime!, zone, now);
    return command(index, thread, MAIL_COMMANDS.snooze, {
      threadIds: [thread!],
      until: until.toISOString(),
    });
  },
};

export const markReadStep: StepKind<'markRead'> = {
  needsThread: () => true,
  plan: (_step, { index, thread }) =>
    command(index, thread, MAIL_COMMANDS.setRead, { threadIds: [thread!], read: true }),
};

export const starStep: StepKind<'star'> = {
  needsThread: () => true,
  plan: (step, { index, thread }) =>
    command(index, thread, MAIL_COMMANDS.setStarred, {
      threadIds: [thread!],
      starred: step.starred,
    }),
};

export const setReminderStep: StepKind<'setReminder'> = {
  needsThread: () => true,
  plan: (step, { index, thread, now }) =>
    command(index, thread, MAIL_COMMANDS.setReminder, {
      threadId: thread!,
      at: new Date(now.getTime() + step.afterDays * DAY_MS).toISOString(),
      ifNoReply: step.ifNoReply,
    }),
};
