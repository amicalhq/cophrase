// SPDX-License-Identifier: AGPL-3.0-only

// What one agent call of a skill run gets from tools and policy: the registry's tools the skill
// names, the runtime's `decide` over the user's approval policy, the untrusted floors and the
// invoked skill's "always allow", the effect and reason of asked calls, and which tools read
// untrusted content. Built fresh for every agent call (the first and each resume), so a changed
// setting or a new "always allow" applies from the next call on.
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { ToolSet } from 'ai';
import type { AiDeps } from '../contribution.ts';
import type { RunTrust } from '../runtime/budget.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import type { AgentPolicy } from '../runtime/runtime.ts';
import type { CitationRegistry } from '../skills/context.ts';
import { skillTrustOf, type ResolvedSkill } from '../skills/registry.ts';
import { registryOf, type ToolRegistry } from '../tools/registry.ts';
import { buildToolSet, untrustedOutput } from '../tools/toolset.ts';
import { draftPreview, threadCorrespondents } from '../tools/draft-preview.ts';
import { SEND_DRAFT_TOOL } from '../tools/mail.ts';
import { createDecider, type ApprovalDetails, type Decider } from './policy.ts';

export interface AgentToolsInput {
  ctx: RequestContext;
  runId: Id<'run'>;
  /** The skill the user invoked (its tools and "always allow"; never a model-picked one). */
  skill: Pick<ResolvedSkill, 'key' | 'config' | 'origin'>;
  /** The thread the run was invoked on; null for a thread-less chat. */
  invokedThreadId: Id<'thr'> | null;
  trust: RunTrust;
  /** 0 for the run's first agent call, one more per resume (part of every command id). */
  segment: number;
  /** A skill run of an automation in `suggest` mode: every call but a read asks. */
  suggestOnly?: boolean;
}

export interface AgentTools {
  tools: (citations: CitationRegistry) => ToolSet;
  decide: NonNullable<AgentPolicy['decide']>;
  describeCall: Decider['describeCall'];
  untrustedTools: string[];
  /** The tool keys offered to the model. */
  keys: string[];
}

/** The module's tool registry (every loaded module's `tools`). */
export function toolRegistry(deps: AiDeps): ToolRegistry {
  return registryOf(deps.api().modules);
}

export async function agentTools(deps: AiDeps, input: AgentToolsInput): Promise<AgentTools> {
  const registry = toolRegistry(deps);
  const settings = await loadAiSettings(deps.database(), input.ctx);
  const picked = registry.pick(input.skill.config.tools);
  const db = deps.database();
  let correspondents: Promise<Set<string> | null> | undefined;
  // Read once per agent call; an unreadable thread knows nobody (every recipient is new).
  const knownAddresses = () =>
    (correspondents ??= input.invokedThreadId
      ? threadCorrespondents(db, input.ctx, input.invokedThreadId).catch(() => new Set<string>())
      : Promise.resolve(null));
  // Sending a draft shows (and binds the approval to) the draft's exact content; after
  // untrusted content, a recipient the user has not sent to in the invoked thread is called out.
  const details: ApprovalDetails = async (call, _verdict, state) => {
    if (call.toolName !== SEND_DRAFT_TOOL) return null;
    const draftId = (call.input as { draftId?: unknown } | null)?.draftId;
    if (typeof draftId !== 'string') return null;
    const preview = await draftPreview(db, input.ctx, draftId as Id<'drf'>, await knownAddresses());
    if (!preview) return null;
    // `send_draft` refuses a draft only the user can send before it looks for an approval
    // (`needs_manual_send`): asking would only make an approval that can never send.
    if (preview.needsManualSend) return { toolRefuses: true as const };
    return {
      preview,
      ...(state.readUntrusted && preview.newRecipients.length > 0
        ? { reason: 'new_recipient_after_untrusted' as const }
        : {}),
    };
  };
  const decider = createDecider(
    registry,
    {
      policy: settings.ai.approvalPolicy,
      toolApprovals: input.skill.config.toolApprovals,
      invokedThreadId: input.invokedThreadId,
      skillTrust: skillTrustOf(input.skill),
      ...(input.suggestOnly ? { suggestOnly: true } : {}),
    },
    details,
  );
  return {
    tools: (citations) =>
      buildToolSet({
        deps,
        ctx: input.ctx,
        run: {
          id: input.runId,
          organizationId: input.ctx.organizationId,
          userId: input.ctx.userId,
        },
        tools: picked,
        trust: input.trust,
        citations,
        segment: input.segment,
      }),
    decide: (call, state) => decider.decide(call, state),
    describeCall: (call) => decider.describeCall(call),
    untrustedTools: picked.filter((tool) => untrustedOutput(tool)).map((tool) => tool.key),
    keys: picked.map((tool) => tool.key),
  };
}
