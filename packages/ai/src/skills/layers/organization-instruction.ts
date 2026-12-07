// SPDX-License-Identifier: AGPL-3.0-only

// The organization's AI instructions (`organization_settings` key `ai.instructions`, written by
// owners and admins): the first layer, before the user's own instruction. A run that included
// it records the layer's key in its skill snapshot, which Activity shows.
import { loadOrganizationSetting } from '@cophrase/server';
import type { PromptLayer } from './index.ts';

export const ORGANIZATION_INSTRUCTION_LAYER = 'organization_instruction';

export const organizationInstructionLayer: PromptLayer = {
  key: ORGANIZATION_INSTRUCTION_LAYER,
  text: async ({ db, ctx }) => {
    const { text } = await loadOrganizationSetting(db, ctx.organizationId, 'ai.instructions');
    const instruction = text?.trim();
    return instruction
      ? `Your workspace's standing instructions for all AI help (set by its admins):\n${instruction}`
      : null;
  },
};
