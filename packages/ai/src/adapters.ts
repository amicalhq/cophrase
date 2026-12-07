// SPDX-License-Identifier: AGPL-3.0-only

// The seams between the AI runtime and model vendors. A `ModelAdapter` turns a provider row into AI
// SDK language models; a `ClassifyAdapter` answers one classify request (the yes/no question per
// active AI label). The default classify adapter wraps a structured-output call on the `classify`
// tier's model; a provider with a native classification endpoint implements it directly. Tests
// use `FakeAiProvider` (`@cophrase/ai/testing`), which implements both.
import type { ClassifyRequest, ModelTier, ProviderType } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { EmbeddingModel, LanguageModel } from 'ai';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** A provider row resolved for calls. The decrypted key lives only in memory, never in logs. */
export interface ResolvedProvider {
  id: Id<'aip'>;
  providerType: ProviderType;
  /** Null for the hosted default endpoint. */
  baseUrl: string | null;
  /** Null for keyless local servers. */
  apiKey: string | null;
  /**
   * The fetch the SDK must use. Outside the desktop app (`deployment: 'remote'`) it connects
   * only to the address the SSRF check resolved and allowed.
   */
  fetch?: typeof globalThis.fetch;
}

export interface EmbeddingModelOptions {
  /**
   * The vector size to ask for, for models that take a dimensions option (semantic search asks
   * for 768). A model that ignores it returns its native size; callers check the length.
   */
  dimensions?: number;
}

/** Builds AI SDK language (and embedding) models for a provider row. */
/** What a language model is for (adapters may tune the call by tier; most ignore it). */
export interface LanguageModelOptions {
  tier: ModelTier;
}

export interface ModelAdapter {
  languageModel(
    provider: ResolvedProvider,
    modelId: string,
    options?: LanguageModelOptions,
  ): LanguageModel;
  /**
   * An AI SDK embedding model for a provider row. Absent when the adapter has no embedding
   * models; an adapter may also throw for a provider type without them (Anthropic).
   */
  embeddingModel?(
    provider: ResolvedProvider,
    modelId: string,
    options?: EmbeddingModelOptions,
  ): EmbeddingModel;
}

export interface ClassifyCallOptions {
  signal?: AbortSignal;
}

export interface ClassifyResult {
  /**
   * The answers as returned. Each is checked with `ClassifyAnswer` on its own: a missing,
   * duplicated, unknown or out-of-range answer fails only its label, never reads as "no".
   */
  answers: readonly unknown[];
  usage: TokenUsage;
  /** The model that answered. */
  model: string;
  /** The vendor's request id, when it sends one. */
  requestId?: string;
}

export interface ClassifyAdapter {
  classify(request: ClassifyRequest, options: ClassifyCallOptions): Promise<ClassifyResult>;
}

/**
 * The native classify adapter for a provider and model, or null to use the structured-output
 * fallback on that model.
 */
export type ClassifyAdapterFactory = (
  provider: ResolvedProvider,
  modelId: string,
) => ClassifyAdapter | null;

export interface AiAdapters {
  model: ModelAdapter;
  classify?: ClassifyAdapterFactory;
}
