// SPDX-License-Identifier: AGPL-3.0-only

// Read endpoints of tools and policy:
//
// - `GET /v1/ai/approvals` → `ApprovalList`: the caller's open calls (the dock's list and count).
// - `GET /v1/ai/tools` → `ToolList`: every registered tool with its effect and the caller's
//   policy for that effect (`send` is always `ask`).
//
// No route runs a tool: tools run only inside an agent run, as decided by the policy.
import type { ApprovalList, ToolList } from '@cophrase/contracts';
import type { z } from 'zod';
import type { ModuleApi } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';
import { listPendingApprovals } from '../runs/approvals.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { registryOf } from '../tools/registry.ts';

export function policyRoutes(deps: AiDeps) {
  return (api: ModuleApi) => {
    api.fastify.get(
      '/v1/ai/approvals',
      { config: { apiScope: 'read', summary: 'AI actions waiting for approval' } },
      async (request): Promise<z.infer<typeof ApprovalList>> => {
        const ctx = api.context(request);
        return { approvals: await listPendingApprovals(api.db, ctx, new Date(deps.now())) };
      },
    );

    api.fastify.get(
      '/v1/ai/tools',
      { config: { apiScope: 'read', summary: 'The AI tools and their policies' } },
      async (request): Promise<ToolList> => {
        const ctx = api.context(request);
        const { ai } = await loadAiSettings(api.db, ctx);
        return {
          tools: registryOf(api.modules)
            .list()
            .map((tool) => ({
              key: tool.key,
              effect: tool.effect,
              description: tool.description,
              policy: tool.effect === 'send' ? 'ask' : ai.approvalPolicy[tool.effect],
            })),
        };
      },
    );
  };
}
