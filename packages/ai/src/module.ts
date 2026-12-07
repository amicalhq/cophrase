// SPDX-License-Identifier: AGPL-3.0-only

// The `ai` server module: providers and model tiers, the labeling pass, automations, skills
// (built-in and custom), tools and policy, runs and Activity, webhooks, memories, semantic search
// and natural-language rules. It requires `mail`; calendar reads are used when the calendar module
// is composed. Mail and calendar never import it.
//
// Each folder contributes through its own `index.ts` (an `AiPart`, see contribution.ts); this file
// only assembles them, so areas add files without editing it.
//
// Composition (the host that boots the server, the desktop utility):
//
//   const ai = createAiModule({ adapters });
//   const mail = createMailModule({ ..., domainEvents: ai.domainEvents });
//   modules: [..., mail, calendar.module, ai.module]
//
// The sink is per server instance: a server composed without the ai module writes no events.
import { createMcpToolRunner } from './mcp/runner.ts';
import type { Database } from '@cophrase/db';
import type { DomainEventSink } from '@cophrase/mail';
import {
  defineModule,
  ServerError,
  workspaceAccess,
  type CapabilityContext,
  type ModuleApi,
  type ServerModule,
} from '@cophrase/server';
import { fileURLToPath } from 'node:url';
import { activityPart } from './activity/index.ts';
import { automationsPart } from './automations/index.ts';
import { briefsPart } from './briefs/index.ts';
import { chatPart } from './chat/index.ts';
import { compilePart } from './compile/index.ts';
import { consentPart, consentState } from './consent/index.ts';
import type { AiContribution, AiDeps, AiModuleOptions, AiPart } from './contribution.ts';
import { aiDomainEventSink } from './domain-events.ts';
import { embeddingsPart } from './embeddings/index.ts';
import { AI_MODULE_ID, AI_SCHEMA } from './ids.ts';
import { labelingPart } from './labeling/index.ts';
import { aiArchiveLifecycle, lifecyclePart } from './lifecycle/index.ts';
import { memoriesPart } from './memories/index.ts';
import { pipelinePart } from './pipeline/index.ts';
import { policyPart } from './policy/index.ts';
import { proposalsPart } from './proposals/index.ts';
import { providersPart } from './providers/index.ts';
import { runsPart } from './runs/index.ts';
import { runtimePart } from './runtime/index.ts';
import { schedulerPart } from './scheduler/index.ts';
import {
  aiBriefs,
  aiMemories,
  aiMemoryTombstones,
  aiProviders,
  aiSkills,
  embeddingModels,
  rules,
  webhookEndpoints,
  webhookSubscriptions,
} from './schema.ts';
import { BUILT_IN_SKILL_DEFINITIONS, skillsPart } from './skills/index.ts';
import { skillMdPart } from './skills/skill-md/index.ts';
import { toolsPart } from './tools/index.ts';
import { webhooksPart } from './webhooks/index.ts';
import { aiLifecycle } from './lifecycle.ts';
import { mailWorkAvailability } from './runtime/availability.ts';
import { crossAskProvider } from './cross-workspace/ask.ts';
import { crossAskHome, reachableWorkspaces } from './cross-workspace/retrieval.ts';
import { checkProviderSources } from './provider-sources.ts';

/** In assembly order (it decides nothing about pipeline order). */
export const AI_PARTS: readonly AiPart[] = [
  runtimePart,
  providersPart,
  runsPart,
  consentPart,
  labelingPart,
  activityPart,
  toolsPart,
  policyPart,
  skillsPart,
  skillMdPart,
  chatPart,
  briefsPart,
  automationsPart,
  proposalsPart,
  pipelinePart,
  schedulerPart,
  webhooksPart,
  memoriesPart,
  embeddingsPart,
  compilePart,
  lifecyclePart,
];

export interface AiComposition {
  module: ServerModule;
  deps: AiDeps;
  /** Pass to `createMailModule({ domainEvents })`: new mail's events feed the ai pipeline. */
  domainEvents: DomainEventSink;
}

/** Merges parts; a command type, entity or job kind defined twice is a programming error. */
export function mergeParts(contributions: readonly AiContribution[]): Required<AiContribution> {
  const commands = contributions.flatMap((c) => c.commands ?? []);
  const tools = contributions.flatMap((c) => c.tools ?? []);
  const entities = contributions.flatMap((c) => c.entities ?? []);
  const jobs: AiContribution['jobs'] = {};
  for (const contribution of contributions) {
    for (const [kind, job] of Object.entries(contribution.jobs ?? {})) {
      if (kind in jobs) throw new Error(`ai job "${kind}" is defined twice`);
      jobs[kind] = job;
    }
  }
  for (const [what, names] of [
    ['command', commands.map((c) => c.type)],
    ['entity', entities.map((e) => e.name)],
    ['tool', tools.map((t) => t.key)],
  ] as const) {
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) throw new Error(`ai ${what} "${name}" is defined twice`);
      seen.add(name);
    }
  }
  const routes = contributions.flatMap((c) => (c.routes ? [c.routes] : []));
  const labelPresets = contributions.flatMap((c) => c.labelPresets ?? []);
  return {
    commands,
    labelPresets,
    entities,
    jobs,
    tools,
    routes: async (api) => {
      for (const register of routes) await register(api);
    },
  };
}

/**
 * The `aiAcrossWorkspaces` capability for the request's person: absent unless they reach several
 * workspaces (an ask over all their mail is then an ordinary Ask AI); disabled with
 * `no_provider` when the server runs no AI, their home is suspended, or no provider could answer
 * such an ask now (cross-workspace/ask.ts). The ask runs in their home whatever workspace the
 * request names, so the answer is the same in each. It reads every reachable workspace, so a
 * failure in any of them reports it disabled (and is logged) instead of failing the capabilities
 * read.
 */
async function acrossWorkspaces(
  deps: AiDeps,
  ctx: CapabilityContext,
  log: ((obj: object, message: string) => void) | undefined,
): Promise<{ version: 1; enabled?: false; reason?: 'no_provider' } | undefined> {
  const off = { version: 1, enabled: false, reason: 'no_provider' } as const;
  // No adapters: no provider runs at all.
  if (!deps.adapters) return off;
  try {
    let home;
    try {
      home = await crossAskHome(ctx.db, ctx);
    } catch (error) {
      // Their home (another workspace than the request's) is suspended: no ask runs.
      if (error instanceof ServerError && error.code === 'forbidden') return off;
      throw error;
    }
    // The request's own workspace is their home and it is suspended: no ask runs there either.
    if ((await workspaceAccess(ctx.db, home.organizationId)).state === 'suspended') return off;
    const contexts = await reachableWorkspaces(ctx.db, home);
    if (contexts.length < 2) return undefined;
    return (await crossAskProvider(deps, contexts, 'standard')) ? { version: 1 } : off;
  } catch (error) {
    // Name and message only: never a provider's endpoint or key.
    log?.(
      {
        event: 'ai_across_workspaces_failed',
        organizationId: ctx.organizationId,
        error: error instanceof Error ? { name: error.name, message: error.message } : 'unknown',
      },
      'could not tell whether an ask across workspaces can run; reported as unavailable',
    );
    return off;
  }
}

export function createAiModule(
  options: AiModuleOptions = {},
  parts: readonly AiPart[] = AI_PARTS,
): AiComposition {
  let db: Database | undefined;
  let attached: ModuleApi | undefined;
  const deps: AiDeps = {
    options,
    now: options.now ?? Date.now,
    adapters: options.adapters ?? null,
    database: () => {
      if (!db) throw new Error('The ai module is not attached to a database');
      return db;
    },
    api: () => {
      if (!attached) throw new Error('The ai module is not attached to a server');
      return attached;
    },
  };
  checkProviderSources(options.providerSources ?? []);
  const merged = mergeParts(parts.map((part) => part(deps)));

  const module = defineModule({
    id: AI_MODULE_ID,
    capabilities: async (ctx) => {
      // Whether the caller agreed to send content to the AI provider, and to whom (consent/).
      const consent = await consentState(deps, ctx, ctx.db);
      const across = await acrossWorkspaces(deps, ctx, (obj, message) =>
        attached?.fastify.log.warn(obj, message),
      );
      return {
        // Work on this workspace's mail, on a provider the caller may use here.
        aiMailWork: (await mailWorkAvailability(deps, ctx, ctx.db)).available
          ? { version: 1 }
          : { version: 1, enabled: false, reason: 'no_provider' },
        ...(across ? { aiAcrossWorkspaces: across } : {}),
        ai: {
          version: 1,
          // The desktop app runs nothing while the app is closed; schedules catch up once.
          runsWhileClosed: ctx.deployment === 'remote',
          // The desktop app may reach a model server on this machine.
          localModels: ctx.deployment === 'embedded',
          // The embedding job and vector retrieval (embeddings/) need embedding models.
          semanticSearch: options.adapters?.model.embeddingModel !== undefined,
          // Endpoints can subscribe to pipeline events (webhooks/subscriptions.ts).
          webhookSubscriptions: true,
          ...(consent ? { consent } : {}),
        },
      };
    },
    requires: { modules: ['mail'] },
    // MCP clients' tool calls, as `mcp` runs (mcp/runner.ts).
    mcpTools: createMcpToolRunner(deps),
    migrations: {
      schema: AI_SCHEMA,
      folder: fileURLToPath(new URL('./migrations', import.meta.url)),
    },
    // Embeddings are rebuilt by the job, not backed up.
    localData: {
      tables: [
        aiProviders,
        aiSkills,
        rules,
        aiBriefs,
        aiMemories,
        aiMemoryTombstones,
        embeddingModels,
        webhookEndpoints,
        webhookSubscriptions,
      ],
    },
    skills: BUILT_IN_SKILL_DEFINITIONS,
    tools: merged.tools,
    commands: merged.commands,
    entities: merged.entities,
    // Removal (purge) and export share the hook.
    dataLifecycle: { ...aiLifecycle, ...aiArchiveLifecycle(deps) },
    jobs: merged.jobs,
    labelPresets: merged.labelPresets,
    async routes(api) {
      db = api.db;
      attached = api;
      // An envelope cipher keeps its data keys in the server's database.
      options.cipher?.attach?.(api.db);
      await merged.routes(api);
    },
  });
  return { module, deps, domainEvents: aiDomainEventSink };
}
