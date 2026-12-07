// SPDX-License-Identifier: AGPL-3.0-only

// The shared request gate on the Graph client: requests in flight per mailbox stay within the
// gate (four by default for Graph, mail and calendar together), JSON batches count their
// sub-requests, and a concurrency refusal narrows the gate.
import { describe, expect, it } from 'vitest';
import { GRAPH_GATE_OPTIONS, RequestGate } from '../gate.ts';
import { RequestGate as RootRequestGate } from '../index.ts';
import { GraphClient } from './client.ts';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A fetch whose responses wait until released; records the most requests in flight. */
function heldFetch() {
  let inFlight = 0;
  const state = { max: 0, started: 0, pending: [] as Array<() => void> };
  const fetch: typeof globalThis.fetch = (_input, init) => {
    inFlight += 1;
    state.started += 1;
    state.max = Math.max(state.max, inFlight);
    return new Promise<Response>((resolve) => {
      state.pending.push(() => {
        inFlight -= 1;
        const body =
          init?.method === 'POST'
            ? {
                responses: (
                  JSON.parse(init.body as string) as { requests: Array<{ id: string }> }
                ).requests.map((r) => ({
                  id: r.id,
                  status: 200,
                  body: {},
                })),
              }
            : { ok: true };
        resolve(new Response(JSON.stringify(body), { status: 200 }));
      });
    });
  };
  const releaseAll = async () => {
    while (state.pending.length > 0) {
      for (const release of state.pending.splice(0)) release();
      await flush();
    }
  };
  return { fetch, state, releaseAll };
}

function client(fetch: typeof globalThis.fetch, gate?: RequestGate) {
  return new GraphClient({
    getAccessToken: () => Promise.resolve('token'),
    fetch,
    baseUrl: 'https://graph.example.test/v1.0',
    maxRetries: 2,
    maxRetryWaitMs: 10,
    sleep: () => Promise.resolve(),
    ...(gate ? { gate } : {}),
  });
}

describe('shared request gate module', () => {
  it('is one class from src/gate.ts and the package root', () => {
    expect(RootRequestGate).toBe(RequestGate);
    const gate = new RequestGate(GRAPH_GATE_OPTIONS);
    expect(gate.maxInFlight).toBe(4);
    expect(gate.maxReads).toBe(3);
  });
});

describe('Graph client with a gate', () => {
  it('keeps requests in flight within the gate, reads and writes together', async () => {
    const held = heldFetch();
    const gate = new RequestGate(GRAPH_GATE_OPTIONS);
    const graph = client(held.fetch, gate);
    const calls = [
      ...Array.from({ length: 6 }, (_, i) => graph.json(`/me/messages/${i}`)),
      ...Array.from({ length: 3 }, (_, i) =>
        graph.request(`/me/messages/w${i}`, { method: 'PATCH', body: '{}' }),
      ),
    ];
    await flush();
    // Three reads (one slot kept for writes) plus one write.
    expect(held.state.started).toBe(4);
    expect(gate.inFlight).toEqual({ reads: 3, writes: 1, sends: 0 });
    await held.releaseAll();
    await Promise.all(calls);
    expect(held.state.max).toBeLessThanOrEqual(4);
    expect(held.state.started).toBe(9);
    expect(gate.inFlight).toEqual({ reads: 0, writes: 0, sends: 0 });
  });

  it('counts a JSON batch by its sub-requests, capped at the gate', async () => {
    const held = heldFetch();
    const gate = new RequestGate(GRAPH_GATE_OPTIONS);
    const graph = client(held.fetch, gate);
    const batch = graph.batchGet(['/me/messages/a', '/me/messages/b']);
    await flush();
    expect(gate.inFlight.reads).toBe(2);
    const writes = graph.batch(
      [
        { method: 'PATCH', url: '/me/messages/a', body: {} },
        { method: 'GET', url: '/me/messages/b' },
      ],
      { onExhausted: 'return' },
    );
    await flush();
    expect(gate.inFlight.writes).toBe(2);
    await held.releaseAll();
    await Promise.all([batch, writes]);
    expect(gate.inFlight).toEqual({ reads: 0, writes: 0, sends: 0 });
  });

  it('frees the slot when the request fails', async () => {
    const gate = new RequestGate(GRAPH_GATE_OPTIONS);
    const graph = client(() => Promise.reject(new TypeError('offline')), gate);
    await expect(graph.json('/me/messages/x')).rejects.toMatchObject({ code: 'network' });
    expect(gate.inFlight).toEqual({ reads: 0, writes: 0, sends: 0 });
  });

  it('narrows the gate on a concurrency refusal (code or message), not on a rate throttle', async () => {
    let error: { code: string; message?: string } = {
      code: 'ApplicationThrottled',
      message: 'Application is over its MailboxConcurrency limit.',
    };
    const refused = () =>
      Promise.resolve(
        new Response(JSON.stringify({ error }), { status: 429, headers: { 'retry-after': '0' } }),
      );
    // Outlook's usual form: code ApplicationThrottled, the limit named in the message.
    let gate = new RequestGate(GRAPH_GATE_OPTIONS);
    await expect(client(refused, gate).json('/me/messages/x')).rejects.toMatchObject({
      code: 'rate_limited',
      refusal: { status: 429, reason: 'ApplicationThrottled', throttle: 'concurrency' },
    });
    expect(gate.refusals).toBeGreaterThan(0);
    // The limit named in the code.
    error = { code: 'MailboxConcurrency' };
    gate = new RequestGate(GRAPH_GATE_OPTIONS);
    await expect(client(refused, gate).json('/me/messages/x')).rejects.toMatchObject({
      refusal: { throttle: 'concurrency' },
    });
    expect(gate.refusals).toBeGreaterThan(0);
    // A rate throttle: no refusal kind, the gate untouched.
    error = { code: 'ApplicationThrottled', message: 'Too many requests.' };
    gate = new RequestGate(GRAPH_GATE_OPTIONS);
    const rate = await client(refused, gate)
      .json('/me/messages/y')
      .catch((e: unknown) => e);
    expect(rate).toMatchObject({ code: 'rate_limited' });
    expect((rate as { refusal?: unknown }).refusal).toBeUndefined();
    expect(gate.refusals).toBe(0);
  });

  it('narrows the gate on concurrency refusals inside a JSON batch', async () => {
    const gate = new RequestGate(GRAPH_GATE_OPTIONS);
    const fetch: typeof globalThis.fetch = (_input, init) => {
      const { requests } = JSON.parse(init!.body as string) as { requests: Array<{ id: string }> };
      return Promise.resolve(
        new Response(
          JSON.stringify({
            responses: requests.map((r) => ({
              id: r.id,
              status: 429,
              headers: { 'Retry-After': '0' },
              body: {
                error: {
                  code: 'ApplicationThrottled',
                  message: 'Application is over its MailboxConcurrency limit.',
                },
              },
            })),
          }),
          { status: 200 },
        ),
      );
    };
    await expect(
      client(fetch, gate).batchGet(['/me/messages/a', '/me/messages/b']),
    ).rejects.toMatchObject({ code: 'rate_limited', refusal: { throttle: 'concurrency' } });
    expect(gate.refusals).toBeGreaterThan(0);
  });

  it('works without a gate as before', async () => {
    const held = heldFetch();
    const graph = client(held.fetch);
    const calls = Array.from({ length: 6 }, (_, i) => graph.json(`/me/messages/${i}`));
    await flush();
    expect(held.state.started).toBe(6);
    await held.releaseAll();
    await Promise.all(calls);
  });
});
