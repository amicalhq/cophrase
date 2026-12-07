// SPDX-License-Identifier: AGPL-3.0-only

import type { ServerEvent, Transport, TransportRequest } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { readUIMessageStream, type UIMessageChunk } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../api.ts';
import {
  AiChatTransport,
  CHAT_SEQ_PER_SEGMENT,
  ChunkSequencer,
  collectTurn,
  runAiTurn,
  type AiUIMessage,
} from './chat-transport.ts';

const USER = newId('usr');

/** An in-memory transport: records requests, answers the chat POST, emits events on demand. */
function fakeTransport(options: { beforeAnswer?: (runId: Id<'run'>) => void } = {}) {
  const listeners = new Set<(event: ServerEvent) => void>();
  const requests: TransportRequest[] = [];
  const runIds: Id<'run'>[] = [];
  const reply = (status: number, body: unknown) => Promise.resolve({ status, headers: {}, body });
  const transport: Transport = {
    request(request) {
      requests.push(request);
      if (request.path === '/v1/ai/chat') {
        const runId = newId('run');
        runIds.push(runId);
        options.beforeAnswer?.(runId);
        return reply(200, { runId });
      }
      if (request.path === '/v1/commands') {
        const body = request.body as { id: string };
        return reply(200, { id: body.id, status: 'applied' });
      }
      return reply(404, { code: 'not_found', message: 'nope' });
    },
    subscribe(onEvent) {
      listeners.add(onEvent);
      return () => void listeners.delete(onEvent);
    },
    blobUrl: (path) => path,
  };
  const emit = (runId: Id<'run'>, seq: number, chunk: { type: string; [k: string]: unknown }) => {
    for (const listener of [...listeners]) {
      listener({ type: 'ai_chat', userId: USER, runId, seq, chunk });
    }
  };
  return { transport, requests, runIds, emit, listeners };
}

async function readAll(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const out: UIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return out;
    out.push(value);
  }
}

const userMessage = (text: string): AiUIMessage => ({
  id: newId('cmd'),
  role: 'user',
  parts: [{ type: 'text', text }],
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ChunkSequencer', () => {
  it('releases chunks in seq order, drops duplicates and stops at the end', () => {
    const s = new ChunkSequencer(0);
    expect(s.push(1, { type: 'text-start' })).toEqual([]);
    expect(s.push(0, { type: 'start' }).map((c) => c.type)).toEqual(['start', 'text-start']);
    expect(s.push(1, { type: 'text-start' })).toEqual([]);
    expect(s.push(2, { type: 'finish' }).map((c) => c.type)).toEqual(['finish']);
    expect(s.done).toBe(true);
    expect(s.push(3, { type: 'text-delta' })).toEqual([]);
  });

  it('finds a resumed segment by its start chunk', () => {
    const s = new ChunkSequencer(null);
    const base = 2 * CHAT_SEQ_PER_SEGMENT;
    expect(s.push(base + 1, { type: 'text-start' })).toEqual([]);
    expect(s.push(base, { type: 'start' }).map((c) => c.type)).toEqual(['start', 'text-start']);
  });
});

describe('ChunkSequencer at a segment boundary', () => {
  it('releases a resume’s terminal chunk sent without a start', () => {
    const s = new ChunkSequencer(null);
    const base = CHAT_SEQ_PER_SEGMENT;
    expect(s.push(base, { type: 'error', errorText: 'skill_disabled' })).toEqual([
      { type: 'error', errorText: 'skill_disabled' },
    ]);
    expect(s.done).toBe(true);
  });

  it('keeps waiting for start when a mid-segment chunk is terminal', () => {
    const s = new ChunkSequencer(null);
    expect(s.push(CHAT_SEQ_PER_SEGMENT + 3, { type: 'finish' })).toEqual([]);
    expect(s.done).toBe(false);
  });
});

describe('AiChatTransport', () => {
  it('posts the conversation and streams the run’s chunks in order', async () => {
    const fake = fakeTransport();
    const api = createApiClient(fake.transport);
    const onRun = vi.fn();
    const chat = new AiChatTransport({ api, onRun });
    const stream = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('What is new?')],
      abortSignal: undefined,
      body: {
        threadId: 'thr_01h455vb4pex5vsknk084sn02q',
        skillKey: 'summarize',
        scope: 'all_mail',
      },
    });
    await tick();
    const runId = fake.runIds[0]!;
    expect(onRun).toHaveBeenCalledWith(runId);
    // Another run's events (another tab of the same user) are ignored.
    fake.emit(newId('run'), 0, { type: 'start' });
    fake.emit(runId, 2, { type: 'text-delta', id: 't', delta: 'Hello' });
    fake.emit(runId, 0, { type: 'start', messageId: runId });
    fake.emit(runId, 1, { type: 'text-start', id: 't' });
    fake.emit(runId, 3, { type: 'text-end', id: 't' });
    fake.emit(runId, 4, { type: 'finish' });
    const chunks = await readAll(stream);
    expect(chunks.map((c) => c.type)).toEqual([
      'start',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
    const body = fake.requests[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      threadId: 'thr_01h455vb4pex5vsknk084sn02q',
      skillKey: 'summarize',
      scope: 'all_mail',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'What is new?' }] }],
    });
    expect(fake.listeners.size).toBe(0);
  });

  it('assembles streamed deltas that arrive interleaved, out of order and duplicated', async () => {
    const fake = fakeTransport();
    const chat = new AiChatTransport({ api: createApiClient(fake.transport) });
    const stream = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('When is it due?')],
      abortSignal: undefined,
    });
    await tick();
    const runId = fake.runIds[0]!;
    const other = newId('run');
    // Two text parts (two model steps) streamed as coalesced deltas, as the server sends them.
    const first = ['Let me ', 'check the ', 'thread. '];
    const second = ['The renewal ', 'is due ', 'on Thursday', '.'];
    const sent: { seq: number; chunk: { type: string; [k: string]: unknown } }[] = [];
    const add = (chunk: { type: string; [k: string]: unknown }) =>
      sent.push({ seq: sent.length, chunk });
    add({ type: 'start', messageId: runId });
    add({ type: 'text-start', id: `${runId}-t0` });
    for (const delta of first) add({ type: 'text-delta', id: `${runId}-t0`, delta });
    add({ type: 'text-end', id: `${runId}-t0` });
    add({ type: 'text-start', id: `${runId}-t1` });
    for (const delta of second) add({ type: 'text-delta', id: `${runId}-t1`, delta });
    add({ type: 'text-end', id: `${runId}-t1` });
    add({ type: 'finish' });
    // A fixed shuffle, every event of this run sent twice, another run's deltas in between,
    // spread over several ticks.
    const order = [3, 0, 5, 1, 2, 9, 4, 12, 7, 6, 8, 11, 10];
    expect([...order].sort((a, b) => a - b)).toEqual(sent.map((s) => s.seq));
    for (const [i, index] of order.entries()) {
      const { seq, chunk } = sent[index]!;
      fake.emit(runId, seq, chunk);
      fake.emit(other, seq, { type: 'text-delta', id: `${other}-t0`, delta: 'NOT MINE ' });
      if (i % 3 === 0) await tick();
      fake.emit(runId, seq, chunk);
    }
    const chunks = await readAll(stream);
    expect(chunks).toEqual(sent.map((s) => s.chunk));

    // The AI SDK builds the message from them: two text parts with the whole text of each.
    const replay = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    let message: AiUIMessage | undefined;
    for await (const update of readUIMessageStream<AiUIMessage>({ stream: replay })) {
      message = update;
    }
    expect(message?.parts.filter((p) => p.type === 'text').map((p) => p.text)).toEqual([
      first.join(''),
      second.join(''),
    ]);
  });

  it('keeps events that arrive before the run id (the desktop app)', async () => {
    let emitEarly: (runId: Id<'run'>) => void = () => {};
    const fake = fakeTransport({ beforeAnswer: (runId) => emitEarly(runId) });
    emitEarly = (runId) => {
      fake.emit(runId, 0, { type: 'start' });
      fake.emit(runId, 1, { type: 'finish' });
    };
    const chat = new AiChatTransport({ api: createApiClient(fake.transport) });
    const stream = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('hi')],
      abortSignal: undefined,
    });
    expect((await readAll(stream)).map((c) => c.type)).toEqual(['start', 'finish']);
  });

  it('cancels the run on abort', async () => {
    const fake = fakeTransport();
    const api = createApiClient(fake.transport);
    const cancel = vi.fn(() => Promise.resolve());
    const chat = new AiChatTransport({ api, cancel });
    const controller = new AbortController();
    const stream = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('hi')],
      abortSignal: controller.signal,
    });
    await tick();
    fake.emit(fake.runIds[0]!, 0, { type: 'start' });
    controller.abort();
    expect((await readAll(stream)).map((c) => c.type)).toEqual(['start']);
    expect(cancel).toHaveBeenCalledWith(fake.runIds[0]);
  });

  it('runs each turn through the client its body picks, and cancels and resumes there', async () => {
    const home = fakeTransport();
    const thread = fakeTransport();
    const homeApi = createApiClient(home.transport);
    const threadApi = createApiClient(thread.transport);
    const threadId = newId('thr');
    const chat = new AiChatTransport({
      api: homeApi,
      apiFor: (body) => (body?.threadId && body.scope !== 'all_mail' ? threadApi : homeApi),
    });
    const controller = new AbortController();
    const asked = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('about this thread')],
      abortSignal: controller.signal,
      body: { threadId },
    });
    await tick();
    expect(thread.requests.map((r) => r.path)).toEqual(['/v1/ai/chat']);
    expect(home.requests).toHaveLength(0);
    const runId = thread.runIds[0]!;
    expect(chat.apiOfRun(runId)).toBe(threadApi);
    thread.emit(runId, 0, { type: 'start' });
    controller.abort();
    await readAll(asked);
    await tick();
    expect(thread.requests.map((r) => r.path)).toEqual(['/v1/ai/chat', '/v1/commands']);

    // The resume after an approval is read from the run's own client.
    chat.expectResume(runId);
    thread.emit(runId, CHAT_SEQ_PER_SEGMENT, { type: 'start' });
    thread.emit(runId, CHAT_SEQ_PER_SEGMENT + 1, { type: 'finish' });
    const resumed = await chat.reconnectToStream({ chatId: 'c' });
    expect((await readAll(resumed!)).map((c) => c.type)).toEqual(['start', 'finish']);

    // An ask across all your mail stays on the home.
    const across = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('everything')],
      abortSignal: undefined,
      body: { threadId, scope: 'all_mail' },
    });
    await tick();
    expect(home.requests.map((r) => r.path)).toEqual(['/v1/ai/chat']);
    home.emit(home.runIds[0]!, 0, { type: 'start' });
    home.emit(home.runIds[0]!, 1, { type: 'finish' });
    expect((await readAll(across)).map((c) => c.type)).toEqual(['start', 'finish']);
  });

  it('ends with a timeout error when the run goes quiet', async () => {
    const fake = fakeTransport();
    const chat = new AiChatTransport({ api: createApiClient(fake.transport), idleMs: 20 });
    const stream = await chat.sendMessages({
      trigger: 'submit-message',
      chatId: 'c',
      messageId: undefined,
      messages: [userMessage('hi')],
      abortSignal: undefined,
    });
    const chunks = await readAll(stream);
    expect(chunks).toEqual([{ type: 'error', errorText: 'timeout' }]);
  });

  it('cancels a resumed run on Stop (abort) and when the reader cancels', async () => {
    const fake = fakeTransport();
    const cancel = vi.fn(() => Promise.resolve());
    const chat = new AiChatTransport({ api: createApiClient(fake.transport), cancel });
    const runId = newId('run');
    chat.expectResume(runId);
    expect(chat.hasPendingResume()).toBe(true);
    const controller = new AbortController();
    const stream = await chat.reconnectToStream({ chatId: 'c', abortSignal: controller.signal });
    expect(chat.hasPendingResume()).toBe(false);
    fake.emit(runId, CHAT_SEQ_PER_SEGMENT, { type: 'start' });
    controller.abort();
    expect((await readAll(stream!)).map((c) => c.type)).toEqual(['start']);
    expect(cancel).toHaveBeenCalledWith(runId);

    const other = newId('run');
    chat.expectResume(other);
    const second = await chat.reconnectToStream({ chatId: 'c' });
    await second!.cancel();
    expect(cancel).toHaveBeenCalledWith(other);
    expect(fake.listeners.size).toBe(0);
  });

  it('restarts a resumed message when a retried job sends the segment again', async () => {
    const fake = fakeTransport();
    const chat = new AiChatTransport({ api: createApiClient(fake.transport) });
    const runId = newId('run');
    chat.expectResume(runId);
    const stream = await chat.reconnectToStream({ chatId: 'c' });
    const base = CHAT_SEQ_PER_SEGMENT;
    const id = `${runId}-r1-t0`;
    const start = (attempt: string) => ({
      type: 'start',
      messageId: `${runId}-r1`,
      messageMetadata: { attempt },
    });
    // The first attempt streams two deltas, then its job crashes.
    fake.emit(runId, base, start('a1'));
    fake.emit(runId, base + 1, { type: 'text-start', id });
    fake.emit(runId, base + 2, { type: 'text-delta', id, delta: 'Archiv' });
    fake.emit(runId, base + 3, { type: 'text-delta', id, delta: 'ing the' });
    // A duplicate delivery of the first start changes nothing.
    fake.emit(runId, base, start('a1'));
    // The retry reuses the same seqs with different coalescing.
    fake.emit(runId, base + 2, { type: 'text-delta', id, delta: 'Archived. All done.' });
    fake.emit(runId, base + 1, { type: 'text-start', id });
    fake.emit(runId, base, start('a2'));
    fake.emit(runId, base + 3, { type: 'text-end', id });
    fake.emit(runId, base + 4, { type: 'finish' });
    const chunks = await readAll(stream!);
    expect(chunks).toEqual([
      start('a1'),
      { type: 'text-start', id },
      { type: 'text-delta', id, delta: 'Archiv' },
      { type: 'text-delta', id, delta: 'ing the' },
      // The interrupted attempt's open part is closed, then the message starts again.
      { type: 'text-end', id },
      start('a2'),
      { type: 'text-start', id },
      { type: 'text-delta', id, delta: 'Archived. All done.' },
      { type: 'text-end', id },
      { type: 'finish' },
    ]);
  });

  it('streams an expected resume, including chunks sent before reconnecting', async () => {
    const fake = fakeTransport();
    const chat = new AiChatTransport({ api: createApiClient(fake.transport) });
    const runId = newId('run');
    expect(await chat.reconnectToStream({ chatId: 'c' })).toBeNull();
    chat.expectResume(runId);
    const base = CHAT_SEQ_PER_SEGMENT;
    fake.emit(runId, base, { type: 'start', messageId: `${runId}-r1` });
    fake.emit(runId, base + 1, { type: 'text-start', id: 'r' });
    const stream = await chat.reconnectToStream({ chatId: 'c' });
    expect(stream).not.toBeNull();
    fake.emit(runId, base + 2, { type: 'text-delta', id: 'r', delta: 'Done.' });
    fake.emit(runId, base + 3, { type: 'text-end', id: 'r' });
    fake.emit(runId, base + 4, { type: 'finish' });
    expect((await readAll(stream!)).map((c) => c.type)).toEqual([
      'start',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
  });
});

describe('one-off turns', () => {
  it('collects text, citations, a draft and approvals', async () => {
    const chunks = [
      { type: 'start' },
      { type: 'text-start', id: 'a' },
      { type: 'text-delta', id: 'a', delta: 'See ' },
      { type: 'text-delta', id: 'a', delta: '[t1]' },
      { type: 'text-end', id: 'a' },
      { type: 'data-citations', data: [{ kind: 'thread', threadId: 'thr_x' }] },
      { type: 'data-draft', data: { draftId: 'drf_x' } },
      { type: 'finish' },
    ];
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk as UIMessageChunk);
        controller.close();
      },
    });
    const result = await collectTurn(stream);
    expect(result).toEqual({
      text: 'See [t1]',
      citations: [{ kind: 'thread', threadId: 'thr_x' }],
      draftId: 'drf_x',
      approvals: [],
      manualSends: [],
      error: null,
    });
  });

  it('runs a skill turn and reports an error code', async () => {
    const fake = fakeTransport();
    const turn = runAiTurn(createApiClient(fake.transport), {
      text: 'Make this clearer',
      skillKey: 'rewrite',
      rewrite: { preset: 'shorter' },
    });
    await tick();
    const runId = fake.runIds[0]!;
    fake.emit(runId, 0, { type: 'start' });
    fake.emit(runId, 1, { type: 'error', errorText: 'not_configured' });
    const result = await turn;
    expect(result).toMatchObject({ runId, error: 'not_configured', text: '' });
    expect(fake.requests[0]!.body).toMatchObject({
      skillKey: 'rewrite',
      rewrite: { preset: 'shorter' },
    });
  });
});
