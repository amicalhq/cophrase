// SPDX-License-Identifier: AGPL-3.0-only

// An ask across the user's mail: Ask AI over every workspace the user can reach.
//
// - The workspaces are read from the user's memberships (retrieval.ts), never passed in. With one
//   reachable workspace (or a token caller) the ask is an ordinary Ask AI in the home.
// - The run and its history live in the home: the chat route runs the ask in it whatever
//   workspace the request names (`crossAskHome`).
// - The provider is chosen before anything is read, and the answer is generated once:
//   1. a provider source's row in the workspace the first source that picks one names
//      (`ProviderSource.pickWorkspace`), if the source is available there and admits a call now;
//      calls are admitted there and the source is told of each with that workspace
//      (`SourceCall.sourceOrganizationId`);
//   2. else the user's own key in the home (their tier models, only providers they own);
//   3. else the ask is not run: `{ status: 'unavailable', reason: 'no_provider' }`. It never
//      reads only part of the user's mail.
//   A workspace's own provider (owner `organization`) is never used.
// - The chat step records that the run is an ask across workspaces and its provider, so a resume
//   after approvals keeps both (policy/resume.ts).
// - Later turns of the same conversation that are not asks across workspaces never see their
//   answers: `withoutCrossAnswers` drops them from the history before a workspace's own provider
//   could read them.
// - Retrieval fans out per workspace (retrieval.ts); tool calls that act run as commands in the
//   mail's own workspace (tools.ts).
import type { ModelTier } from '@cophrase/contracts';
import { organizationScope, type Database } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { ModelMessage } from 'ai';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { admitThrough, pickSourceWorkspace } from '../provider-sources.ts';
import { agentTools, toolRegistry } from '../policy/agent.ts';
import { createRunTrust, type RunTrust } from '../runtime/budget.ts';
import type { AgentPolicy, AgentStep, AiCallContext, AskProvider } from '../runtime/runtime.ts';
import { loadAiSettings, tierCandidates } from '../runtime/settings.ts';
import { aiProviders, aiRuns } from '../schema.ts';
import { askAi, type AskResult } from '../skills/ask.ts';
import { runnableSkill } from '../skills/run.ts';
import { skillStepsOf } from '../skills/steps.ts';
import { reachableWorkspaces } from './retrieval.ts';
import { crossWorkspaceToolSet } from './tools.ts';

/** Why an ask across workspaces was not run. */
export type CrossAskUnavailableReason = 'no_provider';

export type CrossAskOutcome =
  | { status: 'unavailable'; reason: CrossAskUnavailableReason }
  | {
      status: 'answered';
      /** Null: one reachable workspace, answered as an ordinary Ask AI in the home. */
      provider: AskProvider | null;
      /** The workspace whose provider answered (the home unless a source row elsewhere). */
      providerOrganizationId: Id<'org'>;
      ask: AskResult;
    };

/** Whether the user has one of their own providers among the tier's models in `ctx`'s workspace. */
async function hasOwnProvider(
  db: Database,
  ctx: RequestContext,
  tier: ModelTier,
): Promise<boolean> {
  const settings = await loadAiSettings(db, ctx);
  if (!settings.ai.dataSharingAcknowledgedAt) return false;
  const ids = [...new Set(tierCandidates(settings.ai, tier).map((ref) => ref.providerId))];
  if (ids.length === 0) return false;
  const rows = await db
    .select({ id: aiProviders.id })
    .from(aiProviders)
    .where(
      organizationScope(ctx).where(
        aiProviders,
        and(
          inArray(aiProviders.id, ids),
          eq(aiProviders.ownerType, 'user'),
          eq(aiProviders.ownerId, ctx.userId),
        ),
      ),
    );
  return rows.length > 0;
}

/**
 * The provider an ask across `contexts` (from `reachableWorkspaces`) would use (see the header),
 * or null when AI is not available for it. Reads no mail.
 */
export async function crossAskProvider(
  deps: AiDeps,
  contexts: readonly RequestContext[],
  tier: ModelTier,
): Promise<AskProvider | null> {
  if (!deps.adapters) return null;
  const home = contexts[0]!;
  const db = deps.database();
  const now = new Date(deps.now());
  const picked = await pickSourceWorkspace(deps.options.providerSources ?? [], db, {
    userId: home.userId,
    candidateOrganizationIds: contexts.map((ctx) => ctx.organizationId),
    now,
  });
  const served = picked && contexts.find((ctx) => ctx.organizationId === picked.organizationId);
  if (
    picked &&
    served &&
    (await picked.source.available(db, served.organizationId)) &&
    (
      await admitThrough(picked.source, db, {
        organizationId: served.organizationId,
        userId: home.userId,
        tier,
        now,
      })
    ).ok
  ) {
    return { kind: 'source', sourceId: picked.source.id, organizationId: served.organizationId };
  }
  if (await hasOwnProvider(db, home, tier)) return { kind: 'own' };
  return null;
}

/** How far back the answers of asks across workspaces are looked up (`withoutCrossAnswers`). */
const CROSS_HISTORY_DAYS = 30;
const CROSS_HISTORY_RUNS = 100;

function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The conversation without assistant turns that were answers of the user's asks across
 * workspaces (matched against the stored answers of their recent cross runs in the home), so a
 * turn answered by one workspace's provider never reads what another workspace's mail said.
 */
export async function withoutCrossAnswers(
  deps: AiDeps,
  home: RequestContext,
  messages: readonly ModelMessage[],
): Promise<ModelMessage[]> {
  const assistant = messages.filter((m) => m.role === 'assistant');
  if (assistant.length === 0) return [...messages];
  const since = new Date(deps.now() - CROSS_HISTORY_DAYS * 86_400_000);
  const runs = await deps
    .database()
    .select({ steps: aiRuns.steps })
    .from(aiRuns)
    .where(
      organizationScope(home).where(
        aiRuns,
        eq(aiRuns.userId, home.userId),
        gte(aiRuns.startedAt, since),
        sql`${aiRuns.steps} @> ${JSON.stringify([{ kind: 'chat', crossWorkspace: {} }])}::jsonb`,
      ),
    )
    .orderBy(desc(aiRuns.startedAt))
    .limit(CROSS_HISTORY_RUNS);
  const answers = runs
    .flatMap((run) => skillStepsOf(run, 'output').map((step) => normalized(step.text)))
    .filter((text) => text.length > 0);
  if (answers.length === 0) return [...messages];
  return messages.filter((message) => {
    if (message.role !== 'assistant' || typeof message.content !== 'string') return true;
    const text = normalized(message.content);
    return !answers.some((answer) => text.includes(answer) || answer.includes(text));
  });
}

export interface CrossAskInput {
  /** The conversation (user and assistant turns), newest last; the last one is the user's. */
  messages: ModelMessage[];
  runId?: Id<'run'>;
  /** Earlier turns came from the model: the run is untrusted from the start. */
  historyUntrusted?: boolean;
  trust?: RunTrust;
  signal?: AbortSignal;
  onStepFinish?: (step: AgentStep) => void | Promise<void>;
  onTextDelta?: (delta: string, step: number) => void | Promise<void>;
  notifyChanges?: AiCallContext['notifyChanges'];
  /** Replaces the approval decision for model-chosen calls (tests). */
  decide?: AgentPolicy['decide'];
}

/** Ask AI over every reachable workspace (see the header). */
export async function askAcrossWorkspaces(
  deps: AiDeps,
  home: RequestContext,
  input: CrossAskInput,
): Promise<CrossAskOutcome> {
  const db = deps.database();
  const skill = await runnableSkill(deps, home, 'ask', 'chat');
  const contexts = await reachableWorkspaces(db, home);
  const runId = input.runId ?? newId('run');
  const trust = input.trust ?? createRunTrust(input.historyUntrusted ?? false);
  const agent = await agentTools(deps, {
    ctx: home,
    runId,
    skill,
    invokedThreadId: null,
    trust,
    segment: 0,
  });
  const common = {
    skill,
    historyUntrusted: input.historyUntrusted ?? false,
    runId,
    trust,
    decide: input.decide ?? agent.decide,
    describeCall: agent.describeCall,
    untrustedTools: agent.untrustedTools,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onStepFinish ? { onStepFinish: input.onStepFinish } : {}),
    ...(input.onTextDelta ? { onTextDelta: input.onTextDelta } : {}),
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  };
  if (contexts.length === 1) {
    // Nothing to fan out over: an ordinary Ask AI in the home, on any provider it may use there.
    const ask = await askAi(deps, home, {
      ...common,
      messages: await withoutCrossAnswers(deps, home, input.messages),
      tools: agent.tools,
    });
    return { status: 'answered', provider: null, providerOrganizationId: home.organizationId, ask };
  }
  const provider = await crossAskProvider(deps, contexts, skill.config.tier);
  if (!provider) return { status: 'unavailable', reason: 'no_provider' };
  const askSource =
    provider.kind === 'source'
      ? { sourceId: provider.sourceId, organizationId: provider.organizationId }
      : null;
  const picked = toolRegistry(deps).pick(skill.config.tools);
  const ask = await askAi(deps, home, {
    ...common,
    messages: input.messages,
    tools: (citations) =>
      crossWorkspaceToolSet({
        deps,
        home,
        contexts,
        runId,
        tools: picked,
        trust,
        citations,
        segment: 0,
        askSource,
      }),
    provider,
  });
  return {
    status: 'answered',
    provider,
    providerOrganizationId: askSource?.organizationId ?? home.organizationId,
    ask,
  };
}
