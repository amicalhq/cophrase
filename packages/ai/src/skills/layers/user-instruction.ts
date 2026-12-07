// SPDX-License-Identifier: AGPL-3.0-only

// The user's standing instruction for all AI help (`user_settings.ai.instruction`).
import type { PromptLayer } from './index.ts';

export const userInstructionLayer: PromptLayer = {
  key: 'user_instruction',
  text: ({ settings }) => {
    const instruction = settings.ai.instruction?.trim();
    return instruction ? `The user's standing instruction for all AI help:\n${instruction}` : null;
  },
};
