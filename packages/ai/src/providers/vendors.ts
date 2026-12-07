// SPDX-License-Identifier: AGPL-3.0-only

// The production `ModelAdapter`: AI SDK providers for OpenAI, Anthropic and OpenAI-compatible
// endpoints (OpenRouter, Ollama and others). Each call builds a provider from the resolved row:
// the key comes from `secrets` (never from the environment), the base URL from the row, and outside
// the desktop app `fetch` is pinned to the address the base URL check allowed. There is no
// native classify adapter: classify runs as a structured call on the `classify` tier's model.
//
// Embedding models (semantic search): OpenAI's are asked for the requested dimensions (768 for
// `text-embedding-3-*`); OpenAI-compatible servers (Ollama) get no dimensions option, so their
// model must emit 768 natively (`nomic-embed-text`). Anthropic has no embedding models.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { EmbeddingModel, LanguageModel } from 'ai';
import type {
  AiAdapters,
  EmbeddingModelOptions,
  ModelAdapter,
  ResolvedProvider,
} from '../adapters.ts';

/** A hosted provider without a stored key; reported like an auth failure, never sent. */
export class MissingKeyError extends Error {
  constructor() {
    super('The provider has no API key');
    this.name = 'MissingKeyError';
  }
}

/** A provider type without embedding models (Anthropic). */
export class NoEmbeddingModelsError extends Error {
  constructor() {
    super('This provider has no embedding models');
    this.name = 'NoEmbeddingModelsError';
  }
}

/** The call options every embedding model version shares (plus V4's `dimensions`). */
interface EmbedCall {
  values: unknown[];
  dimensions?: number;
}

/** The model with `dimensions` as the default of every call's own dimensions option. */
function withDimensions(model: EmbeddingModel, dimensions: number | undefined): EmbeddingModel {
  if (dimensions === undefined || typeof model === 'string') return model;
  return new Proxy(model, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (property === 'doEmbed' && typeof value === 'function') {
        return (options: EmbedCall) =>
          (value as (o: EmbedCall) => unknown).call(object, {
            ...options,
            dimensions: options.dimensions ?? dimensions,
          });
      }
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(object)
        : value;
    },
  });
}

function settings(provider: ResolvedProvider) {
  return {
    ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
    ...(provider.fetch ? { fetch: provider.fetch } : {}),
  };
}

export const vendorModelAdapter: ModelAdapter = {
  languageModel(provider: ResolvedProvider, modelId: string): LanguageModel {
    switch (provider.providerType) {
      case 'openai':
        // An explicit key always: without one the SDK would read OPENAI_API_KEY.
        if (!provider.apiKey) throw new MissingKeyError();
        return createOpenAI({ apiKey: provider.apiKey, ...settings(provider) })(modelId);
      case 'anthropic':
        if (!provider.apiKey) throw new MissingKeyError();
        return createAnthropic({ apiKey: provider.apiKey, ...settings(provider) })(modelId);
      case 'openai_compatible':
        if (!provider.baseUrl) throw new Error('An OpenAI-compatible provider needs a base URL');
        return createOpenAICompatible({
          name: 'openai_compatible',
          baseURL: provider.baseUrl,
          // Keyless local servers (Ollama) take no key.
          ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
          ...(provider.fetch ? { fetch: provider.fetch } : {}),
          supportsStructuredOutputs: true,
        }).chatModel(modelId);
    }
  },

  embeddingModel(
    provider: ResolvedProvider,
    modelId: string,
    options: EmbeddingModelOptions = {},
  ): EmbeddingModel {
    switch (provider.providerType) {
      case 'openai':
        if (!provider.apiKey) throw new MissingKeyError();
        return withDimensions(
          createOpenAI({ apiKey: provider.apiKey, ...settings(provider) }).embedding(modelId),
          options.dimensions,
        );
      case 'openai_compatible':
        if (!provider.baseUrl) throw new Error('An OpenAI-compatible provider needs a base URL');
        // No dimensions option: local servers reject or ignore it; the size is checked instead.
        return createOpenAICompatible({
          name: 'openai_compatible',
          baseURL: provider.baseUrl,
          ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
          ...(provider.fetch ? { fetch: provider.fetch } : {}),
        }).embeddingModel(modelId);
      case 'anthropic':
        throw new NoEmbeddingModelsError();
    }
  },
};

/** The adapters a production server composes the `ai` module with. */
export function vendorAdapters(): AiAdapters {
  return { model: vendorModelAdapter };
}
