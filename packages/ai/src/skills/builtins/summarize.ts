// SPDX-License-Identifier: AGPL-3.0-only

// `summarize`: a few bullet points about the invoked thread (reused while the thread is unchanged).
import type { BuiltInSkill } from '../registry.ts';

export const summarize: BuiltInSkill = {
  key: 'summarize',
  name: 'Summarize',
  description: 'Summarize an email thread: what it is about, decisions, open questions and asks.',
  prompt:
    'Summarize the email thread for the user in a few short bullet points: what it is about, ' +
    'what was decided, what is still open, and anything the user is asked to do (with dates). ' +
    'Write plain markdown without headings. Do not invent facts that are not in the thread.',
  config: {
    context: [{ kind: 'thread' }],
    tools: 'none',
    output: 'text',
    surfaces: ['thread', 'palette', 'chat'],
    tier: 'fast',
    toolApprovals: {},
    memories: false,
  },
};
