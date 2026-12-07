// SPDX-License-Identifier: AGPL-3.0-only

import type { ServerEvent, TransportRequest } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from './api.ts';
import { isConnectionAware } from './connection.ts';
import { ApiClientError } from './errors.ts';
import { createHttpTransport } from './http-transport.ts';
import {
  MessagePortTransport,
  PORT_PROTOCOL_VERSION,
  type PortMessage,
} from './message-port-transport.ts';
import { FakeServer } from './testing/fake-server.ts';

class FakeEventSource extends EventTarget {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  readonly url: string;
  readonly withCredentials: boolean;
  constructor(url: string, init?: { withCredentials?: boolean }) {
    super();
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    FakeEventSource.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  send(data: unknown, type = 'message') {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
  close() {
    this.readyState = 2;
  }
}

describe('createHttpTransport', () => {
  it('sends JSON with credentials and parses responses', async () => {
    const fetch = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const transport = createHttpTransport('http://api.test/', {
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const response = await transport.request({
      method: 'POST',
      path: '/v1/commands',
      body: { a: 1 },
    });
    expect(response).toMatchObject({ status: 201, body: { ok: true } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://api.test/v1/commands');
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', body: '{"a":1}' });
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });

  it('sends byte bodies (upload parts) as application/octet-stream', async () => {
    const fetch = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(
        new Response(JSON.stringify({ part: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const transport = createHttpTransport('http://api.test', {
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const bytes = new Uint8Array([1, 2, 3]);
    const response = await transport.request({
      method: 'PUT',
      path: '/v1/uploads/upl_x/parts/0',
      body: bytes,
    });
    expect(response).toMatchObject({ status: 200, body: { part: 0 } });
    const [, init] = fetch.mock.calls[0]!;
    expect(init.body).toBe(bytes);
    expect((init.headers as Record<string, string>)['content-type']).toBe(
      'application/octet-stream',
    );
  });

  it('turns network failures into TransportError', async () => {
    const transport = createHttpTransport('http://api.test', {
      fetch: (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch,
    });
    await expect(
      transport.request({ method: 'GET', path: '/v1/capabilities' }),
    ).rejects.toMatchObject({
      name: 'TransportError',
    });
  });

  it('shares one EventSource on /v1/events and parses named and unnamed events', () => {
    FakeEventSource.instances = [];
    const transport = createHttpTransport('http://api.test', {
      EventSource: FakeEventSource as unknown as typeof EventSource,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const a: ServerEvent[] = [];
    const b: ServerEvent[] = [];
    const states: string[] = [];
    transport.onConnection((s) => states.push(s));
    const unA = transport.subscribe((e) => a.push(e));
    const unB = transport.subscribe((e) => b.push(e));
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toBe('http://api.test/v1/events');
    expect(es.withCredentials).toBe(true);
    es.open();
    es.send({ type: 'changes', seq: '4' });
    es.send({ type: 'capabilities' }, 'capabilities');
    es.send({ type: 'from_the_future' });
    expect(a).toEqual([{ type: 'changes', seq: '4' }, { type: 'capabilities' }]);
    expect(b).toHaveLength(2);
    unA();
    unB();
    expect(es.readyState).toBe(2);
    expect(states).toEqual(['open', 'closed']);
  });

  it('accepts named events of a registered name, from the option or later', () => {
    FakeEventSource.instances = [];
    const transport = createHttpTransport('http://api.test', {
      EventSource: FakeEventSource as unknown as typeof EventSource,
      fetch: vi.fn() as unknown as typeof fetch,
      eventNames: ['notes_ping'],
    });
    const seen: ServerEvent[] = [];
    const unsubscribe = transport.subscribe((e) => seen.push(e));
    const es = FakeEventSource.instances[0]!;
    es.send({ type: 'capabilities' }, 'notes_ping');
    es.send({ type: 'capabilities' }, 'notes_pong');
    expect(seen).toHaveLength(1);

    const stop = transport.registerEventName('notes_pong');
    es.send({ type: 'capabilities' }, 'notes_pong');
    expect(seen).toHaveLength(2);
    stop();
    es.send({ type: 'capabilities' }, 'notes_pong');
    expect(seen).toHaveLength(2);
    unsubscribe();
  });

  it('delivers an event a module adds (a dotted type) and drops a malformed one', () => {
    FakeEventSource.instances = [];
    const transport = createHttpTransport('http://api.test', {
      EventSource: FakeEventSource as unknown as typeof EventSource,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const seen: ServerEvent[] = [];
    const unsubscribe = transport.subscribe((e) => seen.push(e));
    const es = FakeEventSource.instances[0]!;
    const stop = transport.registerEventName('boards.moved');
    es.send({ type: 'boards.moved', boardId: 'b1' }, 'boards.moved');
    es.send({ type: 'boards.moved', boardId: 'b2' });
    es.send({ type: 'Boards Moved' });
    es.send({ type: 'boards_moved' });
    expect(seen).toEqual([
      { type: 'boards.moved', boardId: 'b1' },
      { type: 'boards.moved', boardId: 'b2' },
    ]);
    stop();
    unsubscribe();
  });

  it('times out stalled requests with a TransportError', async () => {
    const transport = createHttpTransport('http://api.test', {
      fetch: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
      timeoutMs: 20,
    });
    await expect(transport.request({ method: 'GET', path: '/v1/changes' })).rejects.toThrow(
      /timed out/,
    );
  });

  it('builds absolute blob URLs', () => {
    const transport = createHttpTransport('http://localhost:4400/');
    expect(transport.blobUrl('/v1/demo/blobs/blb_1')).toBe(
      'http://localhost:4400/v1/demo/blobs/blb_1',
    );
  });
});

describe('MessagePortTransport', () => {
  function connect() {
    const requests = new MessageChannel();
    const events = new MessageChannel();
    const server = new FakeServer();
    // Server side of the protocol.
    const respond = async (message: PortMessage) => {
      if (message.kind !== 'request') return;
      try {
        const response = await server.handle(message.request);
        requests.port2.postMessage({
          v: PORT_PROTOCOL_VERSION,
          kind: 'response',
          id: message.id,
          response,
        });
      } catch (error) {
        requests.port2.postMessage({
          v: PORT_PROTOCOL_VERSION,
          kind: 'error',
          id: message.id,
          error: { message: String(error) },
        });
      }
    };
    requests.port2.addEventListener(
      'message',
      (event: MessageEvent<PortMessage>) => void respond(event.data),
    );
    requests.port2.start();
    server
      .transport()
      .subscribe((event) =>
        events.port2.postMessage({ v: PORT_PROTOCOL_VERSION, kind: 'event', event }),
      );
    const transport = new MessagePortTransport({
      requests: requests.port1,
      events: events.port1,
      timeoutMs: 1000,
    });
    const close = () => {
      transport.close();
      requests.port1.close();
      events.port1.close();
    };
    return { transport, server, close, events };
  }

  it('correlates concurrent requests and responses', async () => {
    const { transport, server, close } = connect();
    server.seedNote('x');
    const [caps, snap] = await Promise.all([
      transport.request({ method: 'GET', path: '/v1/capabilities' }),
      transport.request({
        method: 'GET',
        path: `/v1/snapshot?entity=demo_note&scopeType=organization&scopeId=${server.organizationId}`,
      }),
    ]);
    expect(caps.body).toMatchObject({ apiVersion: 1 });
    expect((snap.body as { rows: unknown[] }).rows).toHaveLength(1);
    close();
  });

  it('delivers server events from the event port', async () => {
    const { transport, server, close } = connect();
    const received: ServerEvent[] = [];
    transport.subscribe((e) => received.push(e));
    await server.externalCommand('demo_note.create', { id: newId('dmn'), text: 'hi' });
    await vi.waitFor(() => expect(received).toEqual([{ type: 'changes', seq: '1' }]));
    close();
  });

  it('delivers an event a module adds from the event port', async () => {
    const { transport, events, close } = connect();
    const received: ServerEvent[] = [];
    transport.subscribe((e) => received.push(e));
    events.port2.postMessage({
      v: PORT_PROTOCOL_VERSION,
      kind: 'event',
      event: { type: 'boards.moved', boardId: 'b1' },
    });
    events.port2.postMessage({ v: PORT_PROTOCOL_VERSION, kind: 'event', event: { type: 'nope' } });
    await vi.waitFor(() => expect(received).toEqual([{ type: 'boards.moved', boardId: 'b1' }]));
    close();
  });

  it("reports the server's event channel opening and closing", async () => {
    const { transport, close, events } = connect();
    expect(isConnectionAware(transport)).toBe(true);
    const states: string[] = [];
    transport.onConnection((state) => states.push(state));
    for (const state of ['closed', 'open', 'bogus']) {
      events.port2.postMessage({ v: PORT_PROTOCOL_VERSION, kind: 'connection', state });
    }
    await vi.waitFor(() => expect(states).toEqual(['closed', 'open']));
    close();
  });

  it('rejects dispatch errors and timeouts', async () => {
    const { transport, server, close } = connect();
    server.setOffline(true);
    await expect(
      transport.request({ method: 'GET', path: '/v1/capabilities' }),
    ).rejects.toMatchObject({
      name: 'TransportError',
    });
    close();

    const silent = new MessageChannel();
    const t = new MessagePortTransport({ requests: silent.port1, timeoutMs: 20 });
    await expect(t.request({ method: 'GET', path: '/v1/capabilities' })).rejects.toThrow(
      /timed out/,
    );
    t.close();
    silent.port1.close();
  });

  it('rejects pending and later requests when the port closes', async () => {
    const channel = new MessageChannel();
    const t = new MessagePortTransport({ requests: channel.port1, timeoutMs: 0 });
    const pending = t.request({ method: 'GET', path: '/v1/capabilities' });
    channel.port2.close();
    await expect(pending).rejects.toThrow('Server connection closed');
    await expect(t.request({ method: 'GET', path: '/v1/session' })).rejects.toThrow(
      'Transport is closed',
    );
    t.close();
  });

  it('prefixes request ids with a per-instance random token', () => {
    const ids: string[] = [];
    const port = {
      postMessage: (m: unknown) => ids.push((m as { id: string }).id),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const a = new MessagePortTransport({ requests: port, timeoutMs: 0 });
    const b = new MessagePortTransport({ requests: port, timeoutMs: 0 });
    void a.request({ method: 'GET', path: '/v1/capabilities' }).catch(() => {});
    void b.request({ method: 'GET', path: '/v1/capabilities' }).catch(() => {});
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toMatch(/^[a-z0-9]+-1$/);
    a.close();
    b.close();
  });

  it('maps blob paths to the custom scheme', () => {
    const channel = new MessageChannel();
    const t = new MessagePortTransport({ requests: channel.port1 });
    expect(t.blobUrl('/v1/demo/blobs/blb_1')).toBe('cophrase://demo/blobs/blb_1');
    t.close();
    channel.port1.close();
  });
});

describe('createApiClient', () => {
  it('parses responses with the contract schemas', async () => {
    const server = new FakeServer();
    const api = createApiClient(server.transport());
    const caps = await api.capabilities.get();
    expect(caps.capabilities.demoNotes?.version).toBe(1);
    const session = await api.session.get();
    expect(session.organization.id).toBe(server.organizationId);
    expect(session.scopes).toContainEqual({ type: 'organization', id: server.organizationId });
    const applied = await api.commands.send({
      type: 'demo_note.create',
      payload: { id: newId('dmn'), text: 'a' },
    });
    expect(applied).toMatchObject({ status: 'applied', seq: '1' });
    const changes = await api.changes.read({ cursor: '0' });
    expect(changes.changes).toHaveLength(1);
  });

  it('returns rejections as verdicts and throws typed errors for error bodies', async () => {
    const server = new FakeServer();
    const api = createApiClient(server.transport());
    server.rejectNextCommand('conflict', 'nope');
    const rejected = await api.commands.send({ type: 'demo_note.create', payload: {} });
    expect(rejected).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });

    server.prune('0');
    server.seedNote('x');
    server.prune();
    const error = await api.changes.read({ cursor: '0' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 410, code: 'cursor_expired' });
  });

  it('flags malformed responses and network failures', async () => {
    const request = vi.fn((r: TransportRequest) =>
      Promise.resolve({ status: 200, headers: {}, body: { nope: r.path } }),
    );
    const api = createApiClient({ request, subscribe: () => () => {}, blobUrl: (p) => p });
    await expect(api.capabilities.get()).rejects.toMatchObject({ code: 'invalid_response' });

    const offline = createApiClient({
      request: () => Promise.reject(new Error('down')),
      subscribe: () => () => {},
      blobUrl: (p) => p,
    });
    await expect(
      offline.snapshot.read({ entity: 'demo_note', scopeType: 'organization', scopeId: 'x' }),
    ).rejects.toMatchObject({
      code: 'network',
      status: 0,
    });
  });
});
