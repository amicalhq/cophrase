// SPDX-License-Identifier: AGPL-3.0-only

// The vendor adapter's embedding models, against a recording fetch (no network): OpenAI is asked
// for 768 dimensions, OpenAI-compatible servers get no dimensions option, Anthropic has none.
import { newId } from '@cophrase/ids';
import { embedMany } from 'ai';
import { describe, expect, it } from 'vitest';
import type { ResolvedProvider } from '../src/adapters.ts';
import { NoEmbeddingModelsError, vendorModelAdapter } from '../src/providers/vendors.ts';

function recordingFetch(dimensions: number) {
  const bodies: object[] = [];
  const urls: string[] = [];
  const fetch = ((url: string, init?: { body?: string }) => {
    urls.push(url);
    const body = JSON.parse(init?.body ?? '{}') as { input: string[] };
    bodies.push(body);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          object: 'list',
          data: body.input.map((_, index) => ({
            object: 'embedding',
            index,
            embedding: new Array(dimensions).fill(0.01),
          })),
          model: 'm',
          usage: { prompt_tokens: 7, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies, urls };
}

const provider = (
  providerType: ResolvedProvider['providerType'],
  fetch?: typeof globalThis.fetch,
): ResolvedProvider => ({
  id: newId('aip'),
  providerType,
  baseUrl: providerType === 'openai_compatible' ? 'http://localhost:11434/v1' : null,
  apiKey: providerType === 'openai_compatible' ? null : 'test-key-not-real',
  ...(fetch ? { fetch } : {}),
});

describe('vendor embedding models', () => {
  it('asks OpenAI for the requested dimensions', async () => {
    const recorded = recordingFetch(768);
    const model = vendorModelAdapter.embeddingModel!(
      provider('openai', recorded.fetch),
      'text-embedding-3-small',
      { dimensions: 768 },
    );
    const result = await embedMany({ model, values: ['a', 'b'], maxRetries: 0 });
    expect(result.embeddings[0]).toHaveLength(768);
    expect(recorded.bodies[0]).toMatchObject({
      model: 'text-embedding-3-small',
      input: ['a', 'b'],
      dimensions: 768,
    });
    expect(recorded.urls[0]).toMatch(/\/embeddings$/);
  });

  it('sends no dimensions option to OpenAI-compatible servers', async () => {
    const recorded = recordingFetch(768);
    const model = vendorModelAdapter.embeddingModel!(
      provider('openai_compatible', recorded.fetch),
      'nomic-embed-text',
      { dimensions: 768 },
    );
    await embedMany({ model, values: ['a'], maxRetries: 0 });
    expect(recorded.bodies[0]).toMatchObject({ model: 'nomic-embed-text', input: ['a'] });
    expect(recorded.bodies[0]).not.toHaveProperty('dimensions');
    expect(recorded.urls[0]).toBe('http://localhost:11434/v1/embeddings');
  });

  it('has no embedding models for Anthropic', () => {
    expect(() => vendorModelAdapter.embeddingModel!(provider('anthropic'), 'x')).toThrow(
      NoEmbeddingModelsError,
    );
  });
});
