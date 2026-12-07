// SPDX-License-Identifier: AGPL-3.0-only

// The system prompt layers that come before a skill's own prompt, in a fixed order: the
// organization's AI instructions (owners and admins set them), the user's standing
// instruction, the user's accepted memories and their writing style (both only for skills with
// `config.memories`). One file per layer; this list fixes the order.
//
// Layers are text under the user's instruction: they never change tools, approvals or the policy.
// After the untrusted-data notice and before the skill prompt (`run.ts`, `ask.ts`).
import type { SkillConfig } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { UserAiSettings } from '../../runtime/settings.ts';
import { memoriesLayer } from './memories.ts';
import { organizationInstructionLayer } from './organization-instruction.ts';
import { userInstructionLayer } from './user-instruction.ts';
import { writingStyleLayer } from './writing-style.ts';

export interface PromptLayerInput {
  db: Executor;
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> };
  /** The user's AI settings as loaded for the run. */
  settings: UserAiSettings;
  skill: { config: Pick<SkillConfig, 'memories'> };
}

export interface PromptLayer {
  key: string;
  /** The layer's text, or null when it adds nothing for this user and skill. */
  text: (input: PromptLayerInput) => Promise<string | null> | string | null;
}

export const PROMPT_LAYERS: readonly PromptLayer[] = [
  organizationInstructionLayer,
  userInstructionLayer,
  memoriesLayer,
  writingStyleLayer,
];

/** The non-empty layers for a run, in order, with their keys (a run records the keys). */
export async function promptLayerSet(
  input: PromptLayerInput,
): Promise<{ texts: string[]; keys: string[] }> {
  const texts: string[] = [];
  const keys: string[] = [];
  for (const layer of PROMPT_LAYERS) {
    const text = (await layer.text(input))?.trim();
    if (text) {
      texts.push(text);
      keys.push(layer.key);
    }
  }
  return { texts, keys };
}

/** The non-empty layers for a run, in order. */
export async function promptLayers(input: PromptLayerInput): Promise<string[]> {
  return (await promptLayerSet(input)).texts;
}
