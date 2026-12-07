// SPDX-License-Identifier: AGPL-3.0-only

import { AiChatTransport, CHAT_SEQ_PER_SEGMENT, createApiClient } from '@cophrase/client';
import type { ServerEvent, Transport } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { createDockChat, resumeIfIdle } from './dock-chat.ts';

const USER = newId('usr');

function fakeServer() {
  const listeners = new Set<(event: ServerEvent) => void>();
  const runIds: Id<'run'>[] = [];
  const transport: Transport = {
    request(request) {
      let body: unknown;
      if (request.path === '/v1/ai/chat') {
        const runId = newId('run');
        runIds.push(runId);
        body = { runId };
      } else {
        body = { id: (request.body as { id: string }).id, status: 'applied' };
      }
      return Promise.resolve({ status: 200, headers: {}, body });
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
  const text = (runId: Id<'run'>, base: number, messageId: string, words: string) => {
    emit(runId, base, { type: 'start', messageId });
    emit(runId, base + 1, { type: 'text-start', id: `${messageId}-t` });
    emit(runId, base + 2, { type: 'text-delta', id: `${messageId}-t`, delta: words });
    emit(runId, base + 3, { type: 'text-end', id: `${messageId}-t` });
    emit(runId, base + 4, { type: 'finish' });
  };
  return { transport, runIds, text };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

describe('the dock chat', () => {
  it('streams a continuation decided during a busy turn as its own message, after the turn', async () => {
    const server = fakeServer();
    const transport = new AiChatTransport({ api: createApiClient(server.transport) });
    const chat = createDockChat(transport);
    // An earlier run waits for approval; the user starts another turn, then approves.
    const waiting = newId('run');
    const turn = chat.sendMessage({ text: 'Another question' });
    await until(() => server.runIds.length === 1);
    transport.expectResume(waiting);
    expect(resumeIfIdle(chat, transport)).toBe(false);
    // The continuation arrives while the turn is still streaming.
    server.text(waiting, CHAT_SEQ_PER_SEGMENT, `${waiting}-r1`, 'Archived it.');
    const runId = server.runIds[0]!;
    server.text(runId, 0, runId, 'Here is the answer.');
    await turn;
    await until(() => chat.messages.length === 3 && chat.status === 'ready');
    expect(chat.messages.map((m) => [m.role, m.id])).toEqual([
      ['user', expect.any(String)],
      ['assistant', runId],
      ['assistant', `${waiting}-r1`],
    ]);
    const texts = chat.messages.map((m) =>
      m.parts.map((p) => (p.type === 'text' ? p.text : '')).join(''),
    );
    expect(texts.slice(1)).toEqual(['Here is the answer.', 'Archived it.']);
    expect(transport.hasPendingResume()).toBe(false);
  });
});
