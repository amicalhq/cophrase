// SPDX-License-Identifier: AGPL-3.0-only

// The AI chat transport: AI SDK's `useChat` (or any `ChatTransport` consumer) over the server's
// chat endpoint and its `ai_chat` server events. `POST /v1/ai/chat` answers with a run id at once;
// the answer arrives as `ai_chat` events addressed to the caller (SSE over HTTP, the
// MessagePort bridge in the desktop app), each carrying one AI SDK UI message chunk and a
// per-run `seq`. This file turns those events back into one ordered chunk stream per turn.
//
// - Events are buffered from before the request is sent (the desktop app can answer before the POST
//   returns) and filtered by run id once it is known; chunks are released in `seq` order,
//   duplicates dropped, and the stream ends with the run's `finish` or `error` chunk.
// - Aborting (the dock's Stop) cancels the run on the server (`ai.run.cancel`).
// - An approval resumes the run in the background as a new segment (`seq` from
//   `segment * CHAT_SEQ_PER_SEGMENT`); `expectResume(runId)` buffers it and `reconnectToStream`
//   hands it to `useChat`'s `resumeStream()`.
import {
  AI_COMMANDS,
  AiChatResponse,
  type AiChatRequest,
  type ApprovalRequest,
  type Citation,
  type RewriteSettings,
  type ServerEvent,
  type SkillKey,
  type Transport,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';
import type { ApiClient } from '../api.ts';

/** Data parts the server adds to an answer. */
export type AiDataParts = {
  /** Sources the answer cites, in order of first use. */
  citations: Citation[];
  /** A draft the skill created (draft reply). */
  draft: { draftId: Id<'drf'> };
  /** Calls the run waits on, exactly as they would run. */
  approval: ApprovalRequest[];
  /** A draft AI tried to send that only the user can send (rich or too long): open it. */
  'manual-send': { draftId: Id<'drf'> };
  /** A `json` skill's parsed answer (the skill's own schema; shown as data, never as HTML). */
  json: unknown;
  /** What an `actions` skill did with each action it chose. */
  actions: SkillActionOutcome[];
};

/**
 * One action of an `actions` skill run, as the server reports it: `ran` (issued or notified),
 * `proposed` (a suggestion waiting for the user), `refused` or `failed`. `why` is the model's
 * stated reason (plain text).
 */
export interface SkillActionOutcome {
  index: number;
  kind: 'label' | 'archive' | 'snooze' | 'markRead' | 'setReminder' | 'notify';
  outcome: 'ran' | 'proposed' | 'refused' | 'failed';
  reason: string | null;
  why: string;
  commandId?: Id<'cmd'> | undefined;
  proposalId?: Id<'prp'> | undefined;
  errorCode?: string | undefined;
}

/**
 * What the dock records with a user turn: the thread it was asked on and the skill it ran, so the
 * answer's cards (Remind me, action items) act on that thread even after the dock moved on.
 */
export interface AiMessageMetadata {
  threadId?: Id<'thr'> | null;
  skillKey?: SkillKey | null;
  [key: string]: unknown;
}

/** The dock's message type: AI SDK UI messages with CoPhrase's metadata and data parts. */
export type AiUIMessage = UIMessage<AiMessageMetadata, AiDataParts>;

type AiChatEvent = Extract<ServerEvent, { type: 'ai_chat' }>;

/** A resumed segment's chunks start at `segment * CHAT_SEQ_PER_SEGMENT` (server constant). */
export const CHAT_SEQ_PER_SEGMENT = 1_000_000;

/** Longest conversation the server takes (`AiChatRequest.messages`). */
export const MAX_CHAT_MESSAGES = 200;

/** Without a chunk for this long, a turn ends with `timeout` (a dropped event channel). */
export const CHAT_IDLE_MS = 180_000;

/** Per-turn options a `sendMessage(..., { body })` call passes through to the server. */
export interface AiChatBody {
  /** A built-in key or one of the user's custom skill slugs. */
  skillKey?: SkillKey | undefined;
  threadId?: Id<'thr'> | undefined;
  rewrite?: RewriteSettings | undefined;
  /** Where a custom skill runs from (default `chat`, the dock). */
  surface?: AiChatRequest['surface'];
  /** `all_mail`: an Ask AI over every workspace the person can reach ("All my mail"). */
  scope?: AiChatRequest['scope'];
}

function isTerminal(chunk: { type: string }): boolean {
  return chunk.type === 'finish' || chunk.type === 'error' || chunk.type === 'abort';
}

/**
 * Orders one run segment's chunks by `seq`. `first` is the segment's first seq (0, or a resume's
 * `segment * CHAT_SEQ_PER_SEGMENT`); `null` takes the lowest seq of a `start` chunk seen.
 *
 * A retried resume (its job crashed before storing the answer) sends the segment again from its
 * first seq, with a `start` for the same message that differs from the first one (its
 * `messageMetadata.attempt`). The sequencer then restarts the message: it closes the text parts
 * the interrupted attempt left open and releases the new attempt from its `start` (with any of
 * its chunks that arrived before it). An identical `start` is a duplicate delivery and is dropped
 * like any other.
 */
export class ChunkSequencer {
  private next: number | null;
  private readonly pending = new Map<number, AiChatEvent['chunk']>();
  private ended = false;
  private startSeq: number | null = null;
  private startKey: string | null = null;
  private readonly openText = new Set<string>();
  /** Chunks arriving again at already released seqs: a retry's, if its `start` follows. */
  private readonly again = new Map<number, AiChatEvent['chunk']>();

  constructor(first: number | null = 0) {
    this.next = first;
  }

  get done(): boolean {
    return this.ended;
  }

  /** Adds one event's chunk; returns the chunks now ready, in order (none after the end). */
  push(seq: number, chunk: AiChatEvent['chunk']): AiChatEvent['chunk'][] {
    if (this.ended) return [];
    if (this.next === null) {
      // A segment opens with `start`; a terminal chunk at a segment boundary (a resume that
      // failed before it answered) opens and ends it at once.
      const boundary = seq % CHAT_SEQ_PER_SEGMENT === 0;
      if (chunk.type !== 'start' && !(boundary && isTerminal(chunk))) {
        this.pending.set(seq, chunk);
        return [];
      }
      // The resumed segment starts here; anything buffered below belongs to an older segment.
      this.next = seq;
      for (const key of [...this.pending.keys()]) if (key < seq) this.pending.delete(key);
    }
    const ready: AiChatEvent['chunk'][] = [];
    if (
      chunk.type === 'start' &&
      seq === this.startSeq &&
      seq < this.next &&
      JSON.stringify(chunk) !== this.startKey
    ) {
      // The same message started again (a retried resume): restart it from here.
      for (const id of this.openText) ready.push({ type: 'text-end', id });
      this.openText.clear();
      this.pending.clear();
      // Chunks of the retry that arrived before its start.
      for (const [key, held] of this.again) if (key > seq) this.pending.set(key, held);
      this.again.clear();
      this.next = seq;
    }
    if (seq < this.next) {
      // Already released: a duplicate, or a retry's chunk arriving before its `start`.
      if (this.startSeq !== null && seq > this.startSeq) this.again.set(seq, chunk);
      return ready;
    }
    if (this.pending.has(seq)) return ready;
    this.pending.set(seq, chunk);
    while (this.pending.has(this.next)) {
      const item = this.pending.get(this.next)!;
      this.pending.delete(this.next);
      if (item.type === 'start') {
        this.startSeq = this.next;
        this.startKey = JSON.stringify(item);
      } else if (item.type === 'text-start' && typeof item.id === 'string') {
        this.openText.add(item.id);
      } else if (item.type === 'text-end' && typeof item.id === 'string') {
        this.openText.delete(item.id);
      }
      this.next++;
      ready.push(item);
      if (isTerminal(item)) {
        this.ended = true;
        this.pending.clear();
        break;
      }
    }
    return ready;
  }
}

/** Only what the server reads: user and assistant text parts. */
function trimMessages(messages: readonly AiUIMessage[]): unknown[] {
  return messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({
      id: m.id,
      role: m.role,
      parts: m.parts.filter((p) => p.type === 'text').map((p) => ({ type: 'text', text: p.text })),
    }))
    .filter((m) => m.parts.length > 0)
    .slice(-MAX_CHAT_MESSAGES);
}

export interface AiChatTransportOptions {
  api: ApiClient;
  /**
   * The client a turn runs through, from its body (several workspaces: a thread's ask in the
   * thread's workspace). Default: `api` for every turn. The run's cancel and its resumes after
   * an approval use the same client.
   */
  apiFor?: (body: AiChatBody | undefined) => ApiClient;
  /** Called with each turn's run id as soon as the server returns it. */
  onRun?: (runId: Id<'run'>) => void;
  idleMs?: number;
  /** Cancels a run (default: the `ai.run.cancel` command). */
  cancel?: (runId: Id<'run'>) => Promise<unknown>;
}

interface StreamSource {
  /** Starts the turn once events are being buffered; resolves with its run id. */
  start: () => Promise<Id<'run'>>;
  first: number | null;
  signal?: AbortSignal | undefined;
  /** Events already seen for the run (a resume buffered before `reconnectToStream`). */
  backlog?: readonly AiChatEvent[];
  onAbort?: (runId: Id<'run'> | null) => void;
}

/**
 * One turn's chunk stream: subscribes first, starts the turn, then releases the run's chunks in
 * order until its `finish` or `error` chunk (or the idle timeout, or the abort signal).
 */
export function runChunkStream(
  transport: Transport,
  source: StreamSource,
  idleMs: number = CHAT_IDLE_MS,
): ReadableStream<UIMessageChunk> {
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let runId: Id<'run'> | null = null;
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      const sequencer = new ChunkSequencer(source.first);
      const early: AiChatEvent[] = [...(source.backlog ?? [])];

      const finish = () => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        unsubscribe?.();
        source.signal?.removeEventListener('abort', onAbort);
        try {
          controller.close();
        } catch {
          // Already closed by the consumer.
        }
      };
      const fail = (errorText: string) => {
        if (closed) return;
        controller.enqueue({ type: 'error', errorText });
        finish();
      };
      const arm = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fail('timeout'), idleMs);
      };
      const take = (event: AiChatEvent) => {
        if (closed || event.runId !== runId) return;
        arm();
        for (const chunk of sequencer.push(event.seq, event.chunk)) {
          controller.enqueue(chunk as UIMessageChunk);
        }
        if (sequencer.done) finish();
      };
      const onAbort = () => {
        source.onAbort?.(runId);
        finish();
      };

      if (source.signal?.aborted) {
        source.onAbort?.(null);
        finish();
        return;
      }
      source.signal?.addEventListener('abort', onAbort, { once: true });
      unsubscribe = transport.subscribe((event) => {
        if (event.type !== 'ai_chat') return;
        if (runId === null) early.push(event);
        else take(event);
      });
      arm();
      source.start().then(
        (id) => {
          if (closed) {
            // Aborted while the request was in flight: the run started anyway.
            source.onAbort?.(id);
            return;
          }
          runId = id;
          for (const event of early.splice(0)) take(event);
        },
        (error: unknown) => {
          fail(error instanceof Error && 'code' in error ? String(error.code) : 'network');
        },
      );
    },
    cancel() {
      // The consumer stopped reading (Stop on a resumed stream): the run is cancelled too.
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      source.onAbort?.(runId);
    },
  });
}

/** Starts a chat turn: `POST /v1/ai/chat`. */
export async function startAiChat(api: ApiClient, request: AiChatRequest): Promise<Id<'run'>> {
  const { runId } = await api.request(AiChatResponse, 'POST', '/v1/ai/chat', request);
  return runId;
}

/** Cancels a run (`ai.run.cancel`); a run that already finished is left as it is. */
export async function cancelAiRun(api: ApiClient, runId: Id<'run'>): Promise<void> {
  await api.commands.send({ type: AI_COMMANDS.cancelRun, payload: { runId } });
}

function requestFor(messages: readonly AiUIMessage[], body: AiChatBody | undefined) {
  return {
    messages: trimMessages(messages),
    ...(body?.threadId ? { threadId: body.threadId } : {}),
    ...(body?.skillKey ? { skillKey: body.skillKey } : {}),
    ...(body?.rewrite ? { rewrite: body.rewrite } : {}),
    ...(body?.surface ? { surface: body.surface } : {}),
    ...(body?.scope ? { scope: body.scope } : {}),
    ...(deviceTimeZone() ? { timeZone: deviceTimeZone() } : {}),
  } satisfies AiChatRequest;
}

/** This device's IANA zone (the server records it when the person has none), if known. */
function deviceTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * `ChatTransport` for AI SDK's `useChat`/`Chat` over `ai_chat` events. One instance per chat;
 * it keeps the last run id (for Stop) and the resumes it was told to expect.
 */
export class AiChatTransport implements ChatTransport<AiUIMessage> {
  private readonly api: ApiClient;
  private readonly options: AiChatTransportOptions;
  private readonly resumes = new Map<
    Id<'run'>,
    { api: ApiClient; events: AiChatEvent[]; off: () => void }
  >();
  private resumeOrder: Id<'run'>[] = [];
  /** The client each recent run started through (for Stop and resumes); bounded. */
  private readonly runApis = new Map<Id<'run'>, ApiClient>();

  constructor(options: AiChatTransportOptions) {
    this.api = options.api;
    this.options = options;
  }

  /** The client a run started through (the default one for runs this transport didn't start). */
  apiOfRun(runId: Id<'run'>): ApiClient {
    return this.runApis.get(runId) ?? this.api;
  }

  private rememberRun(runId: Id<'run'>, api: ApiClient) {
    this.runApis.delete(runId);
    this.runApis.set(runId, api);
    if (this.runApis.size > 100) this.runApis.delete(this.runApis.keys().next().value!);
  }

  private cancel(runId: Id<'run'> | null) {
    if (!runId) return;
    const api = this.apiOfRun(runId);
    const cancel = this.options.cancel ?? ((id: Id<'run'>) => cancelAiRun(api, id));
    void cancel(runId).catch(() => {});
  }

  sendMessages: ChatTransport<AiUIMessage>['sendMessages'] = ({ messages, abortSignal, body }) => {
    const turn = body as AiChatBody | undefined;
    const request = requestFor(messages, turn);
    const api = this.options.apiFor?.(turn) ?? this.api;
    return Promise.resolve(
      runChunkStream(
        api.transport,
        {
          first: 0,
          signal: abortSignal,
          start: async () => {
            const runId = await startAiChat(api, request);
            this.rememberRun(runId, api);
            this.options.onRun?.(runId);
            return runId;
          },
          onAbort: (runId) => this.cancel(runId),
        },
        this.options.idleMs,
      ),
    );
  };

  /**
   * Buffers the background continuation of `runId` (after its approvals were decided), so
   * `reconnectToStream` can stream it even when it started before the call.
   */
  expectResume(runId: Id<'run'>): void {
    if (this.resumes.has(runId)) return;
    const events: AiChatEvent[] = [];
    const api = this.apiOfRun(runId);
    const off = api.transport.subscribe((event) => {
      if (event.type === 'ai_chat' && event.runId === runId && event.seq >= CHAT_SEQ_PER_SEGMENT)
        events.push(event);
    });
    this.resumes.set(runId, { api, events, off });
    this.resumeOrder.push(runId);
  }

  /** A resume was announced and not streamed yet (call `resumeStream()` once the chat is idle). */
  hasPendingResume(): boolean {
    return this.resumeOrder.length > 0;
  }

  /**
   * The continuation of the oldest expected resume, or null when none is expected. Stop (the
   * request's abort signal) cancels the resumed run.
   */
  reconnectToStream: ChatTransport<AiUIMessage>['reconnectToStream'] = ({ abortSignal }) => {
    const runId = this.resumeOrder.shift();
    if (!runId) return Promise.resolve(null);
    const resume = this.resumes.get(runId)!;
    this.resumes.delete(runId);
    resume.off();
    return Promise.resolve(
      runChunkStream(
        resume.api.transport,
        {
          first: null,
          backlog: resume.events,
          signal: abortSignal,
          start: () => Promise.resolve(runId),
          onAbort: (id) => this.cancel(id),
        },
        this.options.idleMs,
      ),
    );
  };

  close(): void {
    for (const resume of this.resumes.values()) resume.off();
    this.resumes.clear();
    this.resumeOrder = [];
  }
}

/** What a one-off turn (summarize, draft reply, rewrite) produced. */
export interface AiTurnResult {
  runId: Id<'run'> | null;
  text: string;
  citations: Citation[];
  draftId: Id<'drf'> | null;
  approvals: ApprovalRequest[];
  /** Drafts only the user can send (from the composer). */
  manualSends: Id<'drf'>[];
  /** A `json` skill's answer (undefined when the turn had none). */
  json?: unknown;
  /** An `actions` skill's outcomes (undefined when the turn had none). */
  actions?: SkillActionOutcome[];
  /** The `error` chunk's code (never content), or null. */
  error: string | null;
}

/** Reads a turn's stream to its end, collecting text and data parts. */
export async function collectTurn(
  stream: ReadableStream<UIMessageChunk>,
  onText?: (text: string) => void,
): Promise<Omit<AiTurnResult, 'runId'>> {
  const result: Omit<AiTurnResult, 'runId'> = {
    text: '',
    citations: [],
    draftId: null,
    approvals: [],
    manualSends: [],
    error: null,
  };
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = value as { type: string; delta?: string; data?: unknown; errorText?: string };
    switch (chunk.type) {
      case 'text-delta':
        result.text += chunk.delta ?? '';
        onText?.(result.text);
        break;
      case 'text-end':
        // Separate the texts of consecutive steps.
        if (result.text && !result.text.endsWith('\n')) result.text += '\n\n';
        break;
      case 'data-citations':
        result.citations = chunk.data as Citation[];
        break;
      case 'data-draft':
        result.draftId = (chunk.data as { draftId: Id<'drf'> }).draftId;
        break;
      case 'data-approval':
        result.approvals = chunk.data as ApprovalRequest[];
        break;
      case 'data-manual-send':
        result.manualSends.push((chunk.data as { draftId: Id<'drf'> }).draftId);
        break;
      case 'data-json':
        result.json = chunk.data;
        break;
      case 'data-actions':
        result.actions = Array.isArray(chunk.data) ? (chunk.data as SkillActionOutcome[]) : [];
        break;
      case 'error':
        result.error = chunk.errorText ?? 'error';
        break;
    }
  }
  result.text = result.text.trim();
  return result;
}

/**
 * Runs one turn outside the dock (a thread's Summarize or Draft reply, the composer's Rewrite):
 * a single user message, optionally a skill, streamed to its end.
 */
export async function runAiTurn(
  api: ApiClient,
  input: { text: string; signal?: AbortSignal; onText?: (text: string) => void } & AiChatBody,
  idleMs?: number,
): Promise<AiTurnResult> {
  let runId: Id<'run'> | null = null;
  const message: AiUIMessage = {
    id: 'turn',
    role: 'user',
    parts: [{ type: 'text', text: input.text }],
  };
  const stream = runChunkStream(
    api.transport,
    {
      first: 0,
      signal: input.signal,
      start: async () => {
        runId = await startAiChat(api, requestFor([message], input));
        return runId;
      },
      onAbort: (id) => {
        if (id) void cancelAiRun(api, id).catch(() => {});
      },
    },
    idleMs,
  );
  const result = await collectTurn(stream, input.onText);
  if (input.signal?.aborted && !result.error) result.error = 'cancelled';
  return { runId, ...result };
}
