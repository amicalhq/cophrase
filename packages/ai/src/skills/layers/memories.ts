// SPDX-License-Identifier: AGPL-3.0-only

// The user's accepted memories, for skills with `config.memories`: newest first, whole entries
// within what is left of `AI_LIMITS.memoryTokens` after the writing style, framed as notes the
// user approved (see ../../memories/prompt.ts). Nothing proposed or rejected is ever read.
import { memoriesText, styleTokens } from '../../memories/prompt.ts';
import { acceptedMemories, acceptedStyle } from '../../memories/store.ts';
import type { PromptLayer } from './index.ts';

export const memoriesLayer: PromptLayer = {
  key: 'memories',
  text: async ({ db, ctx, settings, skill }) => {
    if (!skill.config.memories || settings.ai.memories.enabled === false) return null;
    const [memories, style] = await Promise.all([
      acceptedMemories(db, ctx),
      acceptedStyle(db, ctx),
    ]);
    return memoriesText(memories, styleTokens(style));
  },
};
