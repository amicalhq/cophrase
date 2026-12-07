// SPDX-License-Identifier: AGPL-3.0-only

// Synced collections of the AI settings entities: memories and the writing style, the semantic
// search model, webhook endpoints and their event subscriptions (scope `user`; the endpoint never
// carries a secret). A UI creates each once per connection and reads it with its own live-query
// hook.
import {
  AI_ENTITIES,
  AiMemory,
  EmbeddingModel,
  WebhookEndpoint,
  WebhookSubscription,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { userScopes } from '../mail/collections.ts';
import { createSyncedCollection, type SyncedCollection } from '../sync/synced-collection.ts';

export function createAiMemoryCollection(
  api: ApiClient,
  id = 'ai-memory',
): SyncedCollection<AiMemory, Id<'amr'>> {
  return createSyncedCollection<AiMemory, Id<'amr'>>({
    id,
    api,
    entity: AI_ENTITIES.aiMemory,
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => AiMemory.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
}

export function createEmbeddingModelCollection(
  api: ApiClient,
  id = 'ai-embedding-model',
): SyncedCollection<EmbeddingModel, Id<'emd'>> {
  return createSyncedCollection<EmbeddingModel, Id<'emd'>>({
    id,
    api,
    entity: AI_ENTITIES.embeddingModel,
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => EmbeddingModel.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
}

/** Webhook subscriptions to pipeline events (one per endpoint, with its last delivery). */
export function createWebhookSubscriptionCollection(
  api: ApiClient,
  id = 'ai-webhook-subscription',
): SyncedCollection<WebhookSubscription, Id<'aws'>> {
  return createSyncedCollection<WebhookSubscription, Id<'aws'>>({
    id,
    api,
    entity: AI_ENTITIES.webhookSubscription,
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => WebhookSubscription.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
}

export function createWebhookCollection(
  api: ApiClient,
  id = 'ai-webhook',
): SyncedCollection<WebhookEndpoint, Id<'awh'>> {
  return createSyncedCollection<WebhookEndpoint, Id<'awh'>>({
    id,
    api,
    entity: AI_ENTITIES.webhookEndpoint,
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => WebhookEndpoint.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
}
