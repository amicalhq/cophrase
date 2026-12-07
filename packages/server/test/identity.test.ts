// SPDX-License-Identifier: AGPL-3.0-only

// The identity provider: the local identity by default in embedded deployment, and a provider
// passed to `bootServer` decides who is calling (its resolver, modules, routes, start and close);
// the local identity on a networked server needs the host to allow it.
import { ensureLocalIdentity, users } from '@cophrase/db';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { bootServer, type BootOptions } from '../src/boot.ts';
import { actorFor } from '../src/context.ts';
import { localIdentity, type IdentityHost, type IdentityProvider } from '../src/identity.ts';
import { defineModule, type RequestContext } from '../src/module.ts';
import { DEMO_MODULES, DRIVERS, createTestDatabase, testConfig } from './helpers.ts';

const CALLER_HEADER = 'x-identity-test-caller';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`identity provider on ${driver.name}`, () => {
    it('serves the local identity by default in embedded deployment', async () => {
      const database = await createTestDatabase(driver);
      try {
        const server = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: DEMO_MODULES,
          database,
          jobRunner: false,
        });
        try {
          const local = await ensureLocalIdentity(database.db);
          expect(server.localIdentity).toEqual(local);
          expect(server.app.cophrase.localIdentity).toEqual(local);
          const session = await server.app.inject({ method: 'GET', url: '/v1/session' });
          expect(session.statusCode).toBe(200);
          expect(session.json()).toMatchObject({
            user: { id: local.userId },
            organization: { id: local.organizationId },
          });
        } finally {
          await server.close();
        }
        // The same identity when the provider is named.
        const named = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: DEMO_MODULES,
          database,
          jobRunner: false,
          identity: localIdentity(),
        });
        try {
          expect(named.localIdentity).toEqual(server.localIdentity);
        } finally {
          await named.close();
        }
      } finally {
        await database.close();
      }
    });

    it('uses the provider passed to bootServer', async () => {
      const database = await createTestDatabase(driver);
      const local = await ensureLocalIdentity(database.db);
      const calls: string[] = [];
      let host: IdentityHost | undefined;
      let startedWith: FastifyInstance | undefined;
      const identityModule = defineModule({
        id: 'identity-test',
        routes({ fastify, context }) {
          fastify.get('/v1/identity-test/who', (request) => ({ user: context(request).userId }));
        },
      });
      const provider: IdentityProvider = {
        start(given) {
          host = given;
          calls.push('start');
          const caller: RequestContext = {
            deployment: given.deployment,
            userId: local.userId,
            organizationId: local.organizationId,
            actor: actorFor(local.userId),
            authMethod: 'session',
            role: 'owner',
          };
          return Promise.resolve({
            resolve: (request) =>
              Promise.resolve(request.headers[CALLER_HEADER] === 'yes' ? caller : null),
            modules: [identityModule],
            routes(app) {
              app.get('/identity-test/hello', () => ({ hello: true }));
            },
            started(app) {
              startedWith = app;
              calls.push('started');
              return Promise.resolve();
            },
            close() {
              calls.push('close');
              return Promise.resolve();
            },
          });
        },
      };
      try {
        const server = await bootServer({
          config: testConfig(),
          deployment: 'remote',
          modules: DEMO_MODULES,
          database,
          listen: false,
          jobRunner: false,
          identity: provider,
        });
        try {
          expect(calls).toEqual(['start', 'started']);
          expect(startedWith).toBe(server.app);
          expect(host?.deployment).toBe('remote');
          expect(host?.modules.map((module) => module.id)).toEqual([
            'platform',
            'notes-demo',
            'tags-demo',
          ]);
          expect(server.app.cophrase.modules.map((module) => module.id)).toEqual([
            'platform',
            'notes-demo',
            'tags-demo',
            'identity-test',
          ]);
          expect(server.localIdentity).toBeUndefined();

          const hello = await server.app.inject({ method: 'GET', url: '/identity-test/hello' });
          expect(hello.statusCode).toBe(200);
          expect(hello.json()).toEqual({ hello: true });

          const who = await server.app.inject({
            method: 'GET',
            url: '/v1/identity-test/who',
            headers: { [CALLER_HEADER]: 'yes' },
          });
          expect(who.statusCode).toBe(200);
          expect(who.json()).toEqual({ user: local.userId });

          // No credential: the 401 every unauthenticated request gets.
          for (const url of ['/v1/identity-test/who', '/v1/session', '/v1/capabilities']) {
            const refused = await server.app.inject({ method: 'GET', url });
            expect(refused.statusCode, url).toBe(401);
            expect(refused.json(), url).toEqual({
              code: 'unauthenticated',
              message: 'Sign in required',
            });
          }
        } finally {
          await server.close();
        }
        expect(calls).toEqual(['start', 'started', 'close']);
      } finally {
        await database.close();
      }
    });

    it("reports the provider's fixed caller as the server's local identity", async () => {
      const database = await createTestDatabase(driver);
      try {
        const local = await ensureLocalIdentity(database.db);
        const caller: RequestContext = {
          deployment: 'embedded',
          userId: local.userId,
          organizationId: local.organizationId,
          actor: actorFor(local.userId),
          authMethod: 'local',
          role: 'owner',
        };
        const server = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: DEMO_MODULES,
          database,
          jobRunner: false,
          identity: {
            start: () => Promise.resolve({ resolve: () => Promise.resolve(caller), fixed: local }),
          },
        });
        try {
          expect(server.localIdentity).toEqual(local);
          expect(server.app.cophrase.localIdentity).toEqual(local);
          const session = await server.app.inject({ method: 'GET', url: '/v1/session' });
          expect(session.json()).toMatchObject({ user: { id: local.userId } });
        } finally {
          await server.close();
        }
      } finally {
        await database.close();
      }
    });

    it('refuses the local identity on a networked server unless its host allows it', async () => {
      const database = await createTestDatabase(driver);
      try {
        const refusals: [Partial<BootOptions>, string][] = [
          [{ config: testConfig(), listen: false }, 'must be allowed by its host'],
          [
            {
              config: { ...testConfig(), NODE_ENV: 'production' },
              allowLocalIdentity: true,
              listen: false,
            },
            'not allowed on a networked server in production',
          ],
          [
            {
              config: testConfig(),
              allowLocalIdentity: true,
              listen: { host: '0.0.0.0', port: 0 },
            },
            'needs a loopback listen address',
          ],
        ];
        for (const [options, message] of refusals) {
          await expect(
            bootServer({
              config: testConfig(),
              ...options,
              deployment: 'remote',
              modules: DEMO_MODULES,
              database,
              jobRunner: false,
              identity: localIdentity(),
            }),
          ).rejects.toThrow(message);
        }
        // Refused before the local user is made.
        expect(await database.db.select({ id: users.id }).from(users)).toEqual([]);
      } finally {
        await database.close();
      }
    });

    it('refuses a provider with one fixed caller on a networked server outside those cases', async () => {
      const database = await createTestDatabase(driver);
      try {
        const local = await ensureLocalIdentity(database.db);
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'remote',
            modules: DEMO_MODULES,
            database,
            listen: false,
            jobRunner: false,
            identity: {
              start: () => Promise.resolve({ resolve: () => Promise.resolve(null), fixed: local }),
            },
          }),
        ).rejects.toThrow('must be allowed by its host');
      } finally {
        await database.close();
      }
    });

    it("closes the provider when boot fails after it started, keeping boot's error", async () => {
      const database = await createTestDatabase(driver);
      const calls: string[] = [];
      try {
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'embedded',
            modules: DEMO_MODULES,
            database,
            jobRunner: false,
            identity: {
              start: () =>
                Promise.resolve({
                  resolve: () => Promise.resolve(null),
                  routes(app) {
                    app.addHook('onClose', () => {
                      calls.push('app closed');
                      return Promise.resolve();
                    });
                  },
                  started: () => Promise.reject(new Error('started failed')),
                  // Throws synchronously: boot still reports its own error and closes the app.
                  close: () => {
                    calls.push('close');
                    throw new Error('close failed');
                  },
                }),
            },
          }),
        ).rejects.toThrow('started failed');
        expect(calls).toEqual(['close', 'app closed']);
      } finally {
        await database.close();
      }
    });

    it("closes the server when the provider's close fails", async () => {
      const database = await createTestDatabase(driver);
      const calls: string[] = [];
      try {
        const server = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: DEMO_MODULES,
          database,
          jobRunner: false,
          identity: {
            start: () =>
              Promise.resolve({
                resolve: () => Promise.resolve(null),
                routes(app) {
                  app.addHook('onClose', () => {
                    calls.push('app closed');
                    return Promise.resolve();
                  });
                },
                close: () => Promise.reject(new Error('close failed')),
              }),
          },
        });
        await expect(server.close()).rejects.toThrow('close failed');
        expect(calls).toEqual(['app closed']);
      } finally {
        await database.close();
      }
    });

    it('closes the provider only after requests in flight have finished', async () => {
      const database = await createTestDatabase(driver);
      const calls: string[] = [];
      // What the provider installs for the length of its life.
      let installed = false;
      let entered!: () => void;
      const inFlight = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      try {
        const server = await bootServer({
          // Any free port.
          config: testConfig(),
          listen: { host: '127.0.0.1', port: 0 },
          deployment: 'remote',
          modules: DEMO_MODULES,
          database,
          jobRunner: false,
          identity: {
            start: () => {
              installed = true;
              return Promise.resolve({
                resolve: () => Promise.resolve(null),
                routes(app) {
                  app.get('/identity-test/slow', async () => {
                    entered();
                    await gate;
                    return { installed };
                  });
                  app.addHook('onClose', () => {
                    calls.push('app closed');
                    return Promise.resolve();
                  });
                },
                close: () => {
                  installed = false;
                  calls.push('close');
                  return Promise.resolve();
                },
              });
            },
          },
        });
        expect(server.address).toBeDefined();
        // Not kept alive, so the close does not wait for the idle connection to time out.
        const response = fetch(`${server.address}/identity-test/slow`, {
          headers: { connection: 'close' },
        });
        await inFlight;
        const closed = server.close();
        // Give the close a chance to run ahead of the request.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(calls).toEqual([]);
        release();
        const answer = await response;
        expect(await answer.json()).toEqual({ installed: true });
        await closed;
        expect(calls).toEqual(['app closed', 'close']);
        expect(installed).toBe(false);
      } finally {
        await database.close();
      }
    });

    it('reports no local identity when the provider has no fixed caller', async () => {
      const database = await createTestDatabase(driver);
      try {
        const server = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: DEMO_MODULES,
          database,
          jobRunner: false,
          identity: { start: () => Promise.resolve({ resolve: () => Promise.resolve(null) }) },
        });
        try {
          expect(server.localIdentity).toBeUndefined();
          expect(server.app.cophrase.localIdentity).toBeUndefined();
          const refused = await server.app.inject({ method: 'GET', url: '/v1/session' });
          expect(refused.statusCode).toBe(401);
        } finally {
          await server.close();
        }
      } finally {
        await database.close();
      }
    });
  });
}
