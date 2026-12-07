// SPDX-License-Identifier: AGPL-3.0-only

// The fake's embedding models: deterministic unit vectors per text, concepts that bring synonyms
// together, the 768-dimension default and fixed-size models, scripted errors and delays, and
// every call recorded with its usage.
import { EMBEDDING_DIMENSIONS } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { APICallError, embed, embedMany } from 'ai';
import { describe, expect, it } from 'vitest';
import type { ModelAdapter, ResolvedProvider } from '../src/index.ts';
import {
  FAKE_EMBEDDING_MODEL,
  FakeAiProvider,
  FakeAiProviderError,
  cosineSimilarity,
  fakeEmbedding,
} from '../src/testing/index.ts';

const provider: ResolvedProvider = {
  id: newId('aip'),
  providerType: 'openai_compatible',
  baseUrl: 'http://localhost:11434/v1',
  apiKey: null,
};

const norm = (vector: readonly number[]) => Math.hypot(...vector);

describe('FakeAiProvider embeddings', () => {
  it('returns the same unit vector for the same text, without a script', async () => {
    const fake = new FakeAiProvider();
    const model = fake.embeddingModel(provider, FAKE_EMBEDDING_MODEL);
    const a = await embed({ model, value: 'Quarterly report attached', maxRetries: 0 });
    const b = await embed({ model, value: 'Quarterly report attached', maxRetries: 0 });
    expect(a.embedding).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a.embedding).toEqual(b.embedding);
    expect(norm(a.embedding)).toBeCloseTo(1, 6);
    expect(a.embedding).toEqual(fake.embeddingOf('Quarterly report attached'));
    expect(a.embedding).toEqual(fakeEmbedding('quarterly REPORT, attached!'));
  });

  it('serves embedding models through the ModelAdapter seam', async () => {
    const fake = new FakeAiProvider();
    const adapter: ModelAdapter = fake.adapters().model;
    expect('embeddingModel' in adapter).toBe(true);
    const model = adapter.embeddingModel?.(provider, FAKE_EMBEDDING_MODEL, {
      dimensions: EMBEDDING_DIMENSIONS,
    });
    const { embedding } = await embed({ model: model!, value: 'Quarterly report', maxRetries: 0 });
    expect(embedding).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(embedding).toEqual(fake.embeddingOf('Quarterly report'));
  });

  it('puts texts with shared words or concepts close and unrelated texts apart', () => {
    const fake = new FakeAiProvider().embeddingConcepts({
      invoice: ['invoice', 'bill', 'receipt'],
    });
    const query = fake.embeddingOf('unpaid invoice');
    const synonym = fake.embeddingOf('your bill is unpaid');
    const unrelated = fake.embeddingOf('team offsite agenda');
    expect(cosineSimilarity(query, synonym)).toBeGreaterThan(0.6);
    expect(Math.abs(cosineSimilarity(query, unrelated))).toBeLessThan(0.2);
    // Without the concept, "bill" and "invoice" are different words.
    const plain = new FakeAiProvider();
    expect(cosineSimilarity(plain.embeddingOf('invoice'), plain.embeddingOf('bill'))).toBeLessThan(
      0.2,
    );
    fake.reset();
    expect(fake.embeddingOf('bill')).toEqual(plain.embeddingOf('bill'));
  });

  it('honours the dimensions option on fake-embed and ignores it on fixed-size models', async () => {
    const fake = new FakeAiProvider();
    const flexible = fake.embeddingModel(provider, FAKE_EMBEDDING_MODEL, { dimensions: 256 });
    expect((await embed({ model: flexible, value: 'x', maxRetries: 0 })).embedding).toHaveLength(
      256,
    );
    const byCall = await embed({
      model: fake.embeddingModel(provider, FAKE_EMBEDDING_MODEL),
      value: 'x',
      dimensions: 512,
      maxRetries: 0,
    });
    expect(byCall.embedding).toHaveLength(512);
    const fixed = fake.embeddingModel(provider, 'fake-embed-1024', { dimensions: 768 });
    expect((await embed({ model: fixed, value: 'x', maxRetries: 0 })).embedding).toHaveLength(1024);
    expect(fake.callsOf('embed').map((c) => c.dimensions)).toEqual([256, 512, 1024]);
  });

  it('embeds many values in one call and records it with token usage', async () => {
    const fake = new FakeAiProvider();
    const values = ['first chunk of text', 'second chunk', 'third'];
    const result = await embedMany({
      model: fake.embeddingModel(provider, FAKE_EMBEDDING_MODEL),
      values,
      maxRetries: 0,
    });
    expect(result.embeddings).toHaveLength(3);
    const [call] = fake.callsOf('embed');
    expect(call).toMatchObject({
      kind: 'embed',
      providerId: provider.id,
      model: FAKE_EMBEDDING_MODEL,
      tier: null,
      values,
      outcome: 'embeddings',
    });
    expect(call!.usage.inputTokens).toBe(values.reduce((n, v) => n + Math.ceil(v.length / 4), 0));
    expect(result.usage.tokens).toBe(call!.usage.inputTokens);
    expect(fake.callsOf('text')).toEqual([]);
  });

  it('scripts errors, sizes and vectors with embed rules only', async () => {
    const fake = new FakeAiProvider();
    // A catch-all text rule never answers embedding calls.
    fake.on().always({ text: 'not for embeddings' });
    fake
      .on({ kind: 'embed', prompt: 'limited' })
      .replies({ error: 'rate_limited' }, { embed: { dimensions: 384 } });
    fake.on({ kind: 'embed', prompt: 'given' }).reply({ embed: { vectors: [[1, 0, 0]] } });
    const model = fake.embeddingModel(provider, FAKE_EMBEDDING_MODEL);

    const failed = await embed({ model, value: 'limited', maxRetries: 0 }).catch((e: unknown) => e);
    expect(APICallError.isInstance(failed) && failed.statusCode).toBe(429);
    expect((await embed({ model, value: 'limited', maxRetries: 0 })).embedding).toHaveLength(384);
    expect((await embed({ model, value: 'given', maxRetries: 0 })).embedding).toEqual([1, 0, 0]);
    expect((await embed({ model, value: 'other', maxRetries: 0 })).embedding).toHaveLength(768);
    expect(fake.callsOf('embed').map((c) => c.outcome)).toEqual([
      'rate_limited',
      'embeddings',
      'embeddings',
      'embeddings',
    ]);

    fake.on({ kind: 'embed', prompt: 'wrong' }).reply({ text: 'a text reply' });
    await expect(embed({ model, value: 'wrong', maxRetries: 0 })).rejects.toBeInstanceOf(
      FakeAiProviderError,
    );
  });

  it('delays a reply and honours the abort signal', async () => {
    const fake = new FakeAiProvider();
    let started = false;
    fake.on({ kind: 'embed' }).reply({
      embed: {},
      delayMs: 5_000,
      onStart: () => {
        started = true;
      },
    });
    const controller = new AbortController();
    const pending = embed({
      model: fake.embeddingModel(provider, FAKE_EMBEDDING_MODEL),
      value: 'slow',
      abortSignal: controller.signal,
      maxRetries: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(true);
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(fake.callsOf('embed')).toEqual([]);
  });
});
