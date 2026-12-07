// SPDX-License-Identifier: AGPL-3.0-only

// `draft_reply`: a reply to the latest message of the thread, as a draft the user reviews.
import type { BuiltInSkill } from '../registry.ts';

export const draftReply: BuiltInSkill = {
  key: 'draft_reply',
  name: 'Draft reply',
  description: 'Write a reply to the latest message of a thread, as a draft the user reviews.',
  prompt:
    'Write a reply to the latest message in the email thread, on behalf of the user. Answer ' +
    'what was asked; when a meeting time is requested, propose times that are free in the ' +
    "user's availability (in their time zone). Return only the body of the reply as plain " +
    'text: no subject line, no quoted history and no signature. Keep it concise and match the ' +
    'tone of the thread.',
  config: {
    context: [{ kind: 'thread' }, { kind: 'availability', days: 7 }],
    tools: 'none',
    output: 'draft',
    surfaces: ['thread', 'palette', 'chat', 'automation'],
    tier: 'standard',
    toolApprovals: {},
    memories: true,
  },
};
