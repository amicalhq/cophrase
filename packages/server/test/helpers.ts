// SPDX-License-Identifier: AGPL-3.0-only

// Test helpers: a server per driver (PGlite always, Postgres when TEST_DATABASE_URL is set)
// with the example modules migrated and the local identity in place.
import { loadServerConfig, type ServerConfig } from '@cophrase/config';
import type { CommandResponse, Deployment } from '@cophrase/contracts';
import {
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
  members,
  organizations,
  users,
} from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import type { FastifyInstance } from 'fastify';
import { moduleMigrations } from '../src/boot.ts';
import type { ServerModule } from '../src/module.ts';
import notesDemoModule from '../src/modules/notes-demo/index.ts';
import tagsDemoModule from '../src/modules/tags-demo/index.ts';
import { createServer, type CreateServerOptions } from '../src/server.ts';
import { localServerIdentity } from '../src/identity.ts';

export interface TestDriver {
  name: 'pglite' | 'postgres';
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}

export const postgresEnabled = testPostgresUrl() !== undefined;

export const DRIVERS: TestDriver[] = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: postgresEnabled, create: createTestPostgres },
];

export const DEMO_MODULES: readonly ServerModule[] = [notesDemoModule, tagsDemoModule];

export function testConfig(env: Record<string, string> = {}): ServerConfig {
  return loadServerConfig({ NODE_ENV: 'test', ...env });
}

export async function createTestDatabase(
  driver: TestDriver,
  modules: readonly ServerModule[] = DEMO_MODULES,
): Promise<DatabaseHandle> {
  return driver.create({ modules: moduleMigrations(modules) });
}

/** Another user and organization, as a second tenant. */
export async function createIdentity(
  handle: DatabaseHandle,
  options: { organizationId?: Id<'org'> } = {},
): Promise<LocalIdentity> {
  const userId = newId('usr');
  await handle.db.insert(users).values({
    id: userId,
    name: 'Other user',
    email: `${userId}@example.com`,
    emailVerified: true,
  });
  let organizationId = options.organizationId;
  if (!organizationId) {
    organizationId = newId('org');
    await handle.db.insert(organizations).values({
      id: organizationId,
      name: 'Other organization',
      slug: organizationId,
      createdAt: new Date(),
    });
  }
  await handle.db.insert(members).values({
    id: newId('mem'),
    organizationId,
    userId,
    role: 'member',
    createdAt: new Date(),
  });
  return { userId, organizationId };
}

export interface TestApp {
  app: FastifyInstance;
  identity: LocalIdentity;
}

export async function createTestApp(
  handle: DatabaseHandle,
  options: Partial<CreateServerOptions> & {
    identity?: LocalIdentity;
    deployment?: Deployment;
  } = {},
): Promise<TestApp> {
  const identity = options.identity ?? (await ensureLocalIdentity(handle.db));
  const serverConfig = testConfig();
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: DEMO_MODULES,
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
    ...options,
  });
  return { app, identity };
}

export async function sendCommand(
  app: FastifyInstance,
  type: string,
  payload: unknown,
  extra: { id?: Id<'cmd'>; expectedRevision?: number } = {},
): Promise<{ status: number; body: CommandResponse & { code?: string } }> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: {
      id: extra.id ?? newId('cmd'),
      type,
      payload,
      ...(extra.expectedRevision !== undefined ? { expectedRevision: extra.expectedRevision } : {}),
    },
  });
  return { status: response.statusCode, body: response.json() };
}

export async function getJson<T = unknown>(
  app: FastifyInstance,
  url: string,
): Promise<{ status: number; body: T }> {
  const response = await app.inject({ method: 'GET', url });
  return { status: response.statusCode, body: response.json() };
}
