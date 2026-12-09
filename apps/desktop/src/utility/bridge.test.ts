// SPDX-License-Identifier: AGPL-3.0-only

import { PORT_PROTOCOL_VERSION } from '@cophrase/client';
import { loadServerConfig } from '@cophrase/config';
import type { ServerEvent } from '@cophrase/contracts';
import { createTestPglite } from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import { bootServer, createInProcessDispatcher } from '@cophrase/server';
import { describe, expect, it } from 'vitest';
import type { InternalPort } from '../shared/ports.ts';
import { bridgeClient, ownBytes } from './bridge.ts';

describe('ownBytes', () => {
  it('copies a view into an exact-size buffer so structured clone sends only the view', () => {
    const pool = new Uint8Array(8192).fill(7);
    const view = pool.subarray(100, 104);
    const owned = ownBytes(view) as Uint8Array;
    expect(owned).toEqual(view);
    expect(owned.buffer.byteLength).toBe(4);
  });

  it('leaves other bodies alone', () => {
    const body = { ok: true };
    expect(ownBytes(body)).toBe(body);
    expect(ownBytes('text')).toBe('text');
    expect(ownBytes(null)).toBe(null);
  });
});

describe('bridgeClient events', () => {
  it("forwards the local user's ai_chat events unchanged, and no other user's", async () => {
    const server = await bootServer({
      config: loadServerConfig({ NODE_ENV: 'test' }),
      deployment: 'embedded',
      modules: [],
      database: await createTestPglite({ migrate: false }),
      jobRunner: false,
      logger: false,
    });
    try {
      const local = server.localIdentity!;
      const posted: unknown[] = [];
      const port = (into?: unknown[]): InternalPort => ({
        post: (message) => into?.push(message),
        onMessage: () => () => {},
      });
      const bridge = bridgeClient(createInProcessDispatcher(server.app), port(), port(posted));
      const chunk: ServerEvent = {
        type: 'ai_chat',
        userId: local.userId,
        runId: newId('run'),
        seq: 3,
        chunk: { type: 'text-delta', id: 't', delta: 'Hello' },
      };
      server.app.cophrase.events.publish(local.organizationId, chunk);
      server.app.cophrase.events.publish(local.organizationId, { ...chunk, userId: newId('usr') });
      expect(posted).toEqual([{ v: PORT_PROTOCOL_VERSION, kind: 'event', event: chunk }]);
      bridge.close();
    } finally {
      await server.close();
      await server.database.close();
    }
  }, 60_000);
});
