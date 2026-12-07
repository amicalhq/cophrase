// SPDX-License-Identifier: AGPL-3.0-only

// The cross-site rule's one exemption: public routes under `/v1/push/` marked `providerPush`
// (provider webhooks send no Origin or Sec-Fetch-Site and authenticate by their own secrets).
// Every other state-changing /v1 route still refuses a cross-site request, and the mark cannot
// be put on any other route.
import { type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { moduleMigrations } from '../src/boot.ts';
import { defineModule, type ModuleApi } from '../src/module.ts';
import { createServer } from '../src/server.ts';
import { localServerIdentity } from '../src/identity.ts';
import { testConfig } from './helpers.ts';

const crossSite = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };

function pushModule(routes: (api: ModuleApi) => void) {
  return defineModule({ id: 'pushtest', routes });
}

describe('provider push routes and the cross-site rule', () => {
  let handle: DatabaseHandle;
  beforeEach(async () => {
    handle = await createTestPglite({ modules: moduleMigrations([]) });
  });
  afterEach(async () => {
    await handle.close();
  });

  async function server(routes: (api: ModuleApi) => void) {
    return createServer({
      config: testConfig(),
      db: handle.db,
      modules: [pushModule(routes)],
      deployment: 'remote',
      localIdentityPolicy: { allowed: true },
      serverIdentity: localServerIdentity(
        'remote',
        { allowed: true },
        await ensureLocalIdentity(handle.db),
      ),
    });
  }

  it('exempts only marked public routes under /v1/push/', async () => {
    const calls: string[] = [];
    const app = await server(({ fastify }) => {
      fastify.post('/v1/push/test', { config: { public: true, providerPush: true } }, () => {
        calls.push('push');
        return { ok: true };
      });
      // Same prefix without the mark: the rule applies.
      fastify.post('/v1/push/unmarked', { config: { public: true } }, () => {
        calls.push('unmarked');
        return { ok: true };
      });
      fastify.post('/v1/pushtest/write', () => {
        calls.push('write');
        return { ok: true };
      });
    });
    try {
      const push = await app.inject({ method: 'POST', url: '/v1/push/test', headers: crossSite });
      expect(push.statusCode).toBe(200);
      // Without any browser header (how providers call), too.
      expect((await app.inject({ method: 'POST', url: '/v1/push/test' })).statusCode).toBe(200);
      for (const url of ['/v1/push/unmarked', '/v1/pushtest/write']) {
        const refused = await app.inject({ method: 'POST', url, headers: crossSite });
        expect(refused.statusCode).toBe(403);
        expect(refused.json()).toMatchObject({ code: 'forbidden' });
      }
      // A path variant of the push route does not reach it.
      const variant = await app.inject({
        method: 'POST',
        url: '/v1/push/test/../../pushtest/write',
        headers: crossSite,
      });
      expect(variant.statusCode).not.toBe(200);
      expect(calls).toEqual(['push', 'push']);
    } finally {
      await app.close();
    }
  });

  it('refuses the mark outside /v1/push/ or on a route that needs a session', async () => {
    await expect(
      server(({ fastify }) => {
        fastify.post(
          '/v1/pushtest/hook',
          { config: { public: true, providerPush: true } },
          () => ({}),
        );
      }),
    ).rejects.toThrow(/providerPush routes must be public and under \/v1\/push\//);
    await expect(
      server(({ fastify }) => {
        fastify.post('/v1/push/private', { config: { providerPush: true } }, () => ({}));
      }),
    ).rejects.toThrow(/providerPush/);
  });
});
