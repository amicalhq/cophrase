// SPDX-License-Identifier: AGPL-3.0-only

// `POST /v1/ai/webhooks/:id/test`: one signed attempt of a sample payload (fresh ids, no message,
// no content) to the caller's endpoint, with the same egress check, pinning, redirect refusal,
// timeout and response cap as deliveries. Answers the status code or a safe code; never the
// response body. It does not retry and does not change the endpoint's status. At most
// `WEBHOOK_TEST_LIMIT` per user and minute (`rate_limited`).
import { WebhookPayload, type WebhookTestResult } from '@cophrase/contracts';
import { idSchema, newId } from '@cophrase/ids';
import { ServerError, type ModuleApi } from '@cophrase/server';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { takeWebhookToken } from './limits.ts';
import { openEndpointSecrets, ownEndpoint } from './repository.ts';
import { webhookHeaders } from './signing.ts';
import { attemptWebhook } from './transport.ts';

const Params = z.object({ id: idSchema('awh') });

export function webhookTestRoutes(deps: AiDeps) {
  return (api: ModuleApi) => {
    api.fastify.post(
      '/v1/ai/webhooks/:id/test',
      { config: { apiScope: 'settings', summary: 'Send a test delivery to a webhook' } },
      async (request): Promise<WebhookTestResult> => {
        const ctx = api.context(request);
        const params = Params.safeParse(request.params);
        if (!params.success) throw new ServerError('bad_request', 'Invalid endpoint id');
        takeWebhookToken(deps, 'test', ctx);
        const endpoint = await ownEndpoint(api.db, ctx, params.data.id);
        if (!endpoint) throw new ServerError('not_found', 'No such endpoint');
        const secrets = await openEndpointSecrets(api.db, deps.options.cipher, endpoint);
        if (!secrets.ok)
          return { ok: false, statusCode: null, code: secrets.code, latencyMs: null };
        const deliveryId = `whd_test_${randomBytes(12).toString('hex')}`;
        const body = JSON.stringify(
          WebhookPayload.parse({
            version: 1,
            type: 'automation.step',
            id: deliveryId,
            automationId: newId('rul'),
            runId: newId('run'),
            trigger: 'manual',
            occurredAt: new Date(deps.now()).toISOString(),
            message: null,
            event: null,
          }),
        );
        const result = await attemptWebhook(deps, ctx.deployment, {
          url: endpoint.url,
          headers: webhookHeaders({
            deliveryId,
            body,
            signingSecret: secrets.signingSecret,
            authHeader: secrets.authHeader,
            now: deps.now(),
          }),
          body,
        });
        switch (result.kind) {
          case 'refused':
            return { ok: false, statusCode: null, code: result.code, latencyMs: null };
          case 'error':
            return { ok: false, statusCode: null, code: result.code, latencyMs: result.latencyMs };
          case 'response': {
            const ok = result.status >= 200 && result.status < 300;
            return {
              ok,
              statusCode: result.status,
              code: ok ? null : `http_${result.status}`,
              latencyMs: result.latencyMs,
            };
          }
        }
      },
    );
  };
}
