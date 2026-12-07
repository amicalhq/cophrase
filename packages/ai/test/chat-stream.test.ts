// SPDX-License-Identifier: AGPL-3.0-only

// Token streaming for Ask AI, against the fake provider on PGlite and Postgres: the coalescing
// chunk stream (pure), the runtime's `streamAgent` (deltas in order before each step's
// `onStepFinish`, fallback only before any text, a failure after text fails the call, one usage
// row per attempt), and chat end to end (deltas before `finish` and before the answer is stored,
// no partial answer stored on a failure, a retried run never asks again, a resumed run streams
// its continuation, other users receive nothing).
import type { ServerEvent } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createEventHub, createJobRunner } from '@cophrase/server';
import { tool } from 'ai';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ChatTextStream,
  startChat,
  type AiChatEvent,
  type ChatRunLogLine,
} from '../src/chat/index.ts';
import {
  CHAT_SEQ_PER_SEGMENT,
  RUN_RESUME_JOB,
  resumeAskRun,
  runResumeJob,
} from '../src/policy/index.ts';
import { AiRuntimeError, type AgentStep } from '../src/runtime/index.ts';
import { loadAiSettings, systemTimeZone } from '../src/runtime/settings.ts';
import { askAi } from '../src/skills/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  type Harness,
} from './helpers.ts';
import { createTestMailbox, mailWithCommands, type Mailbox } from './run-helpers.ts';
import { requestContext } from './skills-helpers.ts';

type Chunk = { type: string; [field: string]: unknown };

describe('ChatTextStream', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first delta at once, then coalesces by size and time, in order', async () => {
    vi.useFakeTimers();
    const sent: Chunk[] = [];
    const out = new ChatTextStream((chunk) => void sent.push(chunk), 'run', {
      flushMs: 40,
      flushChars: 10,
    });
    out.delta('Hello');
    out.delta(' wo');
    out.delta('rld');
    await out.idle();
    expect(sent).toEqual([
      { type: 'text-start', id: 'run-t0' },
      { type: 'text-delta', id: 'run-t0', delta: 'Hello' },
    ]);
    // Held until the window closes.
    await vi.advanceTimersByTimeAsync(40);
    expect(sent.at(-1)).toEqual({ type: 'text-delta', id: 'run-t0', delta: ' world' });
    // Ten characters held flush at once.
    out.delta('0123456789');
    await out.idle();
    expect(sent.at(-1)).toEqual({ type: 'text-delta', id: 'run-t0', delta: '0123456789' });
    out.delta('tail');
    out.endText();
    out.delta('Next');
    await out.chunk({ type: 'finish' });
    expect(sent.slice(4)).toEqual([
      { type: 'text-delta', id: 'run-t0', delta: 'tail' },
      { type: 'text-end', id: 'run-t0' },
      { type: 'text-start', id: 'run-t1' },
      { type: 'text-delta', id: 'run-t1', delta: 'Next' },
      { type: 'text-end', id: 'run-t1' },
      { type: 'finish' },
    ]);
    // Nothing left on a timer.
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(10);
  });

  it('keeps order with a slow publisher, and stops at the first failure', async () => {
    const sent: Chunk[] = [];
    const out = new ChatTextStream(
      async (chunk) => {
        await new Promise((resolve) => setTimeout(resolve, chunk.type === 'text-start' ? 5 : 0));
        if (chunk.type === 'data-boom') throw new Error('publish failed');
        sent.push(chunk);
      },
      'r',
      { flushChars: 1 },
    );
    out.delta('a');
    out.delta('b');
    await expect(out.chunk({ type: 'data-boom' })).rejects.toThrow('publish failed');
    await expect(out.chunk({ type: 'finish' })).rejects.toThrow('publish failed');
    expect(sent.map((c) => c.delta ?? c.type)).toEqual(['text-start', 'a', 'b', 'text-end']);
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`chat streaming (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let primary: Id<'aip'>;
    let backup: Id<'aip'>;
    let mailbox: Mailbox;
    let invoked: { messageId: Id<'msg'>; threadId: Id<'thr'> };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { mail: mailWithCommands() });
      primary = await h.addProvider('openai');
      backup = await h.addProvider('anthropic');
      mailbox = await createTestMailbox(handle, h.identity);
      invoked = await mailbox.seed('Please renew the contract by Thursday.');
    });

    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });

    beforeEach(async () => {
      h.fake.reset();
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_skills`);
      await h.setAi(
        fakeAiSettings(primary, {
          overrides: { fallback: [{ providerId: backup, model: 'fake-strong' }] },
        }),
      );
    });

    const usage = async () =>
      rows<{ model: string; outcome: string }>(
        await handle.db.execute(sql`select model, outcome from ai.ai_usage order by model`),
      );

    const inputTokens = async () =>
      rows<{ input_tokens: number }>(
        await handle.db.execute(
          sql`select input_tokens from ai.ai_usage where model <> 'reserved' order by created_at, id`,
        ),
      ).map((row) => Number(row.input_tokens));

    async function runRow(runId: Id<'run'>) {
      return rows<{
        state: string;
        error_code: string | null;
        steps: { kind: string; [k: string]: unknown }[];
      }>(
        await handle.db.execute(
          sql`select state, error_code, steps from ai.ai_runs where id = ${runId}`,
        ),
      )[0];
    }

    function recorder() {
      const events: AiChatEvent[] = [];
      return {
        events,
        chunks: () => events.map((e) => e.chunk),
        publish: (_org: Id<'org'>, event: AiChatEvent) => void events.push(event),
      };
    }

    const deltaText = (chunks: readonly Chunk[]) =>
      chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => String(c.delta))
        .join('');

    describe('runtime streamAgent', () => {
      const LONG = 'The renewal is due on Thursday; I can draft a reply if you like.';

      it('delivers the text in order, each step before its onStepFinish', async () => {
        const log: string[] = [];
        h.fake.on({ providerId: primary }).replies(
          {
            text: 'Looking. ',
            toolCalls: [{ toolName: 'lookup', input: { q: 'renewal' } }],
            stream: { chunkChars: 3 },
          },
          { text: LONG, stream: { chunkChars: 5 } },
        );
        const tools = {
          lookup: tool({
            description: 'Look something up',
            inputSchema: z.object({ q: z.string() }),
            execute: ({ q }: { q: string }) => {
              log.push(`tool:${q}`);
              return Promise.resolve('found');
            },
          }),
        };
        const result = await h.runtime.streamAgent(
          h.ctx,
          'fast',
          tools,
          [{ role: 'user', content: 'When?' }],
          {
            onTextDelta: (delta, step) => void log.push(`d${step}:${delta}`),
            onStepFinish: (step: AgentStep) => void log.push(`step:${step.text}`),
          },
        );
        expect(result.text).toBe(LONG);
        expect(result.finish).toBe('done');
        expect(result.steps).toHaveLength(2);
        const firstStep = log.indexOf('step:Looking. ');
        expect(firstStep).toBeGreaterThan(0);
        expect(
          log
            .slice(0, firstStep)
            .filter((l) => l.startsWith('d0:'))
            .map((l) => l.slice(3))
            .join(''),
        ).toBe('Looking. ');
        expect(log.indexOf('tool:renewal')).toBeLessThan(firstStep);
        const second = log.slice(firstStep + 1);
        expect(second.at(-1)).toBe(`step:${LONG}`);
        const deltas = second.filter((l) => l.startsWith('d1:'));
        expect(deltas.length).toBeGreaterThan(5);
        expect(deltas.map((l) => l.slice(3)).join('')).toBe(LONG);
        expect(await usage()).toEqual([
          { model: 'fake-fast', outcome: 'ok' },
          { model: 'fake-fast', outcome: 'ok' },
        ]);
      });

      it('falls back while no text was emitted', async () => {
        h.fake.on({ providerId: primary }).reply({ error: 'server_error' });
        h.fake.on({ providerId: backup }).reply({ text: LONG });
        const deltas: string[] = [];
        const result = await h.runtime.streamAgent(
          h.ctx,
          'fast',
          {},
          [{ role: 'user', content: 'When?' }],
          { onTextDelta: (delta) => void deltas.push(delta) },
        );
        expect(result.model).toBe('fake-strong');
        expect(deltas.join('')).toBe(LONG);
        expect(await usage()).toEqual([
          { model: 'fake-fast', outcome: 'error' },
          { model: 'fake-strong', outcome: 'ok' },
        ]);
      });

      // How the provider and AI state look after a call: nothing paused, every provider ok.
      async function health() {
        return {
          paused:
            rows<{ paused_reason: string | null }>(
              await handle.db.execute(sql`select paused_reason from ai.ai_state`),
            )[0]?.paused_reason ?? null,
          providers: rows<{ status: string }>(
            await handle.db.execute(sql`select status from ai.ai_providers order by id`),
          ).map((r) => r.status),
        };
      }

      for (const kind of ['server_error', 'unreachable', 'rate_limited'] as const) {
        it(`ends with stream_interrupted on ${kind} after text: no fallback, no pause`, async () => {
          h.fake.on({ providerId: primary }).reply({
            text: `${LONG} SECRET_PROMPT_TEXT`,
            stream: { chunkChars: 4, failAfter: { chunks: 3, error: kind } },
          });
          h.fake.on({ providerId: backup }).always({ text: 'never' });
          const deltas: string[] = [];
          const error = await h.runtime
            .streamAgent(h.ctx, 'fast', {}, [{ role: 'user', content: 'When?' }], {
              onTextDelta: (delta) => void deltas.push(delta),
            })
            .catch((e: unknown) => e);
          expect(error).toBeInstanceOf(AiRuntimeError);
          expect((error as AiRuntimeError).code).toBe('stream_interrupted');
          expect(JSON.stringify(error)).not.toContain('SECRET');
          expect((error as AiRuntimeError).partial?.steps).toEqual([]);
          expect(deltas.join('')).toBe(LONG.slice(0, 12));
          expect(h.fake.calls.map((c) => c.providerId)).toEqual([primary]);
          expect(await usage()).toEqual([{ model: 'fake-fast', outcome: 'error' }]);
          expect(await health()).toEqual({ paused: null, providers: ['ok', 'ok'] });
        });
      }

      it('fails with internal when the delta callback throws: no fallback, one usage row', async () => {
        h.fake.on({ providerId: primary }).reply({ text: LONG, stream: { chunkChars: 4 } });
        h.fake.on({ providerId: backup }).always({ text: 'never' });
        const error = await h.runtime
          .streamAgent(h.ctx, 'fast', {}, [{ role: 'user', content: 'When?' }], {
            onTextDelta: () => {
              throw new Error('publisher down');
            },
          })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AiRuntimeError);
        expect((error as AiRuntimeError).code).toBe('internal');
        expect(h.fake.calls.map((c) => c.providerId)).toEqual([primary]);
        expect(await usage()).toEqual([{ model: 'fake-fast', outcome: 'error' }]);
        expect(await health()).toEqual({ paused: null, providers: ['ok', 'ok'] });
      });

      it('fails with internal when onStepFinish throws, streaming or not, and never pauses', async () => {
        h.fake.on({ providerId: primary }).always({ text: LONG });
        h.fake.on({ providerId: backup }).always({ text: 'never' });
        const failing = {
          onStepFinish: () => {
            throw new TypeError('fetch failed');
          },
        };
        for (const call of [
          () => h.runtime.agent(h.ctx, 'fast', {}, [{ role: 'user', content: 'When?' }], failing),
          () =>
            h.runtime.streamAgent(h.ctx, 'fast', {}, [{ role: 'user', content: 'When?' }], {
              ...failing,
              onTextDelta: () => undefined,
            }),
        ]) {
          const error = await call().catch((e: unknown) => e);
          expect(error).toBeInstanceOf(AiRuntimeError);
          expect((error as AiRuntimeError).code).toBe('internal');
        }
        expect(h.fake.calls.map((c) => c.providerId)).toEqual([primary, primary]);
        expect(await health()).toEqual({ paused: null, providers: ['ok', 'ok'] });
      });

      it('stops the model call on abort and records its usage once', async () => {
        h.fake
          .on({ providerId: primary })
          .reply({ text: LONG, stream: { chunkChars: 2, chunkDelayMs: 10 } });
        const controller = new AbortController();
        const deltas: string[] = [];
        const error = await h.runtime
          .streamAgent(
            { ...h.ctx, signal: controller.signal },
            'fast',
            {},
            [{ role: 'user', content: 'When?' }],
            {
              onTextDelta: (delta) => {
                deltas.push(delta);
                if (deltas.length === 3) controller.abort();
              },
            },
          )
          .catch((e: unknown) => e);
        expect((error as AiRuntimeError).code).toBe('aborted');
        expect(deltas.join('').length).toBeLessThan(LONG.length);
        expect(await usage()).toEqual([{ model: 'fake-fast', outcome: 'error' }]);
        expect(await health()).toEqual({ paused: null, providers: ['ok', 'ok'] });
        // The request was sent: without the provider's usage its estimated input counts toward
        // the daily ceiling (never 0).
        expect(await inputTokens()).toEqual([expect.any(Number)]);
        expect((await inputTokens())[0]).toBeGreaterThan(0);
      });

      it('counts the estimated input of a stopped non-streaming call; a refused one counts 0', async () => {
        h.fake.on({ providerId: primary }).reply({ text: 'late', delayMs: 5_000 });
        const controller = new AbortController();
        const pending = h.runtime
          .agent({ ...h.ctx, signal: controller.signal }, 'fast', {}, [
            { role: 'user', content: 'When is the meeting?' },
          ])
          .catch((e: unknown) => e);
        await new Promise((resolve) => setTimeout(resolve, 30));
        controller.abort();
        expect(((await pending) as AiRuntimeError).code).toBe('aborted');
        const [stopped] = await inputTokens();
        expect(stopped).toBeGreaterThan(0);

        await resetAi(handle);
        await h.setAi(fakeAiSettings(primary));
        h.fake.on({ providerId: primary }).reply({ error: 'bad_request' });
        await h.runtime
          .agent(h.ctx, 'fast', {}, [{ role: 'user', content: 'When is the meeting?' }])
          .catch(() => undefined);
        expect(await inputTokens()).toEqual([0]);
      });
    });

    describe('chat', () => {
      function chat(text: string, threadId: Id<'thr'> | null = invoked.threadId) {
        const pub = recorder();
        const start = startChat(
          h.ai.deps,
          requestContext(h),
          {
            messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text }] }],
            ...(threadId ? { threadId } : {}),
          },
          { publisher: { publish: pub.publish } },
        );
        return { ...start, pub };
      }

      async function drainResume() {
        const hub = createEventHub();
        const events: ServerEvent[] = [];
        const stop = hub.subscribe(h.identity.organizationId, (event) => void events.push(event), {
          userId: h.identity.userId,
        });
        const api = h.ai.deps.api();
        const runner = createJobRunner({
          db: handle.db,
          jobs: { [RUN_RESUME_JOB]: runResumeJob(h.ai.deps) },
          modules: api.modules,
          runCommand: api.runCommand,
          deriveCommandId: api.deriveCommandId,
          events: hub,
        });
        const ran = await runner.drain();
        stop();
        return { ran, events: events.filter((e): e is AiChatEvent => e.type === 'ai_chat') };
      }

      it('publishes deltas in order, before the answer is stored and before finish', async () => {
        const answer = 'The contract renewal is due on Thursday [m1]. Shall I draft a reply?';
        h.fake
          .on({ tier: 'standard' })
          .reply({ text: answer, stream: { chunkChars: 2, chunkDelayMs: 4 } });
        const atFirstDelta: { stored?: Promise<string[]> } = {};
        const pub = recorder();
        const { runId, done } = startChat(
          h.ai.deps,
          requestContext(h),
          {
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'When is it due?' }] }],
            threadId: invoked.threadId,
          },
          {
            publisher: {
              publish: (org, event) => {
                if (event.chunk.type === 'text-delta' && !atFirstDelta.stored) {
                  atFirstDelta.stored = runRow(event.runId).then(
                    (row) => row?.steps.map((s) => s.kind) ?? [],
                  );
                }
                pub.publish(org, event);
              },
            },
          },
        );
        await done;
        const chunks = pub.chunks();
        expect(pub.events.map((e) => e.seq)).toEqual(pub.events.map((_, i) => i));
        expect(chunks.map((c) => c.type)).toEqual([
          'start',
          'text-start',
          ...chunks.filter((c) => c.type === 'text-delta').map(() => 'text-delta'),
          'text-end',
          'data-citations',
          'finish',
        ]);
        expect(deltaText(chunks)).toBe(answer);
        const deltas = chunks.filter((c) => c.type === 'text-delta');
        // Streamed in several pieces, coalesced well below one event per provider delta.
        expect(deltas.length).toBeGreaterThan(2);
        expect(deltas.length).toBeLessThan(Math.ceil(answer.length / 2));
        expect(deltas.every((c) => c.id === `${runId}-t0`)).toBe(true);
        // The first delta left while the run had stored no answer yet.
        expect(await atFirstDelta.stored).not.toContain('output');
        const run = await runRow(runId);
        expect(run?.state).toBe('succeeded');
        expect(run?.steps.find((s) => s.kind === 'output')).toMatchObject({ text: answer });
      });

      it('logs one line per turn: time, model calls with their ms, and how it ended', async () => {
        h.fake
          .on({ tier: 'standard' })
          .replies(
            { text: 'Checking labels. ', toolCalls: [{ toolName: 'list_labels', input: {} }] },
            { text: 'You have no labels yet.', stream: { chunkChars: 3 } },
          );
        const lines: ChatRunLogLine[] = [];
        const pub = recorder();
        const { runId, done } = startChat(
          h.ai.deps,
          requestContext(h),
          {
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'Which labels?' }] }],
            threadId: invoked.threadId,
          },
          { publisher: { publish: pub.publish }, onRunLog: (line) => lines.push(line) },
        );
        await done;
        expect(lines).toHaveLength(1);
        const [line] = lines;
        expect(line).toMatchObject({
          runId,
          calls: 2,
          callOutcomes: ['ok', 'ok'],
          skillKey: 'ask',
          scope: null,
          outcome: 'finish',
        });
        expect(line!.models).toHaveLength(1);
        expect(line!.callMs).toHaveLength(2);
        expect(line!.callMs.every((ms) => ms >= 0)).toBe(true);
        expect(line!.ms).toBeGreaterThanOrEqual(line!.callMs[0]! + line!.callMs[1]!);
        expect(line!.firstChunkMs).not.toBeNull();
        expect(line!.firstChunkMs!).toBeLessThanOrEqual(line!.ms);
        expect(line!.inputTokens).toBeGreaterThan(0);
        // Timings and codes only: nothing of the conversation.
        expect(JSON.stringify(line)).not.toMatch(/labels/i);
      });

      it('logs a failed turn with its error code', async () => {
        h.fake.on({ tier: 'standard' }).reply({
          text: 'The renewal is due on Thursday',
          stream: { chunkChars: 5, failAfter: { chunks: 2, error: 'unreachable' } },
        });
        const lines: ChatRunLogLine[] = [];
        const pub = recorder();
        const { done } = startChat(
          h.ai.deps,
          requestContext(h),
          {
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'When?' }] }],
            threadId: invoked.threadId,
          },
          { publisher: { publish: pub.publish }, onRunLog: (line) => lines.push(line) },
        );
        await done;
        expect(lines).toEqual([
          expect.objectContaining({ outcome: 'stream_interrupted', calls: 1 }),
        ]);
        expect(lines[0]!.callOutcomes).toEqual(['error']);
      });

      it('streams each model step as its own text part', async () => {
        h.fake
          .on({ tier: 'standard' })
          .replies(
            { text: 'Checking labels. ', toolCalls: [{ toolName: 'list_labels', input: {} }] },
            { text: 'You have no labels yet.', stream: { chunkChars: 3 } },
          );
        const { runId, done, pub } = chat('Which labels do I have?');
        await done;
        const parts = pub
          .chunks()
          .filter((c) => c.type.startsWith('text-'))
          .map((c) =>
            c.type === 'text-delta' ? `${String(c.id)}:delta` : `${String(c.id)}:${c.type}`,
          );
        const t0 = `${runId}-t0`;
        const t1 = `${runId}-t1`;
        expect(parts[0]).toBe(`${t0}:text-start`);
        expect(parts.indexOf(`${t0}:text-end`)).toBeLessThan(parts.indexOf(`${t1}:text-start`));
        expect(parts.at(-1)).toBe(`${t1}:text-end`);
        expect(deltaText(pub.chunks())).toBe('Checking labels. You have no labels yet.');
      });

      it('fails the step on a provider error mid-stream: no fallback, no stored answer', async () => {
        h.fake.on({ tier: 'standard' }).reply({
          text: 'The renewal is due on Thursday and you should',
          stream: { chunkChars: 5, failAfter: { chunks: 4, error: 'unreachable' } },
        });
        h.fake.on({ providerId: backup }).always({ text: 'never' });
        const { runId, done, pub } = chat('When?');
        await done;
        const chunks = pub.chunks();
        expect(deltaText(chunks)).toBe('The renewal is due o');
        expect(chunks.map((c) => c.type).slice(-2)).toEqual(['text-end', 'error']);
        expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'stream_interrupted' });
        expect(chunks.some((c) => c.type === 'finish')).toBe(false);
        expect(h.fake.calls).toHaveLength(1);
        const run = await runRow(runId);
        expect(run).toMatchObject({ state: 'failed', error_code: 'stream_interrupted' });
        expect(run?.steps.map((s) => s.kind)).not.toContain('output');
        expect(run?.steps.map((s) => s.kind)).not.toContain('chat');
        // A dropped stream neither pauses AI nor marks the provider unreachable.
        expect(rows(await handle.db.execute(sql`select paused_reason from ai.ai_state`))).toEqual(
          [],
        );
        expect(
          rows<{ status: string }>(
            await handle.db.execute(sql`select status from ai.ai_providers`),
          ).map((r) => r.status),
        ).toEqual(['ok', 'ok']);
      });

      it('Stop (ai.run.cancel) aborts the streaming model call', async () => {
        const answer = 'x'.repeat(200);
        h.fake
          .on({ tier: 'standard' })
          .reply({ text: answer, stream: { chunkChars: 2, chunkDelayMs: 10 } });
        h.fake.on({ providerId: backup }).always({ text: 'never' });
        const pub = recorder();
        const cancel: { done?: Promise<unknown> } = {};
        // Deltas published by the time the cancel committed (its afterCommit aborts the call):
        // under load the commit can take several flush windows, so the bound is taken there.
        let deltasAtCancel = 0;
        const { runId, done } = startChat(
          h.ai.deps,
          requestContext(h),
          { messages: [{ role: 'user', parts: [{ type: 'text', text: 'Go' }] }] },
          {
            publisher: {
              publish: (org, event) => {
                pub.publish(org, event);
                if (event.chunk.type === 'text-delta' && !cancel.done) {
                  cancel.done = h.command('ai.run.cancel', { runId: event.runId }).then((r) => {
                    deltasAtCancel = pub.chunks().filter((c) => c.type === 'text-delta').length;
                    return r;
                  });
                }
              },
            },
          },
        );
        await done;
        expect(await cancel.done).toMatchObject({
          status: 'applied',
          result: { state: 'cancelled' },
        });
        const chunks = pub.chunks();
        expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'aborted' });
        // At most what was already held when the cancel committed; the model stopped early.
        expect(chunks.filter((c) => c.type === 'text-delta').length).toBeLessThanOrEqual(
          deltasAtCancel + 1,
        );
        expect(deltaText(chunks).length).toBeLessThan(answer.length);
        expect(h.fake.calls).toHaveLength(1);
        expect(await usage()).toEqual([{ model: 'fake-standard', outcome: 'error' }]);
        expect(await runRow(runId)).toMatchObject({ state: 'cancelled' });
      });

      it('stops before the next step when the run was cancelled elsewhere', async () => {
        h.fake
          .on({ tier: 'standard' })
          .replies(
            { text: 'Checking. ', toolCalls: [{ toolName: 'list_labels', input: {} }] },
            { text: 'never asked' },
          );
        const pub = recorder();
        let flipped = false;
        const { runId, done } = startChat(
          h.ai.deps,
          requestContext(h),
          { messages: [{ role: 'user', parts: [{ type: 'text', text: 'Labels?' }] }] },
          {
            publisher: {
              publish: (org, event): void | Promise<void> => {
                pub.publish(org, event);
                if (event.chunk.type === 'text-delta' && !flipped) {
                  flipped = true;
                  // Another process cancelled it: only the row changes, no in-process abort.
                  return handle.db
                    .execute(
                      sql`update ai.ai_runs set state = 'cancelled', error_code = 'cancelled_by_user' where id = ${event.runId}`,
                    )
                    .then(() => undefined);
                }
              },
            },
          },
        );
        await done;
        expect(pub.chunks().at(-1)).toEqual({ type: 'error', errorText: 'aborted' });
        expect(h.fake.calls).toHaveLength(1);
        expect(await runRow(runId)).toMatchObject({ state: 'cancelled' });
      });

      it('never asks the model again for a stored answer (a retry after a crash)', async () => {
        h.fake.on({ tier: 'standard' }).reply({ text: 'Thursday [m1].' });
        const runId = newId('run');
        const deltas: string[] = [];
        const first = await askAi(h.ai.deps, requestContext(h), {
          messages: [{ role: 'user', content: 'When?' }],
          threadId: invoked.threadId,
          runId,
          onTextDelta: (delta) => void deltas.push(delta),
        });
        expect(first.resumed).toBe(false);
        expect(deltas.join('')).toBe('Thursday [m1].');
        // The same run again (its job retried after the answer was stored): no model call.
        const again = await askAi(h.ai.deps, requestContext(h), {
          messages: [{ role: 'user', content: 'When?' }],
          threadId: invoked.threadId,
          runId,
          onTextDelta: () => {
            throw new Error('nothing streams for a stored answer');
          },
        });
        expect(again.resumed).toBe(true);
        expect(again.result.text).toBe('Thursday [m1].');
        expect(again.citations).toEqual(first.citations);
        expect(h.fake.calls).toHaveLength(1);
      });

      it('streams the continuation after an approval, and a retried resume does not ask again', async () => {
        h.fake.on({ tier: 'standard' }).replies(
          {
            text: 'I will archive this thread. ',
            toolCalls: [{ toolName: 'archive_thread', input: { threadIds: [invoked.threadId] } }],
          },
          {
            text: 'Archived. Anything else?',
            stream: { chunkChars: 2, chunkDelayMs: 15 },
          },
        );
        const { runId, done, pub } = chat('Archive this.');
        await done;
        const first = pub.chunks();
        expect(deltaText(first)).toBe('I will archive this thread. ');
        expect(first.map((c) => c.type).slice(-3)).toEqual(['text-end', 'data-approval', 'finish']);
        const [approval] = (first.find((c) => c.type === 'data-approval')!.data ?? []) as {
          callId: string;
        }[];
        const decided = await h.command('ai.run.decide', {
          runId,
          callId: approval!.callId,
          approve: true,
        });
        expect(decided).toMatchObject({ status: 'applied' });

        const { ran, events } = await drainResume();
        expect(ran).toBe(1);
        expect(events.every((e) => e.runId === runId && e.userId === h.identity.userId)).toBe(true);
        const base = CHAT_SEQ_PER_SEGMENT;
        expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => base + i));
        const chunks = events.map((e) => e.chunk);
        expect(chunks[0]).toEqual({
          type: 'start',
          messageId: `${runId}-r1`,
          messageMetadata: { attempt: expect.any(String) as string },
        });
        expect(chunks.at(-1)).toEqual({ type: 'finish' });
        expect(deltaText(chunks)).toBe('Archived. Anything else?');
        const deltas = chunks.filter((c) => c.type === 'text-delta');
        expect(deltas.length).toBeGreaterThan(1);
        expect(deltas.every((c) => c.id === `${runId}-r1-t0`)).toBe(true);
        expect((await runRow(runId))?.state).toBe('succeeded');

        // The job retried after its answer was stored: skipped, no model call.
        const calls = h.fake.calls.length;
        const retried = await resumeAskRun(
          h.ai.deps,
          { runId, organizationId: h.identity.organizationId, userId: h.identity.userId },
          { claimant: 'job:retry' },
        );
        expect(retried).toEqual({ status: 'skipped', why: 'not_running' });
        expect(h.fake.calls).toHaveLength(calls);
      });

      it('streams over POST /v1/ai/chat to the caller only', async () => {
        h.fake.on({ tier: 'standard' }).reply({
          text: 'Due Thursday, per the latest message [m1].',
          stream: { chunkChars: 3, chunkDelayMs: 4 },
        });
        const own: ServerEvent[] = [];
        const other: ServerEvent[] = [];
        const hub = h.app.cophrase.events;
        const stopOwn = hub.subscribe(h.identity.organizationId, (e) => own.push(e), {
          userId: h.identity.userId,
        });
        const stopOther = hub.subscribe(h.identity.organizationId, (e) => other.push(e), {
          userId: newId('usr'),
        });
        const response = await h.app.inject({
          method: 'POST',
          url: '/v1/ai/chat',
          payload: {
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'When?' }] }],
            threadId: invoked.threadId,
          },
        });
        expect(response.statusCode).toBe(200);
        const chat = () => own.filter((e): e is AiChatEvent => e.type === 'ai_chat');
        await vi.waitFor(() => expect(chat().at(-1)?.chunk).toEqual({ type: 'finish' }));
        stopOwn();
        stopOther();
        const chunks = chat().map((e) => e.chunk);
        expect(chunks.filter((c) => c.type === 'text-delta').length).toBeGreaterThan(1);
        expect(deltaText(chunks)).toBe('Due Thursday, per the latest message [m1].');
        expect(other.filter((e) => e.type === 'ai_chat')).toEqual([]);
      });

      it('records the device zone a chat turn sends when the person has none, never replacing one', async () => {
        h.fake.on({ tier: 'standard' }).reply({ text: 'Noted.' });
        await h.setTimeZone(null);
        const ask = (timeZone: string) =>
          h.app.inject({
            method: 'POST',
            url: '/v1/ai/chat',
            payload: {
              messages: [{ role: 'user', parts: [{ type: 'text', text: 'When?' }] }],
              threadId: invoked.threadId,
              timeZone,
            },
          });
        expect((await ask('Not/AZone')).statusCode).toBe(200);
        expect((await loadAiSettings(h.handle.db, h.ctx)).timeZone).toBe(systemTimeZone());
        expect((await ask('America/Denver')).statusCode).toBe(200);
        expect((await loadAiSettings(h.handle.db, h.ctx)).timeZone).toBe('America/Denver');
        // Clients see the new value in the feed.
        const feed = rows<{ data: { value: { timeZone: string } } }>(
          await h.handle.db.execute(
            sql`select data from changes where entity = 'user_setting' and entity_id = 'general' order by seq desc limit 1`,
          ),
        );
        expect(feed[0]?.data.value.timeZone).toBe('America/Denver');
        expect((await ask('Asia/Tokyo')).statusCode).toBe(200);
        expect((await loadAiSettings(h.handle.db, h.ctx)).timeZone).toBe('America/Denver');
      });
    });
  });
}
