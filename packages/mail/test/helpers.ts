// SPDX-License-Identifier: AGPL-3.0-only

// Test setup: a migrated database per driver (PGlite always, Postgres when TEST_DATABASE_URL
// is set), the local identity, mailboxes, and builders for provider fixtures.
import { loadServerConfig } from '@cophrase/config';
import type { Change, ChangesResponse, MailboxCapabilities } from '@cophrase/contracts';
import {
  latestSeq,
  readChanges,
  type Database,
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
  members,
  organizations,
  users,
} from '@cophrase/db';
import { eq } from 'drizzle-orm';
import { mailboxSyncState } from '../src/repository.ts';
import { mailboxes } from '../src/schema.ts';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import type { ProviderAttachment, ProviderFolder, ProviderMessage } from '@cophrase/mail-providers';
import {
  createServer,
  localServerIdentity,
  moduleMigrations,
  type ServerModule,
} from '@cophrase/server';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { createMailModule, mailModule } from '../src/module.ts';
import { createMailbox, type MailboxRef } from '../src/repository.ts';

export interface TestDriver {
  name: 'pglite' | 'postgres';
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}

export const DRIVERS: TestDriver[] = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
];

/**
 * Token buckets that never make a test wait: the production budgets pace a fake mailbox in real
 * time (an empty Graph sync waited about 3 s). Tests about pacing pass their own buckets.
 */
export const UNPACED_BUCKETS = {
  gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
  microsoft: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
  imap: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
};

export function createMailDatabase(driver: TestDriver): Promise<DatabaseHandle> {
  return driver.create({ modules: moduleMigrations([mailModule]) });
}

export const GMAIL_CAPABILITIES: MailboxCapabilities = {
  multiLabel: true,
  categories: false,
  folders: false,
  serverSearch: true,
  write: false,
};

export const FOLDER_CAPABILITIES: MailboxCapabilities = {
  multiLabel: false,
  categories: true,
  folders: true,
  serverSearch: true,
  write: false,
};

export async function addMailbox(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  overrides: { provider?: 'gmail' | 'microsoft' | 'imap'; address?: string } = {},
): Promise<MailboxRef> {
  const provider = overrides.provider ?? 'gmail';
  const id = await handle.db.transaction((tx) =>
    createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider,
      address: overrides.address ?? `${newId('usr')}@example.com`,
      capabilities: provider === 'gmail' ? GMAIL_CAPABILITIES : FOLDER_CAPABILITIES,
      authMethod: provider === 'imap' ? 'password' : 'oauth',
      status: 'ready',
    }),
  );
  return { id, organizationId: identity.organizationId };
}

/** Another user in an existing organization (a colleague). */
export async function colleagueIdentity(
  handle: DatabaseHandle,
  organizationId: Id<'org'>,
): Promise<LocalIdentity> {
  const userId = newId('usr');
  await handle.db.insert(users).values({
    id: userId,
    name: 'Colleague',
    email: `${userId}@example.com`,
    emailVerified: true,
  });
  await handle.db.insert(members).values({
    id: newId('mem'),
    organizationId,
    userId,
    role: 'member',
    createdAt: new Date(),
  });
  return { userId, organizationId };
}

/** A second user in a new organization. */
export async function otherIdentity(handle: DatabaseHandle): Promise<LocalIdentity> {
  const userId = newId('usr');
  const organizationId = newId('org');
  await handle.db.insert(users).values({
    id: userId,
    name: 'Other',
    email: `${userId}@example.com`,
    emailVerified: true,
  });
  await handle.db.insert(organizations).values({
    id: organizationId,
    name: 'Other',
    slug: organizationId,
    createdAt: new Date(),
  });
  await handle.db.insert(members).values({
    id: newId('mem'),
    organizationId,
    userId,
    role: 'owner',
    createdAt: new Date(),
  });
  return { userId, organizationId };
}

export const GMAIL_FOLDERS: ProviderFolder[] = [
  {
    providerId: 'INBOX',
    name: 'INBOX',
    parentProviderId: null,
    type: 'system',
    systemId: 'inbox',
    isFolder: false,
  },
  {
    providerId: 'SENT',
    name: 'SENT',
    parentProviderId: null,
    type: 'system',
    systemId: 'sent',
    isFolder: false,
  },
  {
    providerId: 'DRAFT',
    name: 'DRAFT',
    parentProviderId: null,
    type: 'system',
    systemId: 'draft',
    isFolder: false,
  },
  {
    providerId: 'TRASH',
    name: 'TRASH',
    parentProviderId: null,
    type: 'system',
    systemId: 'trash',
    isFolder: false,
  },
  {
    providerId: 'SPAM',
    name: 'SPAM',
    parentProviderId: null,
    type: 'system',
    systemId: 'spam',
    isFolder: false,
  },
  {
    providerId: 'STARRED',
    name: 'STARRED',
    parentProviderId: null,
    type: 'system',
    systemId: 'starred',
    isFolder: false,
  },
  {
    providerId: 'Label_1',
    name: 'Projects',
    parentProviderId: null,
    type: 'user',
    systemId: null,
    isFolder: false,
  },
  {
    providerId: 'Label_2',
    name: 'Projects/Alpha',
    parentProviderId: 'Label_1',
    type: 'user',
    systemId: null,
    isFolder: false,
  },
];

let sequence = 0;

export interface MessageFixture extends Partial<Omit<ProviderMessage, 'placements'>> {
  /** Folder provider IDs, or placements with UIDs. */
  folders?: (string | { folderProviderId: string; uid?: string })[];
}

/** A provider message with sensible defaults; `providerMessageId` defaults to a fresh one. */
export function message(fixture: MessageFixture = {}): ProviderMessage {
  sequence += 1;
  const { folders, ...rest } = fixture;
  const providerMessageId = rest.providerMessageId ?? `m${sequence}`;
  return {
    providerMessageId,
    providerThreadId: rest.providerThreadId ?? `t-${providerMessageId}`,
    rfcMessageId: `<${providerMessageId}@example.com>`,
    inReplyTo: null,
    references: [],
    from: { name: 'Alice Example', email: 'alice@example.com' },
    to: [{ email: 'me@example.com' }],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: `Subject ${providerMessageId}`,
    snippet: `Snippet ${providerMessageId}`,
    internalDate: new Date(Date.UTC(2026, 0, 1) + sequence * 60_000),
    unread: false,
    starred: false,
    draft: false,
    attachments: [],
    sizeEstimate: 1000,
    providerVersion: null,
    ...rest,
    placements: (folders ?? ['INBOX']).map((folder) =>
      typeof folder === 'string' ? { folderProviderId: folder } : folder,
    ),
  };
}

export function attachment(overrides: Partial<ProviderAttachment> = {}): ProviderAttachment {
  return {
    providerRef: overrides.providerRef ?? `att-${(sequence += 1)}`,
    filename: 'report.pdf',
    mimeType: 'application/pdf',
    size: 1234,
    contentId: null,
    inline: false,
    ...overrides,
  };
}

/** Every change of the organization after `cursor` in mailbox/user scopes given. */
export async function changesSince(
  handle: DatabaseHandle,
  organizationId: Id<'org'>,
  cursor: string,
  scopes: { type: 'mailbox' | 'user'; id: string }[],
): Promise<{ changes: Change[]; cursor: string }> {
  const result = await readChanges(handle.db, organizationId, cursor, scopes, 10_000);
  if (result.status !== 'ok') throw new Error('expired');
  return {
    changes: result.changes.map(({ createdAt: _createdAt, ...change }) => change),
    cursor: result.cursor,
  };
}

export function latestCursor(handle: DatabaseHandle, organizationId: Id<'org'>) {
  return latestSeq(handle.db, organizationId);
}

export async function createMailApp(
  handle: DatabaseHandle,
  options: Parameters<typeof createMailModule>[0] = {},
  identity?: LocalIdentity,
  /** Modules loaded after mail (a module granting access to others' mailboxes). */
  extraModules: readonly ServerModule[] = [],
): Promise<{ app: FastifyInstance; identity: LocalIdentity; module: ServerModule }> {
  const localIdentity = identity ?? (await ensureLocalIdentity(handle.db));
  const module = createMailModule(options);
  const config = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config,
    db: handle.db,
    modules: [module, ...extraModules],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, localIdentity),
  });
  return { app, identity: localIdentity, module };
}

export async function getJson<T = unknown>(
  app: FastifyInstance,
  url: string,
): Promise<{ status: number; body: T }> {
  const response = await app.inject({ method: 'GET', url });
  return { status: response.statusCode, body: response.json() };
}

export async function allChanges(app: FastifyInstance, query = ''): Promise<Change[]> {
  const collected: Change[] = [];
  let cursor = '0';
  for (;;) {
    const { status, body } = await getJson<ChangesResponse>(
      app,
      `/v1/changes?cursor=${cursor}&limit=1000${query}`,
    );
    expect(status).toBe(200);
    collected.push(...body.changes);
    cursor = body.cursor;
    if (!body.hasMore) return collected;
  }
}

/** The mailbox-level sync state of `mailboxId`, read in the mailbox's own workspace. */
export async function syncStateOf(db: Database, mailboxId: Id<'mbx'>) {
  const [row] = await db
    .select({ organizationId: mailboxes.organizationId })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId));
  if (!row) return undefined;
  return mailboxSyncState(db, { id: mailboxId, organizationId: row.organizationId });
}
