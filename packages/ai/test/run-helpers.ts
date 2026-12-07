// SPDX-License-Identifier: AGPL-3.0-only

// Mail data and a second user for the runs and Activity tests: a Gmail-style mailbox seeded
// through the mail repository, app labels, an automation row, and a colleague in the same
// organization with a server of their own (the same database).
import { loadServerConfig } from '@cophrase/config';
import type { AutomationTrigger } from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity, members, users } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  createMailbox,
  createMailModule,
  createMailSync,
  upsertFolders,
  upsertMessages,
  type CredentialProvider,
} from '@cophrase/mail';
import { labels, messages } from '@cophrase/mail/schema';
import { createServer, type ServerModule, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { createAiModule, type AiComposition } from '../src/index.ts';
import { rules } from '../src/schema.ts';
import type { Harness } from './helpers.ts';

type ProviderFolder = Parameters<typeof upsertFolders>[2][number];
type ProviderMessage = Parameters<typeof upsertMessages>[2][number];

const FOLDERS: ProviderFolder[] = [
  ['INBOX', 'inbox'],
  ['SENT', 'sent'],
  ['TRASH', 'trash'],
  ['SPAM', 'spam'],
  ['DRAFT', 'draft'],
].map(([providerId, systemId]) => ({
  providerId: providerId!,
  name: providerId!,
  parentProviderId: null,
  type: 'system' as const,
  systemId: systemId as ProviderFolder['systemId'],
  isFolder: false,
}));

let sequence = 0;

/** Credentials that never answer: the tests run commands, never provider calls. */
const noCredentials: CredentialProvider = {
  getCredentials: () => Promise.reject(new Error('no provider in these tests')),
  refresh: () => Promise.reject(new Error('no provider in these tests')),
  markInvalid: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};

/**
 * The mail module with its triage, compose and reminder commands (they come with sync). Jobs
 * do not run under `createServer`, so write-back never reaches a provider.
 */
export function mailWithCommands(): ServerModule {
  return createMailModule({
    sync: createMailSync({
      credentials: noCredentials,
      createAdapter: () => {
        throw new Error('no provider in these tests');
      },
    }),
  });
}

export interface SeededMessage {
  messageId: Id<'msg'>;
  threadId: Id<'thr'>;
  providerMessageId: string;
}

export interface Mailbox {
  id: Id<'mbx'>;
  /** The mailbox's own address. */
  address: string;
  /** An Inbox message from Alice (`overrides` replace any field, e.g. the thread or folders). */
  seed: (subject?: string, overrides?: Partial<ProviderMessage>) => Promise<SeededMessage>;
}

/** A Gmail-style mailbox of `identity` with Inbox mail seeded on demand. */
export async function createTestMailbox(
  handle: DatabaseHandle,
  identity: LocalIdentity,
): Promise<Mailbox> {
  const address = `${newId('usr')}@cophrase.test`;
  const id = await handle.db.transaction((tx) =>
    createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider: 'gmail',
      address,
      capabilities: {
        multiLabel: true,
        categories: false,
        folders: false,
        serverSearch: true,
        write: true,
      },
      authMethod: 'oauth',
      status: 'ready',
    }),
  );
  const ref = { id, organizationId: identity.organizationId };
  await handle.db.transaction((tx) => upsertFolders(tx, ref, FOLDERS));
  return {
    id,
    address,
    async seed(subject, overrides = {}) {
      sequence += 1;
      const providerMessageId = `m${sequence}-${id.slice(-6)}`;
      const message: ProviderMessage = {
        providerMessageId,
        providerThreadId: `t-${providerMessageId}`,
        rfcMessageId: `<${providerMessageId}@example.com>`,
        inReplyTo: null,
        references: [],
        from: { name: 'Alice Example', email: 'alice@example.com' },
        to: [{ email: 'me@example.com' }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: subject ?? `Subject ${providerMessageId}`,
        snippet: `Snippet ${providerMessageId}`,
        internalDate: new Date(Date.UTC(2026, 10, 1) + sequence * 60_000),
        unread: true,
        starred: false,
        draft: false,
        attachments: [],
        sizeEstimate: 1000,
        providerVersion: null,
        placements: [{ folderProviderId: 'INBOX' }],
        ...overrides,
      };
      const result = await handle.db.transaction((tx) => upsertMessages(tx, ref, [message]));
      const messageId = result.messageIds.get(providerMessageId)!;
      const [row] = await handle.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, messageId));
      return { messageId, threadId: row!.threadId!, providerMessageId };
    },
  };
}

/** An app label owned by the user (an AI or filter label). */
export async function createAppLabel(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  name = `Label ${newId('lbl').slice(-4)}`,
): Promise<Id<'lbl'>> {
  const id = newId('lbl');
  await handle.db.insert(labels).values({
    id,
    organizationId: identity.organizationId,
    ownerType: 'user',
    ownerId: identity.userId,
    source: 'app',
    type: 'user',
    name,
  });
  return id;
}

/** An automation row of the user (the automations area writes these through commands). */
export async function createRule(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  name: string,
  trigger: AutomationTrigger = { kind: 'mail.received' },
): Promise<Id<'rul'>> {
  const id = newId('rul');
  await handle.db.insert(rules).values({
    id,
    organizationId: identity.organizationId,
    ownerType: 'user',
    ownerId: identity.userId,
    name,
    position: 0,
    trigger,
    steps: [{ kind: 'archive' }],
    mode: 'auto',
  });
  return id;
}

/** A colleague: another member of the same organization. */
export async function colleague(handle: DatabaseHandle, of: LocalIdentity): Promise<LocalIdentity> {
  const userId = newId('usr');
  await handle.db.insert(users).values({
    id: userId,
    name: 'Colleague',
    email: `${userId}@example.com`,
    emailVerified: true,
  });
  await handle.db.insert(members).values({
    id: newId('mem'),
    organizationId: of.organizationId,
    userId,
    role: 'member',
    createdAt: new Date(),
  });
  return { userId, organizationId: of.organizationId };
}

export interface UserServer {
  identity: LocalIdentity;
  ai: AiComposition;
  app: Awaited<ReturnType<typeof createServer>>;
  getJson: (url: string) => Promise<{ status: number; body: unknown }>;
  close: () => Promise<void>;
}

/** A server on the same database acting as `identity` (a second user, or a restart). */
export async function serverAs(h: Harness, identity: LocalIdentity): Promise<UserServer> {
  const ai = createAiModule({
    adapters: h.fake.adapters(),
    now: () => h.clock.now,
    deployment: 'embedded',
  });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: h.handle.db,
    modules: [mailWithCommands(), ai.module],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  return {
    identity,
    ai,
    app,
    getJson: (url) => getJson(app, url),
    close: () => app.close(),
  };
}

export async function getJson(
  app: Awaited<ReturnType<typeof createServer>>,
  url: string,
): Promise<{ status: number; body: unknown }> {
  const response = await app.inject({ method: 'GET', url });
  return { status: response.statusCode, body: response.json<unknown>() };
}
