// SPDX-License-Identifier: AGPL-3.0-only

// `brief`: the daily brief over mail since the last run and today's calendar, delivered to Briefs.
import type { BuiltInSkill } from '../registry.ts';

export const brief: BuiltInSkill = {
  key: 'brief',
  name: 'Daily brief',
  description: 'Brief the user on mail since the last brief and on today’s calendar.',
  prompt:
    'Write a short daily brief in markdown: first what needs the user (replies owed, ' +
    'requests, deadlines), then other notable mail grouped by topic, then today’s meetings. ' +
    'Skip newsletters and notifications unless they need action. After each point, cite the ' +
    'messages or events it comes from with their reference tags, for example [m3] or [e1]. ' +
    'Use only headings, lists, emphasis and plain text; no links, images or HTML.',
  config: {
    context: [{ kind: 'messageSet', sinceLastRun: true }, { kind: 'calendarToday' }],
    tools: 'none',
    output: 'text',
    surfaces: ['automation', 'chat', 'palette'],
    tier: 'standard',
    toolApprovals: {},
    memories: false,
  },
};
