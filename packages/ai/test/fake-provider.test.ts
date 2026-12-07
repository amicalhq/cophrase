// SPDX-License-Identifier: AGPL-3.0-only

// The scripted fake behind every AI test: replies by tier, model, prompt and classify ids; text,
// tool calls, classify answers, malformed output, delays and vendor errors; every call recorded.
import { ClassifyAnswer, type ClassifyRequest } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { APICallError, generateText, Output, streamText, tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ResolvedProvider } from '../src/index.ts';
import {
  FakeAiProvider,
  FakeAiProviderError,
  answerAll,
  fakeTierSettings,
} from '../src/testing/index.ts';

const provider: ResolvedProvider = {
  id: newId('aip'),
  providerType: 'openai_compatible',
  baseUrl: 'http://localhost:11434/v1',
  apiKey: null,
};

function classifyRequest(ids: string[]): ClassifyRequest {
  return {
    email: {
      from: 'shop@example.com',
      to: ['me@example.com'],
      cc: [],
      subject: 'Your receipt',
      date: '2026-11-05T10:00:00Z',
      text: 'Thanks for your order.',
      headers: { listId: null, authenticated: true, hasAttachment: false, hasInvite: false },
      providerLabels: [],
    },
    questions: ids.map((id) => ({ id, name: id, instruction: `Is it ${id}?`, examples: [] })),
  };
}

const model = (fake: FakeAiProvider, tier: 'classify' | 'fast' | 'standard' | 'strong' = 'fast') =>
  fake.languageModel(provider, FakeAiProvider.modelFor(tier));

describe('FakeAiProvider', () => {
  it('answers text by tier and prompt, and records each call', async () => {
    const fake = new FakeAiProvider();
    fake.on({ tier: 'standard', prompt: 'Summarize' }).reply({ text: 'A short summary.' });
    fake.on({ tier: 'fast' }).reply({ text: 'Fast answer.' });

    const summary = await generateText({
      model: model(fake, 'standard'),
      prompt: 'Summarize this',
    });
    expect(summary.text).toBe('A short summary.');
    const fast = await generateText({ model: model(fake), prompt: 'Anything' });
    expect(fast.text).toBe('Fast answer.');

    expect(fake.calls.map((c) => [c.kind, c.tier, c.outcome])).toEqual([
      ['generate', 'standard', 'text'],
      ['generate', 'fast', 'text'],
    ]);
    expect(fake.calls[0]!.prompt).toContain('Summarize this');
    expect(fake.calls[0]!.providerId).toBe(provider.id);
    expect(summary.usage.inputTokens).toBe(fake.calls[0]!.usage.inputTokens);
    expect(fake.pendingReplies()).toBe(0);
  });

  it('fails a call nothing scripted, and consumes replies in order', async () => {
    const fake = new FakeAiProvider();
    await expect(generateText({ model: model(fake), prompt: 'Hi', maxRetries: 0 })).rejects.toThrow(
      FakeAiProviderError,
    );
    fake.on().replies({ text: 'one' }, { text: 'two' });
    fake.on().always({ text: 'again' });
    const texts = [];
    for (let i = 0; i < 4; i++) {
      texts.push((await generateText({ model: model(fake), prompt: 'Hi' })).text);
    }
    expect(texts).toEqual(['one', 'two', 'again', 'again']);
  });

  it('returns tool calls and lists the tools offered', async () => {
    const fake = new FakeAiProvider();
    fake.on().reply({
      toolCalls: [{ toolName: 'archive_thread', input: { threadId: 'thr_1' } }],
    });
    const result = await generateText({
      model: model(fake, 'strong'),
      prompt: 'Clean up',
      tools: {
        archive_thread: tool({
          description: 'Archive a thread',
          inputSchema: z.object({ threadId: z.string() }),
        }),
      },
    });
    expect(result.toolCalls.map((c) => [c.toolName, c.input])).toEqual([
      ['archive_thread', { threadId: 'thr_1' }],
    ]);
    expect(fake.calls[0]).toMatchObject({ tools: ['archive_thread'], outcome: 'tool_calls' });
  });

  it('streams text in more than one delta', async () => {
    const fake = new FakeAiProvider();
    fake.on().reply({ text: 'Here is your brief for today.' });
    const result = streamText({ model: model(fake, 'standard'), prompt: 'Brief' });
    const deltas: string[] = [];
    for await (const delta of result.textStream) deltas.push(delta);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join('')).toBe('Here is your brief for today.');
    expect(fake.calls[0]!.kind).toBe('stream');
  });

  it('refuses a structured call whose schema a strict provider would refuse', async () => {
    const fake = new FakeAiProvider();
    fake.on().always({ text: '{"ok":true}' });
    await expect(
      generateText({
        model: model(fake, 'fast'),
        prompt: 'x',
        output: Output.object({ schema: z.object({ ok: z.boolean().optional() }) }),
      }),
    ).rejects.toThrow();
    expect(fake.calls[0]).toMatchObject({ outcome: 'bad_request' });
    expect(fake.calls[0]!.schemaProblems).toEqual(['$.ok: not required']);
    expect(fake.pendingReplies()).toBe(0);
    fake.strictSchemas = false;
    const result = await generateText({
      model: model(fake, 'fast'),
      prompt: 'x',
      output: Output.object({ schema: z.object({ ok: z.boolean().optional() }) }),
    });
    expect(result.output).toEqual({ ok: true });
    expect(fake.calls[1]!.schema).toMatchObject({ type: 'object' });
  });

  it('answers the structured classify fallback as JSON, malformed answers included', async () => {
    const fake = new FakeAiProvider();
    // A loose schema on purpose (the runtime's classify schema is strict).
    fake.strictSchemas = false;
    fake.on({ tier: 'classify' }).reply({
      classify: [{ id: 'q0', p: 0.92 }, { id: 'q1', p: 1.4 }, { id: 'zz' }],
    });
    const result = await generateText({
      model: model(fake, 'classify'),
      prompt: 'Classify',
      output: Output.object({ schema: z.object({ answers: z.array(z.unknown()) }) }),
    });
    const checked = result.output.answers.map((a) => ClassifyAnswer.safeParse(a).success);
    expect(checked).toEqual([true, false, false]);

    fake.on({ tier: 'classify' }).reply({ raw: 'not json' });
    await expect(
      generateText({
        model: model(fake, 'classify'),
        prompt: 'Classify',
        output: Output.object({ schema: z.object({ answers: z.array(z.unknown()) }) }),
      }),
    ).rejects.toThrow();
  });

  it('answers native classify calls by question ids', async () => {
    const fake = new FakeAiProvider();
    fake.on({ kind: 'classify', classifyIds: ['b', 'a'] }).reply({ classify: answerAll(0.8) });
    fake.on({ kind: 'classify' }).reply({
      classify: [
        { id: 'c', p: 0.1 },
        { id: 'c', p: 0.2 },
      ],
    });
    const classify = fake.adapters({ nativeClassify: true }).classify!(provider, 'fake-classify')!;

    const first = await classify.classify(classifyRequest(['a', 'b']), {});
    expect(first.answers).toEqual([
      { id: 'a', p: 0.8 },
      { id: 'b', p: 0.8 },
    ]);
    expect(first.model).toBe('fake-classify');
    expect(first.usage.inputTokens).toBeGreaterThan(0);
    const second = await classify.classify(classifyRequest(['c']), {});
    expect(second.answers).toHaveLength(2);
    expect(fake.callsOf('classify').map((c) => c.request?.questions.length)).toEqual([2, 1]);
    expect(fake.adapters().classify).toBeUndefined();
  });

  it('throws vendor errors the runtime can classify', async () => {
    const fake = new FakeAiProvider();
    const statuses: Array<number | undefined> = [];
    for (const error of ['rate_limited', 'server_error', 'auth', 'bad_request'] as const) {
      fake.on().reply({ error });
      const thrown = await generateText({ model: model(fake), prompt: 'x', maxRetries: 0 }).catch(
        (e: unknown) => e,
      );
      expect(APICallError.isInstance(thrown)).toBe(true);
      statuses.push((thrown as APICallError).statusCode);
    }
    expect(statuses).toEqual([429, 503, 401, 400]);

    fake.on({ kind: 'classify' }).reply({ error: 'unreachable' });
    const classify = fake.classifier(provider, 'fake-classify');
    const unreachable = await classify
      .classify(classifyRequest(['a']), {})
      .catch((e: unknown) => e);
    expect(APICallError.isInstance(unreachable)).toBe(true);
    expect((unreachable as APICallError).statusCode).toBeUndefined();
    expect((unreachable as APICallError).isRetryable).toBe(true);
    expect(fake.calls.map((c) => c.outcome)).toEqual([
      'rate_limited',
      'server_error',
      'auth',
      'bad_request',
      'unreachable',
    ]);
  });

  it('delays a reply and honours the abort signal', async () => {
    const fake = new FakeAiProvider();
    fake.on().reply({ text: 'late', delayMs: 5_000 });
    const controller = new AbortController();
    const call = generateText({
      model: model(fake),
      prompt: 'x',
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    await expect(call).rejects.toThrow();

    fake.on().reply({ text: 'soon', delayMs: 5 });
    expect((await generateText({ model: model(fake), prompt: 'x' })).text).toBe('soon');
  });

  it('maps every tier to its fake model for settings', () => {
    const id = newId('aip');
    expect(fakeTierSettings(id)).toEqual({
      classify: { providerId: id, model: 'fake-classify' },
      fast: { providerId: id, model: 'fake-fast' },
      standard: { providerId: id, model: 'fake-standard' },
      strong: { providerId: id, model: 'fake-strong' },
    });
    expect(fakeTierSettings(id, ['fast']).classify).toBeNull();
  });
});
