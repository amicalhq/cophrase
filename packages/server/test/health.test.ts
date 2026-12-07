// SPDX-License-Identifier: AGPL-3.0-only

import { MigrationError, type Database } from '@cophrase/db';
import { describe, expect, it } from 'vitest';
import { bootServer, moduleMigrations } from '../src/boot.ts';
import { createReadiness } from '../src/health.ts';
import type { JobRunner } from '../src/jobs.ts';
import { DEMO_MODULES, DRIVERS, createTestDatabase, testConfig } from './helpers.ts';

const remoteConfig = () => testConfig();

const aliveRunner = (alive: boolean) => ({ alive: () => alive }) as unknown as JobRunner;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`health endpoints on ${driver.name}`, () => {
    it('serves /healthz and /readyz without a session in remote deployment', async () => {
      const database = await createTestDatabase(driver);
      const server = await bootServer({
        config: remoteConfig(),
        allowLocalIdentity: true,
        deployment: 'remote',
        modules: DEMO_MODULES,
        database,
        listen: false,
        migrate: false,
        jobRunner: { pollIntervalMs: 20 },
      });
      try {
        const health = await server.app.inject({ method: 'GET', url: '/healthz' });
        expect(health.statusCode).toBe(200);
        expect(health.json()).toEqual({ status: 'ok' });
        expect(health.headers['cache-control']).toBe('no-store');

        const ready = await server.app.inject({ method: 'GET', url: '/readyz' });
        expect(ready.statusCode).toBe(200);
        expect(ready.json()).toEqual({
          status: 'ready',
          checks: { database: 'ok', migrations: 'ok', jobs: 'ok' },
        });
        expect(server.jobs?.alive()).toBe(true);
        await server.jobs?.stop();
        expect(server.jobs?.alive()).toBe(false);
      } finally {
        await server.close();
        await database.close();
      }
    });

    it('has no health routes in embedded deployment', async () => {
      const database = await createTestDatabase(driver);
      const server = await bootServer({
        config: testConfig(),
        deployment: 'embedded',
        modules: DEMO_MODULES,
        database,
        jobRunner: false,
      });
      try {
        const response = await server.app.inject({ method: 'GET', url: '/readyz' });
        expect(response.statusCode).toBe(404);
      } finally {
        await server.close();
        await database.close();
      }
    });

    it('refuses to boot without migrating when a journal is behind', async () => {
      // Core applied, the example modules' journals not.
      const database = await createTestDatabase(driver, []);
      try {
        await expect(
          bootServer({
            config: remoteConfig(),
            allowLocalIdentity: true,
            deployment: 'remote',
            modules: DEMO_MODULES,
            database,
            listen: false,
            migrate: false,
            jobRunner: false,
          }),
        ).rejects.toBeInstanceOf(MigrationError);
      } finally {
        await database.close();
      }
    });

    it('reports each failed check without details', async () => {
      const database = await createTestDatabase(driver, []);
      const failed: string[] = [];
      try {
        const pending = createReadiness({
          db: database.db,
          migrations: moduleMigrations(DEMO_MODULES),
          jobs: () => aliveRunner(false),
          cacheMs: 0,
          onCheckFailed: (check) => failed.push(check),
        });
        expect(await pending()).toEqual({
          ready: false,
          checks: { database: 'ok', migrations: 'failed', jobs: 'failed' },
        });
        expect(failed).toEqual(['migrations', 'jobs']);

        const withoutRunner = createReadiness({
          db: database.db,
          migrations: [],
          jobs: () => undefined,
          cacheMs: 0,
        });
        expect(await withoutRunner()).toEqual({
          ready: true,
          checks: { database: 'ok', migrations: 'ok', jobs: 'disabled' },
        });
      } finally {
        await database.close();
      }
      // A closed database fails the database check (and so the migrations check).
      const closed = createReadiness({
        db: database.db,
        migrations: [],
        jobs: () => aliveRunner(true),
        cacheMs: 0,
      });
      expect(await closed()).toEqual({
        ready: false,
        checks: { database: 'failed', migrations: 'failed', jobs: 'ok' },
      });
    });

    it("applies the host's check to each request, outside the cache", async () => {
      const database = await createTestDatabase(driver);
      const failed: string[] = [];
      const server = await bootServer({
        config: remoteConfig(),
        allowLocalIdentity: true,
        deployment: 'remote',
        modules: DEMO_MODULES,
        database,
        listen: false,
        migrate: false,
        jobRunner: false,
        // Fails only for requests that carry the header.
        readinessCheck: (request) => (request.headers['x-probe'] ? 'probe' : undefined),
      });
      try {
        const ready = await server.app.inject({ method: 'GET', url: '/readyz' });
        expect(ready.statusCode).toBe(200);
        expect(ready.json()).toEqual({
          status: 'ready',
          checks: { database: 'ok', migrations: 'ok', jobs: 'disabled', host: 'ok' },
        });
        const refused = await server.app.inject({
          method: 'GET',
          url: '/readyz',
          headers: { 'x-probe': '1' },
        });
        expect(refused.statusCode).toBe(503);
        expect(refused.json()).toEqual({
          status: 'not_ready',
          checks: { database: 'ok', migrations: 'ok', jobs: 'disabled', host: 'failed' },
        });
        // The same cached result answers the next plain request as ready again.
        expect((await server.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);

        const readiness = createReadiness({
          db: database.db,
          migrations: [],
          jobs: () => undefined,
          cacheMs: 60_000,
          onCheckFailed: (check, error) => failed.push(`${check}: ${(error as Error).message}`),
          hostCheck: (request) => (request.headers['x-probe'] ? 'probe' : undefined),
        });
        expect((await readiness({ headers: { 'x-probe': '1' } })).ready).toBe(false);
        expect((await readiness({ headers: {} })).ready).toBe(true);
        expect(failed).toEqual(['host: host check "probe" failed']);
      } finally {
        await server.close();
        await database.close();
      }
    });

    it('reuses a result within the cache window', async () => {
      const database = await createTestDatabase(driver, []);
      try {
        let calls = 0;
        const readiness = createReadiness({
          db: database.db,
          migrations: [],
          jobs: () => {
            calls += 1;
            return aliveRunner(true);
          },
          cacheMs: 60_000,
        });
        await Promise.all([readiness(), readiness(), readiness()]);
        await readiness();
        expect(calls).toBe(1);
      } finally {
        await database.close();
      }
    });
  });
}

describe('readiness timeouts', () => {
  it('fails a check that does not answer in time and reuses the check in flight', async () => {
    let executes = 0;
    const hanging = {
      execute: () => {
        executes += 1;
        return new Promise(() => {});
      },
    } as unknown as Database;
    const failed: string[] = [];
    const readiness = createReadiness({
      db: hanging,
      migrations: [],
      jobs: () => aliveRunner(true),
      cacheMs: 0,
      timeoutMs: 50,
      onCheckFailed: (check) => failed.push(check),
    });
    const [first, second] = await Promise.all([readiness(), readiness()]);
    expect(first).toEqual({
      ready: false,
      checks: { database: 'failed', migrations: 'failed', jobs: 'ok' },
    });
    expect(second).toBe(first);
    expect(executes).toBe(1);
    expect(failed).toEqual(['database']);
    // Settled and past the (zero) cache window: the next call checks again.
    await readiness();
    expect(executes).toBe(2);
  });
});
