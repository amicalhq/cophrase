// SPDX-License-Identifier: AGPL-3.0-only

import { DEMO_COMMANDS, ServerEvent } from '@cophrase/contracts';
import { type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { moduleMigrations } from '../src/boot.ts';
import { createEventHub, createLocalEventFanout } from '../src/events.ts';
import { createServer } from '../src/server.ts';
import { localServerIdentity } from '../src/identity.ts';
import { DEMO_MODULES, sendCommand, testConfig } from './helpers.ts';

describe('event hub', () => {
  it('debounces changes into one event with the highest seq', () => {
    vi.useFakeTimers();
    try {
      const hub = createEventHub({ debounceMs: 100 });
      const org = newId('org');
      const other = newId('org');
      const received: unknown[] = [];
      const otherReceived: unknown[] = [];
      const unsubscribe = hub.subscribe(org, (event) => received.push(event));
      hub.subscribe(other, (event) => otherReceived.push(event));
      hub.notifyChanges(org, '5');
      hub.notifyChanges(org, '9');
      hub.notifyChanges(org, '7');
      vi.advanceTimersByTime(99);
      expect(received).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(received).toEqual([{ type: 'changes', seq: '9' }]);
      expect(otherReceived).toEqual([]);
      hub.notifyChanges(org, '10');
      vi.advanceTimersByTime(100);
      expect(received).toHaveLength(2);
      unsubscribe();
      hub.notifyChanges(org, '11');
      vi.advanceTimersByTime(100);
      expect(received).toHaveLength(2);
      hub.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('event hub after a fan-out gap', () => {
  it('tells each organization with subscribers here to pull from its latest seq', async () => {
    const local = createLocalEventFanout();
    let gap: (() => void) | undefined;
    const fanout = {
      ...local,
      onGap(listener: () => void) {
        gap = listener;
        return () => (gap = undefined);
      },
    };
    const org = newId('org');
    const quiet = newId('org');
    const failing = newId('org');
    const errors: unknown[] = [];
    const hub = createEventHub({
      fanout,
      latestSeq: (organizationId) =>
        organizationId === failing
          ? Promise.reject(new Error('database away'))
          : Promise.resolve(organizationId === org ? '12' : '0'),
      onGapError: (error) => errors.push(error),
    });
    const received: unknown[] = [];
    const user = newId('usr');
    hub.subscribe(org, (event) => received.push(event), { userId: user });
    hub.subscribe(failing, () => {});
    gap!();
    await vi.waitFor(() => expect(received).toEqual([{ type: 'changes', seq: '12' }]));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(hub.listenerCount(quiet)).toBe(0);
    hub.close();
    expect(gap).toBeUndefined();
  });
});

interface SseReader {
  events: ServerEvent[];
  comments: string[];
  close: () => void;
  headers: Headers;
}

async function openSse(url: string, headers: Record<string, string> = {}): Promise<SseReader> {
  const abort = new AbortController();
  const response = await fetch(url, { headers, signal: abort.signal });
  expect(response.status).toBe(200);
  const reader: SseReader = {
    events: [],
    comments: [],
    close: () => abort.abort(),
    headers: response.headers,
  };
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      for await (const chunk of response.body!) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let index: number;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) {
              reader.events.push(ServerEvent.parse(JSON.parse(line.slice(6))));
            } else if (line.startsWith(':')) reader.comments.push(line);
          }
        }
      }
    } catch {
      // aborted
    }
  })();
  return reader;
}

describe('SSE events over HTTP (remote, local identity)', () => {
  let handle: DatabaseHandle;
  let app: FastifyInstance;
  let base: string;

  beforeAll(async () => {
    handle = await createTestPglite({ modules: moduleMigrations(DEMO_MODULES) });
    app = await createServer({
      config: testConfig(),
      network: { allowedOrigins: ['http://app.test'] },
      db: handle.db,
      modules: DEMO_MODULES,
      deployment: 'remote',
      localIdentityPolicy: { allowed: true },
      serverIdentity: localServerIdentity(
        'remote',
        { allowed: true },
        await ensureLocalIdentity(handle.db),
      ),
      heartbeatMs: 50,
    });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterAll(async () => {
    await app?.close();
    await handle?.close();
  });

  it('emits one debounced changes event for a burst of commands, plus heartbeats', async () => {
    const sse = await openSse(`${base}/v1/events`, { origin: 'http://app.test' });
    try {
      expect(sse.headers.get('content-type')).toContain('text/event-stream');
      expect(sse.headers.get('access-control-allow-origin')).toBe('http://app.test');
      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          sendCommand(app, DEMO_COMMANDS.create, { id: newId('dmn'), text: `n${i}` }),
        ),
      );
      const seqs = responses.map((r) => (r.body.status === 'applied' ? BigInt(r.body.seq!) : 0n));
      const highest = seqs.reduce((a, b) => (a > b ? a : b)).toString();
      await vi.waitFor(
        () => {
          expect(sse.events.at(-1)).toMatchObject({ type: 'changes', seq: highest });
        },
        { timeout: 2000, interval: 20 },
      );
      expect(sse.events.length).toBeLessThan(5);
      await vi.waitFor(() => expect(sse.comments).toContain(': heartbeat'), { timeout: 2000 });
    } finally {
      sse.close();
    }
  });

  it('allows credentialed CORS only for trusted origins', async () => {
    const preflight = await fetch(`${base}/v1/commands`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://app.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://app.test');
    expect(preflight.headers.get('access-control-max-age')).toBe('600');
    // A browser client on another origin reads a download's file name and a refusal's retry time.
    const trusted = await fetch(`${base}/v1/capabilities`, {
      headers: { origin: 'http://app.test' },
    });
    expect(trusted.headers.get('access-control-allow-origin')).toBe('http://app.test');
    expect(trusted.headers.get('access-control-expose-headers')).toBe(
      'Content-Disposition, Retry-After',
    );
    const untrusted = await fetch(`${base}/v1/capabilities`, {
      headers: { origin: 'http://evil.test' },
    });
    expect(untrusted.headers.get('access-control-allow-origin')).toBeNull();
    const capabilities = (await untrusted.json()) as { deployment: string };
    expect(capabilities.deployment).toBe('remote');
  });
});

describe('SSE stream lifecycle', () => {
  const start = async () => {
    const handle = await createTestPglite({ modules: moduleMigrations(DEMO_MODULES) });
    const identity = await ensureLocalIdentity(handle.db);
    const app = await createServer({
      config: testConfig(),
      db: handle.db,
      modules: DEMO_MODULES,
      deployment: 'remote',
      localIdentityPolicy: { allowed: true },
      serverIdentity: localServerIdentity('remote', { allowed: true }, identity),
      heartbeatMs: 20,
    });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    return { handle, identity, app, base };
  };

  it('removes the hub listener and heartbeat when the client disconnects', async () => {
    const { handle, identity, app, base } = await start();
    try {
      const sse = await openSse(`${base}/v1/events`);
      await vi.waitFor(() =>
        expect(app.cophrase.events.listenerCount(identity.organizationId)).toBe(1),
      );
      await vi.waitFor(() => expect(sse.comments).toContain(': heartbeat'));
      sse.close();
      await vi.waitFor(() =>
        expect(app.cophrase.events.listenerCount(identity.organizationId)).toBe(0),
      );
      const heartbeats = sse.comments.length;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(sse.comments.length).toBe(heartbeats);
    } finally {
      await app.close();
      await handle.close();
    }
  });

  it('closes open streams on shutdown without writing after end', async () => {
    const { handle, identity, app, base } = await start();
    try {
      await openSse(`${base}/v1/events`);
      await openSse(`${base}/v1/events`);
      await vi.waitFor(() =>
        expect(app.cophrase.events.listenerCount(identity.organizationId)).toBe(2),
      );
      const closing = app.close();
      // Events and heartbeats arriving while the server closes must not throw.
      app.cophrase.events.publish(identity.organizationId, { type: 'changes', seq: '1' });
      app.cophrase.events.notifyChanges(identity.organizationId, '2');
      await closing;
      expect(app.cophrase.events.listenerCount(identity.organizationId)).toBe(0);
      app.cophrase.events.publish(identity.organizationId, { type: 'changes', seq: '3' });
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      await handle.close();
    }
  });
});
