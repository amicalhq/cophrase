// SPDX-License-Identifier: AGPL-3.0-only

// Request logs never carry URL query strings (OAuth callbacks put `code` and `state` there).
import { Writable } from 'node:stream';
import type { DatabaseHandle } from '@cophrase/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNMATCHED_ROUTE_LOG, redactedRequestLog } from '../src/server.ts';
import { newId } from '@cophrase/ids';
import { z } from 'zod';
import { defineCommand, defineModule } from '../src/module.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createTestApp,
  createTestDatabase,
  type TestApp,
} from './helpers.ts';

/** A command whose result is shown once (`storedResult`). */
const shownOnce = defineModule({
  id: 'shown-once-test',
  commands: [
    defineCommand({
      type: 'shown_once_test.issue',
      payload: z.object({}),
      storedResult: () => ({ shown: true }),
      handle: () => Promise.resolve({ token: 'log-probe-token-7f3a' }),
    }),
  ],
});

describe('request log redaction', () => {
  it('logs the route pattern without the query, and no path for unmatched requests', () => {
    expect(
      redactedRequestLog({
        method: 'GET',
        url: '/connect/callback/gmail?code=c1&state=s1',
        routeOptions: { url: '/connect/callback/:provider' },
      }),
    ).toMatchObject({ method: 'GET', url: '/connect/callback/:provider?[redacted]' });
    expect(
      redactedRequestLog({
        method: 'GET',
        url: '/v1/session',
        routeOptions: { url: '/v1/session' },
      }),
    ).toMatchObject({ url: '/v1/session' });
    expect(redactedRequestLog({ method: 'GET', url: '/nothing/secret-123' })).toMatchObject({
      url: UNMATCHED_ROUTE_LOG,
    });
  });

  const driver = DRIVERS[0]!;
  describe(`on a server (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let server: TestApp;
    const lines: string[] = [];

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      const stream = new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(chunk.toString('utf8'));
          done();
        },
      });
      server = await createTestApp(handle, {
        logger: { level: 'trace', stream },
        modules: [...DEMO_MODULES, shownOnce],
      });
    });
    afterAll(async () => {
      await server?.app.close();
      await handle?.close();
    });

    it('never logs a shown-once command result', async () => {
      const id = newId('cmd');
      const response = await server.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id, type: 'shown_once_test.issue', payload: {} },
      });
      expect(response.json()).toMatchObject({ result: { token: 'log-probe-token-7f3a' } });
      await server.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id, type: 'shown_once_test.issue', payload: {} },
      });
      expect(lines.join('')).toContain('/v1/commands');
      expect(lines.join('')).not.toContain('log-probe-token-7f3a');
    });

    it('logs requests without their query', async () => {
      await server.app.inject({
        method: 'GET',
        url: '/v1/session?code=secret-code&state=secret-state',
      });
      await server.app.inject({ method: 'GET', url: '/no-such-route?token=secret-token' });
      const log = lines.join('');
      expect(log).toContain('/v1/session?[redacted]');
      expect(log).not.toMatch(/secret-(code|state|token)/);
    });
  });
});
