// SPDX-License-Identifier: AGPL-3.0-only

import type { ApiClient } from '@cophrase/client';
// Synced collections for the memory, semantic search and webhook settings screens: memories and
// the writing style, the semantic search model, webhook endpoints and their event subscriptions
// (entities in the `user` scope). Embeddings and webhook deliveries are not synced; the endpoint never carries a secret.
import {
  createAiMemoryCollection,
  createEmbeddingModelCollection,
  createWebhookCollection,
  createWebhookSubscriptionCollection,
} from '@cophrase/client';
import type {
  AiMemory,
  EmbeddingModel,
  WebhookEndpoint,
  WebhookSubscription,
} from '@cophrase/contracts';
import { useLiveQuery } from '@tanstack/react-db';
import { useMemo } from 'react';
import {
  rootSettingsScope,
  scopedStore,
  useSettingsScope,
  type SettingsScope,
} from '../../workspace/scope.tsx';

function createCollections(api: ApiClient) {
  const memories = createAiMemoryCollection(api);
  const embeddingModels = createEmbeddingModelCollection(api);
  const webhooks = createWebhookCollection(api);
  const webhookSubscriptions = createWebhookSubscriptionCollection(api);
  void memories.preload();
  void embeddingModels.preload();
  void webhooks.preload();
  void webhookSubscriptions.preload();
  return { memories, embeddingModels, webhooks, webhookSubscriptions };
}

/** One set per settings scope (a workspace's settings pages read their own). */
const collectionsIn = scopedStore(createCollections);

function ai5bCollections(scope: SettingsScope = rootSettingsScope()) {
  return collectionsIn(scope);
}

/** Memories and writing styles, accepted and proposed, newest first. */
export function useMemories(): { memories: AiMemory[]; ready: boolean } {
  const { memories } = ai5bCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ memory: memories }) });
  const sorted = useMemo(
    () =>
      [...data].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : -1)),
    [data],
  );
  return { memories: sorted, ready: isReady };
}

/** The user's semantic search model, if one was ever configured. */
export function useEmbeddingModel(): { model: EmbeddingModel | undefined; ready: boolean } {
  const { embeddingModels } = ai5bCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ model: embeddingModels }) });
  return { model: data[0], ready: isReady };
}

/** Webhook endpoints by name. */
export function useWebhooks(): { webhooks: WebhookEndpoint[]; ready: boolean } {
  const { webhooks } = ai5bCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ webhook: webhooks }) });
  const sorted = useMemo(
    () => [...data].sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)),
    [data],
  );
  return { webhooks: sorted, ready: isReady };
}

/** Webhook subscriptions to pipeline events, by endpoint id (one per endpoint). */
export function useWebhookSubscriptions(): {
  byEndpoint: ReadonlyMap<string, WebhookSubscription>;
  ready: boolean;
} {
  const { webhookSubscriptions } = ai5bCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({
    query: (q) => q.from({ subscription: webhookSubscriptions }),
  });
  const byEndpoint = useMemo(
    () => new Map(data.map((subscription) => [subscription.endpointId, subscription])),
    [data],
  );
  return { byEndpoint, ready: isReady };
}
