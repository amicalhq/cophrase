// SPDX-License-Identifier: AGPL-3.0-only

// `ask`: Ask AI, the chat agent over the user's mail and calendar, with tools under the approval policy.
import type { BuiltInSkill } from '../registry.ts';

/**
 * Ask AI's tools: reads, plus additive, write and send tools under the approval policy (writes and
 * sends ask by default; sends always). Keys missing from the registry (the calendar module not
 * composed) are left out when the run starts.
 */
export const ASK_TOOLS = [
  'search_mail',
  'get_thread',
  'get_message',
  'list_labels',
  'availability',
  'calendar_context',
  'run_skill',
  'create_draft',
  'set_reminder',
  'label_thread',
  'archive_thread',
  'snooze_thread',
  'mark_read',
  'create_event',
  'send_draft',
  'respond_to_invite',
];

export const ask: BuiltInSkill = {
  key: 'ask',
  name: 'Ask AI',
  description: "Answer questions about the user's mail and calendar, and act on them.",
  prompt:
    "You are the user's email assistant. Answer from the context given and from your tools. " +
    'Cite the messages, threads and events you rely on with their reference tags, for ' +
    'example [m1] or [e2]: only tags shown in front of an item, never a tool name or a word ' +
    'in brackets such as [calendar]. Say so when you cannot find something instead of guessing.',
  config: {
    context: [{ kind: 'thread' }],
    tools: ASK_TOOLS,
    output: 'text',
    surfaces: ['chat', 'palette'],
    tier: 'standard',
    toolApprovals: {},
    memories: true,
  },
};
