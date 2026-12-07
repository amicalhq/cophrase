// SPDX-License-Identifier: AGPL-3.0-only

// The user's accepted writing style, for skills with `config.memories`, framed as a note the user
// approved. Only an accepted style is read; a proposal never loads.
import { writingStyleText } from '../../memories/prompt.ts';
import { acceptedStyle } from '../../memories/store.ts';
import type { PromptLayer } from './index.ts';

export const writingStyleLayer: PromptLayer = {
  key: 'writing_style',
  text: async ({ db, ctx, settings, skill }) => {
    if (!skill.config.memories || settings.ai.memories.enabled === false) return null;
    return writingStyleText(await acceptedStyle(db, ctx));
  },
};
