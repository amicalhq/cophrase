// SPDX-License-Identifier: AGPL-3.0-only

// `rewrite`: the composer selection rewritten by a preset or the user's instruction (`REWRITE_PRESETS`).
import type { BuiltInSkill } from '../registry.ts';

export const rewrite: BuiltInSkill = {
  key: 'rewrite',
  name: 'Rewrite',
  description: 'Rewrite selected text in the composer: shorter, clearer, friendlier or fixed.',
  prompt:
    'Rewrite the selected text as instructed. Return only the rewritten text, in the same ' +
    'language and format, with no preamble or explanation.',
  config: {
    context: [{ kind: 'selection' }],
    tools: 'none',
    output: 'text',
    surfaces: ['composer', 'chat'],
    tier: 'fast',
    toolApprovals: {},
    memories: true,
  },
};
