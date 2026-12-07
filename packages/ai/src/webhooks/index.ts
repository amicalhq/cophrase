// SPDX-License-Identifier: AGPL-3.0-only

// Webhook endpoints (registration, signing secrets, the egress check), the delivery job of the
// webhook automation step and of event subscriptions, subscriptions to pipeline events, and the
// test endpoint. This folder's part of the `ai` module (see ../contribution.ts); the step kind
// itself is `automations/steps/webhook.ts`.
import type { AiPart } from '../contribution.ts';
import { webhookCommands } from './commands.ts';
import { AI_WEBHOOK_JOB, webhookJob } from './delivery.ts';
import { webhookEndpointEntity } from './repository.ts';
import { webhookSubscriptionCommands, webhookSubscriptionEntity } from './subscriptions.ts';
import { webhookTestRoutes } from './test-route.ts';

export const webhooksPart: AiPart = (deps) => ({
  commands: [...webhookCommands(deps), ...webhookSubscriptionCommands()],
  entities: [webhookEndpointEntity, webhookSubscriptionEntity],
  jobs: { [AI_WEBHOOK_JOB]: webhookJob(deps) },
  routes: webhookTestRoutes(deps),
});

export {
  AI_WEBHOOK_JOB,
  deliverAttempt,
  deliveryJobs,
  deliveryQueued,
  nextAttemptAt,
  queueDeliveryTx,
  verdictOf,
  WEBHOOK_BACKOFF_MS,
  WEBHOOK_FAILING_AFTER,
  type DeliveryJobPayload,
  type WebhookDeliveryStep,
  type WebhookQueuedStep,
} from './delivery.ts';
export {
  resetWebhookLimits,
  takeWebhookToken,
  WEBHOOK_TEST_LIMIT,
  WEBHOOK_URL_LIMIT,
} from './limits.ts';
export {
  eventDeliveryIdOf,
  queueEventDeliveriesTx,
  queueProposalEventsTx,
  queueRunEventTx,
  type SubscribedEvent,
} from './events.ts';
export { buildWebhookBody, buildWebhookMessage, deliveryIdOf, payloadTrigger } from './payload.ts';
export {
  ownSubscription,
  toWebhookSubscription,
  type WebhookSubscriptionRow,
} from './subscriptions.ts';
export {
  generateSigningSecret,
  ownEndpoint,
  toWebhookEndpoint,
  WEBHOOK_AUTH_SECRET_KIND,
  WEBHOOK_SIGNING_SECRET_KIND,
  type WebhookEndpointRow,
} from './repository.ts';
export { signingKey, signWebhook, webhookHeaders } from './signing.ts';
export {
  attemptWebhook,
  setWebhookTransport,
  WEBHOOK_RESPONSE_CAP_BYTES,
  type WebhookAttemptResult,
  type WebhookFetchFor,
  type WebhookTransport,
} from './transport.ts';
