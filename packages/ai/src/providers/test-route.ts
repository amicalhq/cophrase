// SPDX-License-Identifier: AGPL-3.0-only

// `POST /v1/ai/providers/:id/test`: one minimal call to the provider. The model is the body's
// `model`, else the first tier (fast, standard, strong, classify) mapped to this provider.
import { ModelRef, type ModelTier, type ProviderTestResult } from '@cophrase/contracts';
import { idSchema } from '@cophrase/ids';
import { ServerError, type ModuleApi } from '@cophrase/server';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { aiRuntime } from '../runtime/runtime.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { usableProvider } from './repository.ts';

const Params = z.object({ id: idSchema('aip') });
const Body = z.object({ model: ModelRef.shape.model.optional() }).nullish();

const TIER_ORDER: readonly ModelTier[] = ['fast', 'standard', 'strong', 'classify'];

export function providerTestRoutes(deps: AiDeps) {
  return (api: ModuleApi) => {
    api.fastify.post(
      '/v1/ai/providers/:id/test',
      { config: { apiScope: 'settings', summary: 'Test an AI provider' } },
      async (request): Promise<ProviderTestResult> => {
        const ctx = api.context(request);
        const params = Params.safeParse(request.params);
        if (!params.success) throw new ServerError('bad_request', 'Invalid provider id');
        const body = Body.safeParse(request.body);
        if (!body.success) throw new ServerError('bad_request', 'Invalid request');
        const row = await usableProvider(api.db, ctx, params.data.id);
        if (!row) throw new ServerError('not_found', 'No such provider');
        let model = body.data?.model;
        if (!model) {
          const { ai } = await loadAiSettings(api.db, ctx);
          model = TIER_ORDER.map((tier) => ai.tiers[tier]).find(
            (ref) => ref?.providerId === row.id,
          )?.model;
        }
        if (!model) throw new ServerError('bad_request', 'Name a model to test with');
        return aiRuntime(deps).testProvider(ctx, row.id, model);
      },
    );
  };
}
