// SPDX-License-Identifier: AGPL-3.0-only

// Embedded deployment: requests through inject(), events from the hub, no socket at all.
import { DEMO_COMMANDS, type ServerEvent } from '@cophrase/contracts';
import { createTestPglite } from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootServer, moduleMigrations, type BootedServer } from '../src/boot.ts';
import { createInProcessDispatcher, type InProcessDispatcher } from '../src/dispatcher.ts';
import { DEMO_MODULES, testConfig } from './helpers.ts';

describe('in-process dispatcher (embedded)', () => {
  let server: BootedServer;
  let dispatcher: InProcessDispatcher;

  beforeAll(async () => {
    const database = await createTestPglite({ migrate: false });
    server = await bootServer({
      config: testConfig(),
      deployment: 'embedded',
      modules: DEMO_MODULES,
      database,
      jobRunner: false,
    });
    dispatcher = createInProcessDispatcher(server.app);
  });
  afterAll(async () => {
    await server?.close();
    await server?.database.close();
  });

  it('serves blob routes as raw bytes and nothing else', async () => {
    const png = await dispatcher.blob({ method: 'GET', path: '/v1/demo/blobs/abc' });
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(Array.from(png.body.subarray(1, 4), (byte) => String.fromCharCode(byte)).join('')).toBe(
      'PNG',
    );
    expect(png.body.buffer.byteLength).toBe(png.body.byteLength);

    const head = await dispatcher.blob({ method: 'HEAD', path: '/v1/demo/blobs/abc' });
    expect(head.status).toBe(200);

    // Non-blob routes are refused before their handlers run, whatever the path spelling.
    for (const path of ['/v1/session', '/v1/capabilities', '/v1/changes?cursor=0', '/v1/x']) {
      const response = await dispatcher.blob({ method: 'GET', path });
      expect(response.status, path).toBe(404);
    }
    // Ordinary requests are unaffected.
    expect((await dispatcher.request({ method: 'GET', path: '/v1/session' })).status).toBe(200);
  });

  it('aborts a blob request with its signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      dispatcher.blob({ method: 'GET', path: '/v1/demo/blobs/abc', signal: controller.signal }),
    ).rejects.toThrow();
  });

  it('opens no listening socket', () => {
    expect(server.address).toBeUndefined();
    expect(server.app.server.listening).toBe(false);
    expect(server.localIdentity?.organizationId).toMatch(/^org_/);
  });

  it('dispatches requests and delivers change events to subscribers', async () => {
    const capabilities = await dispatcher.request({ method: 'GET', path: '/v1/capabilities' });
    expect(capabilities).toMatchObject({
      status: 200,
      body: { deployment: 'embedded', capabilities: { demoNotes: { version: 1 } } },
    });
    const session = await dispatcher.request({ method: 'GET', path: '/v1/session' });
    expect(session.body).toMatchObject({
      organization: { id: server.localIdentity!.organizationId },
      scopes: [
        { type: 'user', id: server.localIdentity!.userId },
        { type: 'organization', id: server.localIdentity!.organizationId },
      ],
    });

    const events: ServerEvent[] = [];
    const unsubscribe = dispatcher.subscribe((event) => events.push(event));
    const created = await dispatcher.request({
      method: 'POST',
      path: '/v1/commands',
      body: {
        id: newId('cmd'),
        type: DEMO_COMMANDS.create,
        payload: { id: newId('dmn'), text: 'hi' },
      },
    });
    expect(created.status).toBe(200);
    const seq = (created.body as { seq: string }).seq;
    await vi.waitFor(() => expect(events).toEqual([{ type: 'changes', seq }]), { timeout: 2000 });
    unsubscribe();

    const changes = await dispatcher.request({ method: 'GET', path: '/v1/changes?cursor=0' });
    expect((changes.body as { changes: unknown[] }).changes).toHaveLength(1);
    const error = await dispatcher.request({ method: 'GET', path: '/v1/changes?cursor=x' });
    expect(error).toMatchObject({ status: 400, body: { code: 'bad_request' } });
  });

  it('returns blobs as bytes and refuses the SSE route', async () => {
    const blob = await dispatcher.request({ method: 'GET', path: '/v1/demo/blobs/abc' });
    expect(blob.status).toBe(200);
    expect(blob.headers['content-type']).toBe('image/png');
    expect(blob.body).toBeInstanceOf(Uint8Array);
    expect((blob.body as Uint8Array).length).toBeGreaterThan(50);
    // Its own buffer, not a view into a shared pool: safe to post or transfer.
    const bytes = blob.body as Uint8Array;
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    // Embedded deployment registers no SSE route at all.
    const events = await server.app.inject({ method: 'GET', url: '/v1/events' });
    expect(events.statusCode).toBe(404);
    const sse = await dispatcher.request({ method: 'GET', path: '/v1/events' });
    expect(sse.status).toBe(400);
  });

  it('migrated the module schemas at boot', () => {
    expect(moduleMigrations(DEMO_MODULES).map((m) => m.id)).toEqual(['notes-demo', 'tags-demo']);
  });
});
