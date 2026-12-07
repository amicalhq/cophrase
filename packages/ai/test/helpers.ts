// SPDX-License-Identifier: AGPL-3.0-only

// Test setup for the AI runtime: a migrated database per driver (PGlite always, Postgres when
// TEST_DATABASE_URL is set), the local identity, a server composing mail and ai with the
// `FakeAiProvider`, a fake clock, a key cipher and a scripted host resolver. No network.
import { loadServerConfig } from '@cophrase/config';
import type { AiSettings, CommandResponse, Deployment } from '@cophrase/contracts';
import {
  userSettings,
  type DatabaseHandle,
  type MigrationModule,
  ensureLocalIdentity,
  type LocalIdentity,
} from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import mailModule, { createKeyCipher } from '@cophrase/mail';
import {
  createServer,
  moduleMigrations,
  type ServerModule,
  localServerIdentity,
} from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  AI_PARTS,
  aiMigrations,
  createAiModule,
  type AiComposition,
  type AiModuleOptions,
  type AiPart,
} from '../src/index.ts';
import {
  aiRuntime,
  strictSchemaProblems,
  type AiCallContext,
  type AiRuntime,
} from '../src/runtime/index.ts';
import { FakeAiProvider, fakeAiSettings } from '../src/testing/index.ts';

export interface TestDriver {
  name: 'pglite' | 'postgres';
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}

export const DRIVERS: TestDriver[] = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
];

/** `extra`: migrations of other composed modules (e.g. calendar), applied after mail. */
export function createAiDatabase(
  driver: TestDriver,
  extra: readonly MigrationModule[] = [],
): Promise<DatabaseHandle> {
  return driver.create({ modules: [...moduleMigrations([mailModule]), ...extra, aiMigrations] });
}

/** 2026-11-05 12:00 UTC (07:00 in New York). */
export const START = Date.parse('2026-11-05T12:00:00.000Z');

export interface Harness {
  handle: DatabaseHandle;
  identity: LocalIdentity;
  fake: FakeAiProvider;
  ai: AiComposition;
  runtime: AiRuntime;
  app: Awaited<ReturnType<typeof createServer>>;
  clock: { now: number };
  /** Hostname → addresses for the base URL check. */
  dns: Map<string, string[]>;
  ctx: AiCallContext;
  command: (type: string, payload: object) => Promise<CommandResponse>;
  /** Creates a provider through the command; returns its id. */
  addProvider: (
    providerType?: 'openai' | 'anthropic' | 'openai_compatible',
    extra?: object,
  ) => Promise<Id<'aip'>>;
  setAi: (settings: AiSettings) => Promise<void>;
  setTimeZone: (zone: string | null) => Promise<void>;
  close: () => Promise<void>;
}

export async function createHarness(
  handle: DatabaseHandle,
  options: {
    deployment?: Deployment;
    module?: Partial<AiModuleOptions>;
    /** Parts composed after the built-in ones (a sample part a host would add). */
    parts?: readonly AiPart[];
    /** The mail module to compose (default: without sync, so no triage commands). */
    mail?: ServerModule;
    /** Other modules composed between mail and ai (e.g. calendar). */
    modules?: ServerModule[];
    /** The local identity's workspace for this server (default: the local identity's own). */
    identity?: { userId: Id<'usr'>; organizationId: Id<'org'> };
  } = {},
): Promise<Harness> {
  const identity = options.identity ?? (await ensureLocalIdentity(handle.db));
  const fake = new FakeAiProvider();
  const clock = { now: START };
  const dns = new Map<string, string[]>();
  const deployment = options.deployment ?? 'embedded';
  const ai = createAiModule(
    {
      adapters: fake.adapters(),
      now: () => clock.now,
      cipher: createKeyCipher(randomBytes(32)),
      deployment,
      resolveHost: (hostname) => {
        const addresses = dns.get(hostname);
        if (!addresses) return Promise.reject(new Error('ENOTFOUND'));
        return Promise.resolve(
          addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
        );
      },
      ...options.module,
    },
    [...AI_PARTS, ...(options.parts ?? [])],
  );
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [options.mail ?? mailModule, ...(options.modules ?? []), ai.module],
    deployment,
    localIdentityPolicy: { allowed: true },
    serverIdentity: localServerIdentity(deployment, { allowed: true }, identity),
  });
  const command = async (type: string, payload: object) =>
    (
      await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      })
    ).json<CommandResponse>();
  const upsertSetting = async (key: string, value: unknown) => {
    await handle.db
      .insert(userSettings)
      .values({ organizationId: identity.organizationId, userId: identity.userId, key, value })
      .onConflictDoUpdate({
        target: [userSettings.organizationId, userSettings.userId, userSettings.key],
        set: { value, revision: sql`${userSettings.revision} + 1` },
      });
  };
  return {
    handle,
    identity,
    fake,
    ai,
    runtime: aiRuntime(ai.deps),
    app,
    clock,
    dns,
    ctx: { organizationId: identity.organizationId, userId: identity.userId },
    command,
    async addProvider(providerType = 'openai', extra = {}) {
      const id = newId('aip');
      const response = await command('ai.provider.create', {
        id,
        providerType,
        displayName: `Test ${providerType}`,
        ...(providerType === 'openai_compatible'
          ? { baseUrl: 'http://localhost:11434/v1' }
          : { apiKey: 'test-key-not-real' }),
        ...extra,
      });
      if (response.status !== 'applied') {
        throw new Error(`provider not created: ${JSON.stringify(response)}`);
      }
      return id;
    },
    setAi: (settings) => upsertSetting('ai', settings),
    setTimeZone: (zone) => upsertSetting('general', { timeZone: zone }),
    close: () => app.close(),
  };
}

/** Clears AI rows between tests (the local identity and providers stay). */
export async function resetAi(handle: DatabaseHandle): Promise<void> {
  await handle.db.execute(sql`delete from ai.ai_usage`);
  await handle.db.execute(sql`delete from ai.ai_state`);
  await handle.db.execute(sql`delete from public.notifications`);
  await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
  await handle.db.execute(sql`delete from public.user_settings where key in ('ai', 'general')`);
}

export function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

export { fakeAiSettings };

/**
 * Every structured call the fake recorded asked a strict-compatible schema (at least one did):
 * the schema as it reached the mock model, walked with `strictSchemaProblems`.
 */
export function expectStrictSchemas(fake: FakeAiProvider): void {
  const asked = fake.calls.filter((call) => call.schema !== undefined);
  expect(asked.length).toBeGreaterThan(0);
  for (const call of asked) expect(strictSchemaProblems(call.schema)).toEqual([]);
}
