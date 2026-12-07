// SPDX-License-Identifier: AGPL-3.0-only

// Words for AI surfaces: what a tool call or proposal will do, why a call asks, slash commands,
// citation markers in model text, and error codes. Plain text only: model output is never
// rendered as HTML.
import {
  MAIL_COMMANDS,
  type AiProposal,
  type ApprovalReason,
  type ApprovalRequest,
  type Citation,
  type RewritePresetKey,
  type SkillKey,
  type ToolEffect,
} from '@cophrase/contracts';
import type { SkillActionOutcome } from './chat-transport.ts';

const TOOL_TITLES: Record<string, string> = {
  search_mail: 'Search your mail',
  get_thread: 'Read a thread',
  get_message: 'Read a message',
  list_labels: 'List your labels',
  create_draft: 'Create a draft',
  set_reminder: 'Remind you if no reply',
  label_thread: 'Label threads',
  archive_thread: 'Archive threads',
  snooze_thread: 'Snooze threads',
  mark_read: 'Mark threads read or unread',
  send_draft: 'Send this email',
  availability: 'Check your availability',
  calendar_context: 'Read today’s calendar',
  create_event: 'Create a calendar event',
  respond_to_invite: 'Respond to an invitation',
  run_skill: 'Run an AI skill',
};

/** A human title for a tool key ("Archive threads"); unknown keys are shown as they are. */
export function toolTitle(toolKey: string): string {
  return TOOL_TITLES[toolKey] ?? toolKey.replaceAll('_', ' ');
}

const TOOL_BLURBS: Record<string, string> = {
  search_mail: 'Finds threads by words, sender, date or attachments.',
  get_thread: 'Reads a conversation and the labels on it.',
  get_message: 'Reads one message.',
  list_labels: 'Sees the names of your labels.',
  create_draft: 'Writes a reply as a draft for you to review. It never sends.',
  set_reminder: 'Brings a thread back to the Inbox at a time, unless someone replies first.',
  label_thread: 'Adds or removes your labels on threads.',
  archive_thread: 'Takes threads out of the Inbox. They stay in All mail.',
  snooze_thread: 'Hides threads until a time, then brings them back.',
  mark_read: 'Marks threads read or unread.',
  send_draft: 'Sends one of your drafts. It always asks you first.',
  availability: 'Sees when you are busy in the next days, without event details.',
  calendar_context: 'Reads your events and which calendars they are on.',
  create_event: 'Adds an event to one of your calendars. It invites nobody.',
  respond_to_invite: 'Accepts or declines a meeting invitation. It always asks you first.',
  run_skill: 'Runs another skill, such as Summarize or Draft reply, and reads its answer.',
};

/**
 * One plain line on what a tool does, for people (the tool's own description is longer and
 * written for the model). Unknown tools fall back to the first sentence of `description`.
 */
export function toolBlurb(toolKey: string, description = ''): string {
  const known = TOOL_BLURBS[toolKey];
  if (known) return known;
  const first = /^[^.]*\.?/.exec(description.trim())?.[0] ?? '';
  return first.length > 120 ? `${first.slice(0, 117)}…` : first;
}

export const EFFECT_LABELS: Record<ToolEffect, string> = {
  read: 'Reads',
  additive: 'Adds',
  write: 'Changes mail',
  external: 'External',
  send: 'Sends',
};

/** Why a call waits for the user. */
export function approvalReasonText(reason: ApprovalReason): string {
  switch (reason) {
    case 'policy':
      return 'Your approval settings ask before this kind of action.';
    case 'untrusted_external':
      return 'AI read mail before choosing this, so external actions ask first.';
    case 'untrusted_other_thread':
      return 'AI read mail before choosing to act on another thread.';
    case 'bulk':
      return 'It touches more than 5 threads.';
    case 'send':
      return 'Sending always asks.';
    case 'new_recipient_after_untrusted':
      return 'It sends to someone you haven’t written to in this thread.';
    case 'suggest_mode':
      return 'This automation suggests: it acts only with your approval.';
  }
}

/**
 * "Always allow in this skill" is offered only where the server can store it: never for a send
 * (the floor), and only for a run that has a skill.
 */
export function canAlwaysAllow(approval: Pick<ApprovalRequest, 'effect' | 'toolKey'>): boolean {
  return approval.effect !== 'send' && approval.toolKey !== 'send_draft';
}

/** The call's input as indented JSON, exactly as it would run. */
export function callInputText(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}, null, 2);
  } catch {
    return String(input);
  }
}

/** What a pending proposal will do once accepted ("Archive", "Add label Receipts"). */
export function proposalTitle(
  proposal: Pick<AiProposal, 'action'>,
  labelName: (id: string) => string | undefined = () => undefined,
): string {
  const action = proposal.action;
  if (action.kind === 'draft') return 'Draft a reply';
  if (action.kind === 'webhook') {
    return action.includeContent ? 'Send to webhook (with content)' : 'Send to webhook';
  }
  const payload = (action.payload ?? {}) as Record<string, unknown>;
  switch (action.commandType) {
    case MAIL_COMMANDS.archive:
      return payload.archived === false ? 'Move to Inbox' : 'Archive';
    case MAIL_COMMANDS.setLabels: {
      const add = Array.isArray(payload.add) ? (payload.add as string[]) : [];
      const names = add.map((id) => labelName(id) ?? 'a label');
      return names.length ? `Add label ${names.join(', ')}` : 'Change labels';
    }
    case MAIL_COMMANDS.snooze:
      return typeof payload.until === 'string'
        ? `Snooze until ${new Date(payload.until).toLocaleString()}`
        : 'Snooze';
    case MAIL_COMMANDS.setRead:
      return payload.read === false ? 'Mark unread' : 'Mark read';
    case MAIL_COMMANDS.setStarred:
      return payload.starred === false ? 'Unstar' : 'Star';
    case MAIL_COMMANDS.setReminder:
      return 'Remind me if no reply';
    default:
      return action.commandType;
  }
}

/**
 * Where a proposal comes from: an automation in suggest mode, or a skill run outside automations
 * (an `actions` skill; no rule).
 */
export function proposalSource(proposal: Pick<AiProposal, 'ruleId'>): {
  kind: 'automation' | 'skill_run';
  label: string;
} {
  return proposal.ruleId
    ? { kind: 'automation', label: 'From an automation' }
    : { kind: 'skill_run', label: 'From a skill run' };
}

export interface SlashCommand {
  command: string;
  /** A built-in key, or a custom skill's slug. */
  skillKey: SkillKey;
  description: string;
  /** Needs the thread the dock was opened on. */
  needsThread: boolean;
  /** One of the user's own skills (its slug is the command). */
  custom?: boolean;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    command: '/summarize',
    skillKey: 'summarize',
    description: 'Summarize the open thread',
    needsThread: true,
  },
  {
    command: '/draft',
    skillKey: 'draft_reply',
    description: 'Draft a reply to the open thread',
    needsThread: true,
  },
  {
    command: '/brief',
    skillKey: 'brief',
    description: 'Brief me on the last day',
    needsThread: false,
  },
  {
    command: '/rewrite',
    skillKey: 'rewrite',
    description: 'Rewrite the text after the command',
    needsThread: false,
  },
];

/**
 * A prompt starting with a slash command: its skill and the rest of the text. `/rewrite` keeps
 * the text to rewrite; the others use their command as the message when nothing follows.
 * `custom` adds the user's own skills' commands (built-ins win a clash, as on the server).
 */
export function parseSlashCommand(
  prompt: string,
  custom: readonly SlashCommand[] = [],
): { command: SlashCommand; text: string } | null {
  const match = /^(\/[a-z][a-z0-9_]*)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!match) return null;
  const command = [...SLASH_COMMANDS, ...custom].find((c) => c.command === match[1]);
  if (!command) return null;
  return { command, text: (match[2] ?? '').trim() };
}

/** Slash commands matching what is typed so far ("/su" → /summarize), custom ones after. */
export function slashSuggestions(
  prompt: string,
  custom: readonly SlashCommand[] = [],
): readonly SlashCommand[] {
  if (!/^\/[a-z0-9_]*$/.test(prompt)) return [];
  const builtIn = new Set(SLASH_COMMANDS.map((c) => c.command));
  return [...SLASH_COMMANDS, ...custom.filter((c) => !builtIn.has(c.command))].filter((c) =>
    c.command.startsWith(prompt),
  );
}

const ACTION_KIND_TEXT: Record<SkillActionOutcome['kind'], string> = {
  label: 'Label',
  archive: 'Archive',
  snooze: 'Snooze',
  markRead: 'Mark read',
  setReminder: 'Set a reminder',
  notify: 'Notify you',
};

const ACTION_OUTCOME_TEXT: Record<SkillActionOutcome['outcome'], string> = {
  ran: 'Done',
  proposed: 'Suggested, waiting for you',
  refused: 'Not done',
  failed: 'Failed',
};

/** Why an action was refused or proposed, as a sentence; null when there is nothing to say. */
export function actionReasonText(reason: string | null): string | null {
  switch (reason) {
    case null:
      return null;
    case 'label_not_allowed':
      return 'Only your own labels can be used.';
    case 'not_own_thread':
      return 'Only threads in your own mailboxes can be changed.';
    case 'no_message':
      return 'The thread has no message to act on.';
    case 'policy':
    case 'untrusted_external':
    case 'untrusted_other_thread':
    case 'bulk':
    case 'send':
    case 'new_recipient_after_untrusted':
    case 'suggest_mode':
      return approvalReasonText(reason);
    default:
      return null;
  }
}

/** One line per action an `actions` skill chose: what, the outcome, and the model's reason. */
export function actionOutcomeText(action: SkillActionOutcome): {
  title: string;
  outcome: string;
  why: string;
  reason: string | null;
} {
  return {
    title: ACTION_KIND_TEXT[action.kind] ?? action.kind,
    outcome: ACTION_OUTCOME_TEXT[action.outcome] ?? action.outcome,
    why: action.why,
    reason: actionReasonText(action.reason),
  };
}

export type TextSegment = { kind: 'text'; text: string } | { kind: 'cite'; index: number };

/**
 * Splits model text at its reference tags (`[m1]`, `[t2]`, `[e3]`) and numbers them by first use.
 * The server lists citations in the same order (unknown tags left out), so tags map onto
 * `citations` only when the counts agree; otherwise the tags stay as text and the sources show
 * as a list.
 */
export function citationSegments(text: string, citations: readonly Citation[]): TextSegment[] {
  const order: string[] = [];
  for (const match of text.matchAll(/\[([mte]\d{1,4})\]/g)) {
    if (!order.includes(match[1]!)) order.push(match[1]!);
  }
  if (order.length === 0 || order.length !== citations.length) return [{ kind: 'text', text }];
  const segments: TextSegment[] = [];
  let at = 0;
  for (const match of text.matchAll(/\[([mte]\d{1,4})\]/g)) {
    if (match.index > at) segments.push({ kind: 'text', text: text.slice(at, match.index) });
    segments.push({ kind: 'cite', index: order.indexOf(match[1]!) });
    at = match.index + match[0].length;
  }
  if (at < text.length) segments.push({ kind: 'text', text: text.slice(at) });
  return segments;
}

/** The thread a citation opens (events open nothing from mail surfaces). */
export function citationThread(citation: Citation): string | null {
  return citation.kind === 'event' ? null : citation.threadId;
}

export const REWRITE_PRESET_LABELS: Record<RewritePresetKey, string> = {
  shorter: 'Shorter',
  clearer: 'Clearer',
  friendlier: 'Friendlier',
  fix_grammar: 'Fix grammar',
  custom: 'Custom…',
};

/** Texts added to the built-in tables, by code. An added text for a code wins over the built-in. */
export interface ExtraAiTexts {
  /** Error text by code. */
  errors?: Readonly<Record<string, string>> | undefined;
}

/** Error codes from AI runs and commands, as a sentence (codes only, never content). */
export function aiErrorText(code: string, extra?: ExtraAiTexts): string {
  return (
    (extra?.errors && Object.hasOwn(extra.errors, code) ? extra.errors[code] : undefined) ??
    builtInAiErrorText(code) ??
    'AI couldn’t finish. Try again.'
  );
}

function builtInAiErrorText(code: string): string | undefined {
  switch (code) {
    case 'not_configured':
    case 'capability_unavailable':
      return 'AI isn’t set up yet. Add a provider in AI settings.';
    case 'consent_required':
      return 'AI is off until you agree to what it sends. Turn it on in AI settings.';
    case 'ai_paused':
    case 'paused':
      return 'AI is paused. Resume it in AI settings.';
    case 'daily_ceiling':
    case 'ceiling':
      return 'The daily AI limit was reached.';
    case 'source_unavailable':
      return 'This AI provider is unavailable right now. Try again later.';
    case 'provider_unavailable':
    case 'provider_unreachable':
      return 'Your AI provider can’t be reached.';
    case 'provider_auth':
      return 'Your AI provider refused the key. Check AI settings.';
    case 'timeout':
      return 'AI stopped responding. Try again.';
    case 'stream_interrupted':
      return 'The answer was cut off. Try again.';
    case 'request_too_large':
      return 'That’s too much text for AI at once.';
    case 'cancelled':
    case 'aborted':
      return 'Stopped.';
    case 'network':
      return 'Can’t reach the server. Try again.';
    case 'needs_manual_send':
      return 'Open the draft and send it yourself.';
    default:
      return undefined;
  }
}
