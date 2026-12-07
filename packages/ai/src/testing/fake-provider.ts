// SPDX-License-Identifier: AGPL-3.0-only

// A deterministic, scripted stand-in for every model vendor. Tests script replies per call (by
// tier, model, a matcher on the prompt or the classify question ids): text, tool calls, a classify
// answer, a malformed answer or raw text, a delay, or an error (429, 5xx, auth, 400, unreachable).
// Every call is recorded with its prompt and payload. No network, no keys.
//
// Embedding models (`embeddingModel`) answer without a script: a deterministic unit vector per
// text, built from its words, so texts sharing words are close; `embeddingConcepts` maps words to
// a shared concept, so "invoice" and "bill" land together while keyword search tells them apart.
// `fake-embed` has 768 native dimensions and honours the dimensions option; `fake-embed-<n>` has
// n and ignores it (a fixed-size model). Rules with `kind: 'embed'` script errors, delays or
// other dimensions.
//
// Streaming calls deliver text in word-sized deltas by default; `stream` sets the delta size, a
// pause between deltas, and an error part after some deltas (a failure mid-stream).
//
// Structured calls: the JSON schema asked for is recorded (`FakeCall.schema`) and, like a
// provider with strict structured outputs, a schema that is not strict-compatible
// (`strictSchemaProblems`) is refused with a 400 before any reply is used. Set `strictSchemas`
// to false to accept any schema.
//
// Tiers: map each tier to `FakeAiProvider.modelFor(tier)` (`fake-<tier>`) in the user's AI
// settings (`fakeTierSettings`), and a call's tier is read back from its model id.
import { MODEL_TIERS, type ClassifyRequest, type ModelTier } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { APICallError, type EmbeddingModel, type LanguageModel } from 'ai';
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test';
import type {
  AiAdapters,
  ClassifyAdapter,
  ClassifyCallOptions,
  ClassifyResult,
  EmbeddingModelOptions,
  ModelAdapter,
  ResolvedProvider,
  TokenUsage,
} from '../adapters.ts';
import { strictSchemaProblems } from '../runtime/strict-schema.ts';

type DoGenerate = MockLanguageModelV4['doGenerate'];
type DoStream = MockLanguageModelV4['doStream'];
type CallOptions = Parameters<DoGenerate>[0];
type GenerateResult = Awaited<ReturnType<DoGenerate>>;
type StreamResult = Awaited<ReturnType<DoStream>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;
type Content = GenerateResult['content'][number];
type DoEmbed = MockEmbeddingModelV4['doEmbed'];
type EmbedOptions = Parameters<DoEmbed>[0];
type EmbedResult = Awaited<ReturnType<DoEmbed>>;

export type FakeErrorKind =
  | 'rate_limited'
  | 'server_error'
  | 'auth'
  | 'bad_request'
  | 'unreachable'
  /** A 403 refusing the model, as OpenAI answers an embedding request for a chat model. */
  | 'model_forbidden';

export interface FakeToolCall {
  toolName: string;
  input: unknown;
  /** Defaults to `call-<n>`. */
  id?: string;
}

export interface FakeStreamOptions {
  /** Characters per text delta. Default: word-sized deltas. */
  chunkChars?: number;
  /** Wait this long before each text delta (honours the call's abort signal). */
  chunkDelayMs?: number;
  /**
   * After this many text deltas, the stream sends an `error` part with `error` and ends (no
   * finish). A non-streaming call fails with the error instead.
   */
  failAfter?: { chunks: number; error: FakeErrorKind };
}

interface ReplyOptions {
  /** Wait this long first (honours the call's abort signal). */
  delayMs?: number;
  /** Called as the call starts, before any wait: lets a test act while the call is in flight. */
  onStart?: () => void;
  /** Answer only once this settles, after `delayMs` (honours the call's abort signal). */
  until?: Promise<unknown>;
  /** How a streaming call delivers this reply. */
  stream?: FakeStreamOptions;
  /** Token counts to report; defaults to ≈ 4 characters per token of prompt and output. */
  usage?: Partial<TokenUsage>;
}

/** What one scripted call returns. */
export type FakeReply = ReplyOptions &
  (
    | { text: string }
    | { toolCalls: readonly FakeToolCall[]; text?: string }
    /**
     * Classify answers. On the native classify path they are returned as is; through a language
     * model they are the JSON text `{"answers":[...]}`. A function answers from the request (native
     * path only).
     */
    | { classify: readonly unknown[] | ((request: ClassifyRequest) => readonly unknown[]) }
    /** Language model text exactly as given (for example invalid JSON). */
    | { raw: string }
    /**
     * An embedding call (`kind: 'embed'` rules only): the default vectors, with `dimensions`
     * overriding their size, or `vectors` as given (one per value).
     */
    | { embed: { dimensions?: number; vectors?: readonly (readonly number[])[] } }
    | { error: FakeErrorKind }
  );

export interface FakeMatcher {
  /**
   * `text` matches language model calls, `classify` native classify calls, `embed` embedding
   * calls. Embedding calls match only rules that say `embed` (unscripted ones get the default
   * vectors).
   */
  kind?: 'text' | 'classify' | 'embed';
  tier?: ModelTier;
  model?: string;
  providerId?: Id<'aip'>;
  /** A substring of, or a pattern on, the flattened prompt text (embedding values, one per line). */
  prompt?: string | RegExp;
  /** Native classify calls asking exactly these question ids (in any order). */
  classifyIds?: readonly string[];
}

export interface FakeCall {
  kind: 'generate' | 'stream' | 'classify' | 'embed';
  providerId: Id<'aip'>;
  model: string;
  /** From a `fake-<tier>` model id; null for other model ids. */
  tier: ModelTier | null;
  /** System, user, assistant and tool text of the prompt, one message per line. */
  prompt: string;
  /** Names of the tools offered to the model. */
  tools: string[];
  /** The native classify request. */
  request?: ClassifyRequest;
  /** Embedding calls: the texts, and the size of the vectors returned. */
  values?: string[];
  dimensions?: number;
  /** What the call returned or threw. */
  outcome: 'text' | 'tool_calls' | 'classify' | 'raw' | 'embeddings' | FakeErrorKind;
  usage: TokenUsage;
  /** The output-token cap the call asked for (language model calls). */
  maxOutputTokens?: number;
  /** Structured calls: the JSON schema the answer was asked in. */
  schema?: Record<string, unknown>;
  /** Why the schema was refused as not strict-compatible (with outcome `bad_request`). */
  schemaProblems?: string[];
}

interface Rule {
  matcher: FakeMatcher;
  replies: FakeReply[];
  /** The last reply repeats forever. */
  sticky: boolean;
}

export interface FakeScript {
  /** Answer the next matching call once. */
  reply(reply: FakeReply): FakeAiProvider;
  /** Answer the next matching calls in order, one each. */
  replies(...replies: FakeReply[]): FakeAiProvider;
  /** Answer every matching call. */
  always(reply: FakeReply): FakeAiProvider;
}

export class FakeAiProviderError extends Error {}

const FAKE_URL = 'https://fake.invalid/v1';

export function modelForTier(tier: ModelTier): string {
  return `fake-${tier}`;
}

/** The fake's embedding model with 768 native dimensions (honours the dimensions option). */
export const FAKE_EMBEDDING_MODEL = 'fake-embed';
const DEFAULT_EMBEDDING_DIMENSIONS = 768;

/** Native size of a fake embedding model and whether it honours the dimensions option. */
function embeddingShape(model: string): { native: number; flexible: boolean } {
  const fixed = /^fake-embed-(\d{1,5})$/.exec(model);
  return fixed
    ? { native: Number(fixed[1]), flexible: false }
    : { native: DEFAULT_EMBEDDING_DIMENSIONS, flexible: true };
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** mulberry32: a small deterministic generator. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The fake's vector for `text`: the normalized sum of one pseudo-random direction per word
 * (lowercased, mapped through `concepts`). Equal texts give equal vectors; shared words or
 * concepts give a high cosine similarity, unrelated texts one near 0.
 */
export function fakeEmbedding(
  text: string,
  options: { dimensions?: number; concepts?: ReadonlyMap<string, string> } = {},
): number[] {
  const dimensions = options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const vector = new Array<number>(dimensions).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [''];
  for (const word of words) {
    const next = generator(fnv1a(options.concepts?.get(word) ?? word));
    for (let i = 0; i < dimensions; i += 1) vector[i]! += next() * 2 - 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((value) => value / norm);
}

/** Cosine similarity of two vectors of the same size. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function tierOf(model: string): ModelTier | null {
  const tier = model.startsWith('fake-') ? model.slice(5) : '';
  return (MODEL_TIERS as readonly string[]).includes(tier) ? (tier as ModelTier) : null;
}

const tokens = (text: string) => Math.ceil(text.length / 4);

function promptText(options: CallOptions): string {
  const lines: string[] = [];
  for (const message of options.prompt) {
    if (typeof message.content === 'string') {
      lines.push(message.content);
      continue;
    }
    for (const part of message.content as readonly { type: string }[]) {
      if (part.type === 'text' || part.type === 'reasoning') {
        lines.push((part as unknown as { text: string }).text);
      } else if (part.type === 'tool-call') {
        const call = part as unknown as { toolName: string; input: unknown };
        lines.push(`${call.toolName}(${JSON.stringify(call.input)})`);
      } else if (part.type === 'tool-result') {
        lines.push(JSON.stringify((part as unknown as { output: unknown }).output));
      }
    }
  }
  return lines.join('\n');
}

function toolNames(options: CallOptions): string[] {
  return (options.tools ?? []).map((tool) => (tool as { name: string }).name);
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

function vendorError(kind: FakeErrorKind): Error {
  switch (kind) {
    case 'rate_limited':
      return new APICallError({
        message: 'Rate limit exceeded',
        url: FAKE_URL,
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: { 'retry-after': '1' },
        isRetryable: true,
      });
    case 'server_error':
      return new APICallError({
        message: 'Service unavailable',
        url: FAKE_URL,
        requestBodyValues: {},
        statusCode: 503,
        isRetryable: true,
      });
    case 'auth':
      return new APICallError({
        message: 'Invalid API key',
        url: FAKE_URL,
        requestBodyValues: {},
        statusCode: 401,
        isRetryable: false,
      });
    case 'bad_request':
      return new APICallError({
        message: 'Invalid request',
        url: FAKE_URL,
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    case 'model_forbidden':
      return new APICallError({
        message: 'You are not allowed to generate embeddings from this model',
        url: FAKE_URL,
        requestBodyValues: {},
        statusCode: 403,
        responseBody: JSON.stringify({
          error: {
            message: 'You are not allowed to generate embeddings from this model',
            type: 'invalid_request_error',
            param: null,
            code: null,
          },
        }),
        isRetryable: false,
      });
    case 'unreachable':
      return new APICallError({
        message: 'Cannot connect to API: connect ECONNREFUSED',
        url: FAKE_URL,
        requestBodyValues: {},
        isRetryable: true,
        cause: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
      });
  }
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException('The call was aborted', 'AbortError');
}

async function wait(ms: number | undefined, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw abortError(signal);
  if (!ms) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A reply's `onStart`, `delayMs` and `until`, in that order. */
async function hold(reply: ReplyOptions, signal: AbortSignal | undefined): Promise<void> {
  reply.onStart?.();
  await wait(reply.delayMs, signal);
  const until = reply.until;
  if (!until) return;
  if (signal?.aborted) throw abortError(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal!));
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    void until.then(done, done);
  });
}

/**
 * The scripted provider. Implements `ModelAdapter` (AI SDK language models per provider row and
 * model) and a native `ClassifyAdapter` factory; `adapters()` hands both to `createAiModule`.
 * A call nothing matches throws `FakeAiProviderError`, so an unscripted model call fails the test.
 */
export class FakeAiProvider implements ModelAdapter {
  readonly calls: FakeCall[] = [];
  private readonly rules: Rule[] = [];
  private readonly concepts = new Map<string, string>();
  private toolCallCount = 0;
  private responseCount = 0;
  /** Refuse structured calls whose schema a strict provider would refuse (default on). */
  strictSchemas = true;

  /** `fake-<tier>`: the model id to map a tier to. */
  static modelFor = modelForTier;

  /** Script replies for calls matching `matcher` (all calls when omitted). Rules match in order. */
  on(matcher: FakeMatcher = {}): FakeScript {
    const add = (replies: FakeReply[], sticky: boolean) => {
      if (replies.length === 0) throw new FakeAiProviderError('Script at least one reply');
      this.rules.push({ matcher, replies: [...replies], sticky });
      return this;
    };
    return {
      reply: (reply) => add([reply], false),
      replies: (...replies) => add(replies, false),
      always: (reply) => add([reply], true),
    };
  }

  /** Calls of one kind (or all), in order. */
  callsOf(kind?: FakeCall['kind'] | 'text'): FakeCall[] {
    if (!kind) return [...this.calls];
    if (kind === 'text')
      return this.calls.filter((c) => c.kind === 'generate' || c.kind === 'stream');
    return this.calls.filter((c) => c.kind === kind);
  }

  /** Scripted replies not used yet (sticky rules excluded). */
  pendingReplies(): number {
    return this.rules.filter((r) => !r.sticky).reduce((n, r) => n + r.replies.length, 0);
  }

  /**
   * Maps words to a concept for embeddings: `{ concept: [words] }`. Words of one concept embed
   * as the same word (lowercase).
   */
  embeddingConcepts(concepts: Record<string, readonly string[]>): FakeAiProvider {
    for (const [concept, words] of Object.entries(concepts)) {
      for (const word of words) this.concepts.set(word.toLowerCase(), `concept:${concept}`);
    }
    return this;
  }

  /** The vector the fake returns for `text` (default size 768). */
  embeddingOf(text: string, dimensions = DEFAULT_EMBEDDING_DIMENSIONS): number[] {
    return fakeEmbedding(text, { dimensions, concepts: this.concepts });
  }

  /** Forgets calls, scripts and concepts. */
  reset(): void {
    this.calls.length = 0;
    this.rules.length = 0;
    this.concepts.clear();
    this.toolCallCount = 0;
    this.responseCount = 0;
  }

  /**
   * The adapters for `createAiModule`. With `nativeClassify` the fake also answers classify
   * requests directly (a provider with a native classification endpoint); without it the runtime
   * uses its structured-output fallback through `languageModel`.
   */
  adapters(options: { nativeClassify?: boolean } = {}): AiAdapters {
    return {
      model: this,
      ...(options.nativeClassify
        ? { classify: (provider, model) => this.classifier(provider, model) }
        : {}),
    };
  }

  languageModel(provider: ResolvedProvider, modelId: string): LanguageModel {
    return new MockLanguageModelV4({
      provider: `fake.${provider.providerType}`,
      modelId,
      doGenerate: (options) => this.generate(provider, modelId, options),
      doStream: (options) => this.stream(provider, modelId, options),
    });
  }

  /**
   * An AI SDK embedding model for a provider row. `dimensions` (or the call's own) sets the vector
   * size of models that honour it (`fake-embed`); `fake-embed-<n>` always returns n.
   */
  embeddingModel(
    provider: ResolvedProvider,
    modelId: string,
    options: EmbeddingModelOptions = {},
  ): EmbeddingModel {
    return new MockEmbeddingModelV4({
      provider: `fake.${provider.providerType}`,
      modelId,
      maxEmbeddingsPerCall: 100,
      supportsParallelCalls: false,
      doEmbed: (call) => this.embed(provider, modelId, options.dimensions, call),
    });
  }

  /** A native classify adapter for one provider and model. */
  classifier(provider: ResolvedProvider, modelId: string): ClassifyAdapter {
    return {
      classify: (request, options) => this.classify(provider, modelId, request, options),
    };
  }

  private take(match: (matcher: FakeMatcher) => boolean, describe: string): FakeReply {
    for (const rule of this.rules) {
      if (rule.replies.length === 0 || !match(rule.matcher)) continue;
      if (rule.sticky && rule.replies.length === 1) return rule.replies[0]!;
      return rule.replies.shift()!;
    }
    throw new FakeAiProviderError(`FakeAiProvider: no scripted reply for ${describe}`);
  }

  private matches(
    matcher: FakeMatcher,
    call: {
      kind: 'text' | 'classify' | 'embed';
      providerId: Id<'aip'>;
      model: string;
      prompt: string;
      ids?: string[];
    },
  ): boolean {
    if (matcher.kind ? matcher.kind !== call.kind : call.kind === 'embed') return false;
    if (matcher.providerId && matcher.providerId !== call.providerId) return false;
    if (matcher.model && matcher.model !== call.model) return false;
    if (matcher.tier && matcher.tier !== tierOf(call.model)) return false;
    if (matcher.classifyIds && !(call.ids && sameIds(matcher.classifyIds, call.ids))) return false;
    if (matcher.prompt !== undefined) {
      const ok =
        typeof matcher.prompt === 'string'
          ? call.prompt.includes(matcher.prompt)
          : matcher.prompt.test(call.prompt);
      if (!ok) return false;
    }
    return true;
  }

  private record(call: Omit<FakeCall, 'tier'>): void {
    this.calls.push({ ...call, tier: tierOf(call.model) });
  }

  private usageFor(reply: FakeReply, prompt: string, output: string): TokenUsage {
    return {
      inputTokens: reply.usage?.inputTokens ?? tokens(prompt),
      outputTokens: reply.usage?.outputTokens ?? tokens(output),
    };
  }

  /** The reply as language model content (text and tool calls). */
  private content(reply: Exclude<FakeReply, { error: FakeErrorKind }>): {
    content: Content[];
    text: string;
    outcome: FakeCall['outcome'];
  } {
    if ('toolCalls' in reply) {
      const calls: Content[] = reply.toolCalls.map((call) => ({
        type: 'tool-call',
        toolCallId: call.id ?? `call-${++this.toolCallCount}`,
        toolName: call.toolName,
        input: JSON.stringify(call.input ?? {}),
      }));
      const text = reply.text ?? '';
      return {
        content: [...(text ? [{ type: 'text', text } as Content] : []), ...calls],
        text: text + reply.toolCalls.map((c) => JSON.stringify(c.input ?? {})).join(''),
        outcome: 'tool_calls',
      };
    }
    if ('classify' in reply) {
      if (typeof reply.classify === 'function') {
        throw new FakeAiProviderError(
          'A classify reply computed from the request needs the native classify path',
        );
      }
      const text = JSON.stringify({ answers: reply.classify });
      return { content: [{ type: 'text', text }], text, outcome: 'classify' };
    }
    if ('raw' in reply)
      return { content: [{ type: 'text', text: reply.raw }], text: reply.raw, outcome: 'raw' };
    if ('embed' in reply) throw new FakeAiProviderError('An `embed` reply answers embedding calls');
    return { content: [{ type: 'text', text: reply.text }], text: reply.text, outcome: 'text' };
  }

  private async answer(
    kind: 'generate' | 'stream',
    provider: ResolvedProvider,
    model: string,
    options: CallOptions,
  ) {
    const prompt = promptText(options);
    const tools = toolNames(options);
    const cap =
      options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens };
    const format = options.responseFormat;
    const schema =
      format?.type === 'json' && format.schema
        ? { schema: format.schema as Record<string, unknown> }
        : {};
    const schemaProblems = schema.schema ? strictSchemaProblems(schema.schema) : [];
    if (this.strictSchemas && schemaProblems.length > 0) {
      this.record({
        kind,
        providerId: provider.id,
        model,
        prompt,
        tools,
        outcome: 'bad_request',
        usage: { inputTokens: 0, outputTokens: 0 },
        ...cap,
        ...schema,
        schemaProblems,
      });
      throw vendorError('bad_request');
    }
    const reply = this.take(
      (m) => this.matches(m, { kind: 'text', providerId: provider.id, model, prompt }),
      `a ${kind} call to ${model}: ${prompt.slice(0, 120)}`,
    );
    await hold(reply, options.abortSignal);
    if ('error' in reply) {
      this.record({
        kind,
        providerId: provider.id,
        model,
        prompt,
        tools,
        outcome: reply.error,
        usage: { inputTokens: 0, outputTokens: 0 },
        ...cap,
        ...schema,
      });
      throw vendorError(reply.error);
    }
    const { content, text, outcome } = this.content(reply);
    const usage = this.usageFor(reply, prompt, text);
    const failAfter = reply.stream?.failAfter;
    this.record({
      kind,
      providerId: provider.id,
      model,
      prompt,
      tools,
      outcome: failAfter ? failAfter.error : outcome,
      usage,
      ...cap,
      ...schema,
    });
    if (failAfter && kind === 'generate') throw vendorError(failAfter.error);
    return {
      reply,
      content,
      usage,
      finishReason: {
        unified: outcome === 'tool_calls' ? 'tool-calls' : 'stop',
        raw: undefined,
      } as GenerateResult['finishReason'],
      response: { id: `resp-${++this.responseCount}`, modelId: model, timestamp: new Date(0) },
    };
  }

  private static usage(usage: TokenUsage): GenerateResult['usage'] {
    return {
      inputTokens: {
        total: usage.inputTokens,
        noCache: usage.inputTokens,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: usage.outputTokens, text: usage.outputTokens, reasoning: undefined },
    };
  }

  private async generate(
    provider: ResolvedProvider,
    model: string,
    options: CallOptions,
  ): Promise<GenerateResult> {
    const result = await this.answer('generate', provider, model, options);
    return {
      content: result.content,
      finishReason: result.finishReason,
      usage: FakeAiProvider.usage(result.usage),
      response: result.response,
      warnings: [],
    };
  }

  private async stream(
    provider: ResolvedProvider,
    model: string,
    options: CallOptions,
  ): Promise<StreamResult> {
    const result = await this.answer('stream', provider, model, options);
    const streaming = result.reply.stream ?? {};
    // Each entry is a part, or a pause before the next one.
    const parts: (StreamPart | { pause: number })[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', ...result.response },
    ];
    let deltas = 0;
    let failed = false;
    for (const [index, item] of result.content.entries()) {
      if (failed) break;
      if (item.type === 'text') {
        const id = `text-${index}`;
        parts.push({ type: 'text-start', id });
        const pieces = streaming.chunkChars
          ? (item.text.match(new RegExp(`[\\s\\S]{1,${streaming.chunkChars}}`, 'g')) ?? [])
          : (item.text.match(/\S+\s*|\s+/g) ?? []);
        for (const delta of pieces) {
          if (streaming.failAfter && deltas >= streaming.failAfter.chunks) {
            failed = true;
            break;
          }
          if (streaming.chunkDelayMs) parts.push({ pause: streaming.chunkDelayMs });
          parts.push({ type: 'text-delta', id, delta });
          deltas += 1;
        }
        if (!failed) parts.push({ type: 'text-end', id });
      } else {
        parts.push(item as StreamPart);
      }
    }
    if (streaming.failAfter && (failed || deltas >= streaming.failAfter.chunks)) {
      parts.push({ type: 'error', error: vendorError(streaming.failAfter.error) });
    } else {
      parts.push({
        type: 'finish',
        usage: FakeAiProvider.usage(result.usage),
        finishReason: result.finishReason,
      });
    }
    const signal = options.abortSignal;
    let next = 0;
    return {
      stream: new ReadableStream<StreamPart>({
        async pull(controller) {
          for (;;) {
            const part = parts[next++];
            if (!part) {
              controller.close();
              return;
            }
            if ('pause' in part) {
              try {
                await wait(part.pause, signal);
              } catch (error) {
                controller.error(error);
                return;
              }
              continue;
            }
            controller.enqueue(part);
            return;
          }
        },
      }),
    };
  }

  private embedRule(provider: ResolvedProvider, model: string, prompt: string): FakeReply | null {
    try {
      return this.take(
        (m) =>
          m.kind === 'embed' &&
          this.matches(m, { kind: 'embed', providerId: provider.id, model, prompt }),
        'an embedding call',
      );
    } catch (error) {
      if (error instanceof FakeAiProviderError) return null;
      throw error;
    }
  }

  private async embed(
    provider: ResolvedProvider,
    model: string,
    dimensionsOption: number | undefined,
    call: EmbedOptions,
  ): Promise<EmbedResult> {
    const values = [...call.values];
    const prompt = values.join('\n');
    const reply = this.embedRule(provider, model, prompt);
    if (reply) await hold(reply, call.abortSignal);
    else if (call.abortSignal?.aborted) throw abortError(call.abortSignal);
    const base = {
      kind: 'embed' as const,
      providerId: provider.id,
      model,
      prompt,
      tools: [],
      values,
    };
    if (reply && 'error' in reply) {
      this.record({ ...base, outcome: reply.error, usage: { inputTokens: 0, outputTokens: 0 } });
      throw vendorError(reply.error);
    }
    if (reply && !('embed' in reply)) {
      throw new FakeAiProviderError('An embedding call needs an `embed` or `error` reply');
    }
    const shape = embeddingShape(model);
    const requested = call.dimensions ?? dimensionsOption;
    const dimensions =
      reply?.embed.dimensions ?? (shape.flexible && requested ? requested : shape.native);
    const embeddings =
      reply?.embed.vectors?.map((vector) => [...vector]) ??
      values.map((value) => fakeEmbedding(value, { dimensions, concepts: this.concepts }));
    const usage = {
      inputTokens: reply?.usage?.inputTokens ?? values.reduce((n, v) => n + tokens(v), 0),
      outputTokens: 0,
    };
    this.record({ ...base, dimensions, outcome: 'embeddings', usage });
    return { embeddings, usage: { tokens: usage.inputTokens }, warnings: [] };
  }

  private async classify(
    provider: ResolvedProvider,
    model: string,
    request: ClassifyRequest,
    options: ClassifyCallOptions,
  ): Promise<ClassifyResult> {
    const ids = request.questions.map((q) => q.id);
    const prompt = JSON.stringify(request);
    const reply = this.take(
      (m) => this.matches(m, { kind: 'classify', providerId: provider.id, model, prompt, ids }),
      `a classify call to ${model} asking ${ids.join(', ')}`,
    );
    await hold(reply, options.signal);
    if ('error' in reply) {
      this.record({
        kind: 'classify',
        providerId: provider.id,
        model,
        prompt,
        tools: [],
        request,
        outcome: reply.error,
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      throw vendorError(reply.error);
    }
    if (!('classify' in reply)) {
      throw new FakeAiProviderError('A native classify call needs a `classify` reply');
    }
    const answers = typeof reply.classify === 'function' ? reply.classify(request) : reply.classify;
    const usage = this.usageFor(reply, prompt, JSON.stringify(answers));
    this.record({
      kind: 'classify',
      providerId: provider.id,
      model,
      prompt,
      tools: [],
      request,
      outcome: 'classify',
      usage,
    });
    return { answers: [...answers], usage, model, requestId: `req-${++this.responseCount}` };
  }
}

/** Answers every question of a classify request with `p` (native classify path). */
export function answerAll(p: number): (request: ClassifyRequest) => { id: string; p: number }[] {
  return (request) => request.questions.map((q) => ({ id: q.id, p }));
}

/** AI settings tiers pointing every tier at the fake's `fake-<tier>` models of one provider row. */
export function fakeTierSettings(providerId: Id<'aip'>, tiers: readonly ModelTier[] = MODEL_TIERS) {
  return Object.fromEntries(
    MODEL_TIERS.map((tier) => [
      tier,
      tiers.includes(tier) ? { providerId, model: modelForTier(tier) } : null,
    ]),
  ) as Record<ModelTier, { providerId: Id<'aip'>; model: string } | null>;
}
