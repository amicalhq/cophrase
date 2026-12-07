// SPDX-License-Identifier: AGPL-3.0-only

// Plain-language lines for Activity entries: what ran, why it ran, and what it changed.
import type { ActivityEntry, LabelResult, RunState } from '@cophrase/contracts';

const SKILL_TEXT: Record<string, string> = {
  summarize: 'Summarized a conversation',
  draft_reply: 'Drafted a reply',
  rewrite: 'Rewrote text',
  ask: 'Answered a question',
  brief: 'Wrote a brief',
};

const TASK_TEXT: Record<NonNullable<ActivityEntry['task']>, string> = {
  compile_rule: 'Drafted an automation',
  extract_memories: 'Proposed memories',
  extract_style: 'Proposed a writing style',
  embed: 'Indexed mail for search',
};

/** What ran. */
export function describeRun(
  entry: Pick<ActivityEntry, 'initiator' | 'skillKey' | 'trigger'> &
    Partial<Pick<ActivityEntry, 'labelResults' | 'task' | 'skillId'>>,
): string {
  if (entry.skillKey) return SKILL_TEXT[entry.skillKey] ?? `Ran the ${entry.skillKey} skill`;
  if (entry.task) return TASK_TEXT[entry.task];
  if (entry.initiator === 'labeling') return 'Labeled mail';
  if (entry.initiator === 'indexing') return TASK_TEXT.embed;
  if (entry.initiator === 'mcp') return 'Acted for a connected app';
  if (entry.labelResults && entry.labelResults.length > 0) return 'Previewed a label';
  if (entry.trigger.kind === 'automation' || entry.initiator.startsWith('automation:'))
    return entry.trigger.ruleName ? `Ran “${entry.trigger.ruleName}”` : 'Ran an automation';
  if (entry.skillId) return 'Ran one of your skills';
  // A chat turn: no skill, asked by the user.
  if (entry.initiator === 'user') return 'Answered in chat';
  return 'Ran';
}

/** Why it ran. */
export function describeTrigger(trigger: ActivityEntry['trigger']): string {
  const rule = trigger.ruleName ? `“${trigger.ruleName}”` : 'an automation';
  switch (trigger.kind) {
    case 'user':
      return 'You asked';
    case 'labeling':
      return 'New mail arrived';
    case 'schedule':
      return `On schedule: ${rule}`;
    case 'mail.received':
      return `Mail arrived: ${rule}`;
    case 'mail.sent':
      return `You sent mail: ${rule}`;
    case 'automation':
      return `Automation ${rule}`;
    case 'mcp':
      return trigger.clientName
        ? `${trigger.clientName} asked (MCP)`
        : 'A connected app asked (MCP)';
  }
}

export const STATE_TEXT: Record<RunState, string> = {
  running: 'Running',
  waiting_for_approval: 'Waiting for you',
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const COMMAND_TEXT: Record<string, string> = {
  'mail.thread.archive': 'Archived',
  'mail.thread.trash': 'Moved to trash',
  'mail.thread.move': 'Moved',
  'mail.thread.set_labels': 'Changed labels',
  'mail.thread.set_read': 'Marked read or unread',
  'mail.thread.set_starred': 'Starred or unstarred',
  'mail.thread.snooze': 'Snoozed',
  'mail.thread.set_reminder': 'Set a reminder',
  'mail.message.set_app_labels': 'Changed labels',
  'mail.draft.create': 'Started a draft',
  'mail.draft.save': 'Wrote a draft',
  'mail.draft.send': 'Sent a message',
  'calendar.event.create': 'Created an event',
  'calendar.event.update': 'Changed an event',
  'calendar.invite.respond': 'Answered an invitation',
};

/** "Archived", from the command type; unknown types read as their last words. */
export function describeCommand(type: string): string {
  const known = COMMAND_TEXT[type];
  if (known) return known;
  const last = type.split('.').slice(-2).join(' ').replaceAll('_', ' ');
  return last.charAt(0).toUpperCase() + last.slice(1);
}

/** Commands of an entry grouped by what they did ("Archived ×3"). */
export function summarizeCommands(commands: ActivityEntry['commands']): string[] {
  const counts = new Map<string, { applied: number; rejected: number }>();
  for (const command of commands) {
    const text = describeCommand(command.type);
    const entry = counts.get(text) ?? { applied: 0, rejected: 0 };
    entry[command.status] += 1;
    counts.set(text, entry);
  }
  const lines: string[] = [];
  for (const [text, { applied, rejected }] of counts) {
    if (applied > 0) lines.push(applied > 1 ? `${text} ×${applied}` : text);
    if (rejected > 0) lines.push(`${text}: refused${rejected > 1 ? ` ×${rejected}` : ''}`);
  }
  return lines;
}

/** Whether a label result reached its threshold (applied or, in a preview, would have been). */
export function labelResultMet(result: LabelResult): boolean {
  return result.applied || (result.p !== null && result.p >= result.threshold);
}

/**
 * One label's outcome as a person would say it: "Receipts · 90% confidence · applied", or why it
 * wasn't ("not applied: below your 70% threshold").
 */
export function describeLabelResult(result: LabelResult, name: string): string {
  const threshold = `${Math.round(result.threshold * 100)}%`;
  if (result.status === 'failed' || result.p === null) return `${name} · no answer · not applied`;
  const confidence = `${name} · ${Math.round(result.p * 100)}% confidence`;
  if (result.applied) return `${confidence} · applied`;
  if (labelResultMet(result)) return `${confidence} · meets your ${threshold} threshold`;
  return `${confidence} · not applied: below your ${threshold} threshold`;
}
