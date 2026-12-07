// SPDX-License-Identifier: AGPL-3.0-only

// Labeling test setup on top of the AI harness: a Gmail-like mailbox with system labels, seeded
// messages, app labels created through the mail label commands, a colleague with their own server
// view, a classify script answering by label name, and a job drain for backfills.
import { loadServerConfig } from '@cophrase/config';
import type { ClassifyRequest, CommandResponse, LabelDefinition } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, type LocalIdentity, members, users } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import mailModule, { createMailbox, upsertFolders, upsertMessages } from '@cophrase/mail';
import { messageBodies, messages } from '@cophrase/mail/schema';
import {
  createJobRunner,
  createServer,
  type RequestContext,
  localServerIdentity,
} from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { createAiModule } from '../src/index.ts';
import { AI_BACKFILL_JOB } from '../src/labeling/index.ts';
import type { Harness } from './helpers.ts';

type ProviderMessage = Parameters<typeof upsertMessages>[2][number];
type ProviderFolder = Parameters<typeof upsertFolders>[2][number];

const folder = (providerId: string, systemId: string | null, name = providerId): ProviderFolder =>
  ({
    providerId,
    name,
    parentProviderId: null,
    type: systemId ? 'system' : 'user',
    systemId,
    isFolder: false,
  }) as ProviderFolder;

export const FOLDERS: ProviderFolder[] = [
  folder('INBOX', 'inbox'),
  folder('SENT', 'sent'),
  folder('SPAM', 'spam'),
  folder('TRASH', 'trash'),
  folder('DRAFT', 'draft'),
  folder('CATEGORY_PROMOTIONS', 'category_promotions'),
  folder('Label_1', null, 'Projects'),
];

export interface Mailbox {
  id: Id<'mbx'>;
  organizationId: Id<'org'>;
  address: string;
}

export async function addMailbox(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  address = `${newId('usr')}@example.com`,
): Promise<Mailbox> {
  const id = await handle.db.transaction((tx) =>
    createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider: 'gmail',
      address,
      capabilities: {
        multiLabel: true,
        categories: true,
        folders: false,
        serverSearch: true,
        write: true,
      },
      authMethod: 'oauth',
      status: 'ready',
    }),
  );
  const mailbox = { id, organizationId: identity.organizationId };
  await handle.db.transaction((tx) => upsertFolders(tx, mailbox, FOLDERS));
  return { ...mailbox, address };
}

let sequence = 0;

export interface SeedInput extends Partial<Omit<ProviderMessage, 'placements'>> {
  folders?: string[];
  body?: string;
  ageDays?: number;
  /** Stored as ingest would (the List-Id header). */
  listId?: string;
}

/** Stores one message (and its body); returns its ids. */
export async function seed(
  handle: DatabaseHandle,
  mailbox: Mailbox,
  now: number,
  input: SeedInput = {},
): Promise<{ messageId: Id<'msg'>; threadId: Id<'thr'>; providerMessageId: string }> {
  sequence += 1;
  const { folders, body, ageDays, listId, ...rest } = input;
  const providerMessageId = rest.providerMessageId ?? `lm${sequence}-${newId('msg').slice(-6)}`;
  const message = {
    providerMessageId,
    providerThreadId: `t-${providerMessageId}`,
    rfcMessageId: `<${providerMessageId}@example.com>`,
    inReplyTo: null,
    references: [],
    from: { name: 'Alice Example', email: 'alice@example.com' },
    to: [{ email: mailbox.address }],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: `Subject ${providerMessageId}`,
    snippet: `Snippet ${providerMessageId}`,
    internalDate: new Date(now - (ageDays ?? 0) * 86_400_000 - sequence * 1000),
    unread: true,
    starred: false,
    draft: false,
    attachments: [],
    sizeEstimate: 1000,
    providerVersion: null,
    ...rest,
    placements: (folders ?? ['INBOX']).map((folderProviderId) => ({ folderProviderId })),
  };
  const result = await handle.db.transaction((tx) => upsertMessages(tx, mailbox, [message]));
  const messageId = result.messageIds.get(providerMessageId)!;
  if (listId) await handle.db.update(messages).set({ listId }).where(eq(messages.id, messageId));
  if (body !== undefined) {
    await handle.db.insert(messageBodies).values({
      messageId,
      organizationId: mailbox.organizationId,
      mailboxId: mailbox.id,
      text: body,
      html: null,
      contentHash: newId('msg'),
    });
  }
  const [row] = await handle.db.select().from(messages).where(eq(messages.id, messageId));
  return { messageId, threadId: row!.threadId!, providerMessageId };
}

/** An AI label definition. */
export function aiDefinition(
  instruction: string,
  extra: Partial<Extract<LabelDefinition, { kind: 'ai' }>> = {},
): LabelDefinition {
  return { kind: 'ai', instruction, threshold: 0.7, examples: [], appliesTo: 'received', ...extra };
}

/** Creates an app label through `mail.label.create`; returns its id (throws when refused). */
export async function createLabel(
  command: (type: string, payload: object) => Promise<CommandResponse>,
  name: string,
  definition: LabelDefinition | null,
): Promise<Id<'lbl'>> {
  const id = newId('lbl');
  const response = await command('mail.label.create', { id, name, definition });
  if (response.status !== 'applied') throw new Error(`label refused: ${JSON.stringify(response)}`);
  return id;
}

/** Classify answers by label name; names missing from `p` get no answer (a failed label). */
export function answerByName(
  p: Record<string, number>,
): (request: ClassifyRequest) => { id: string; p: number }[] {
  return (request) =>
    request.questions.flatMap((q) => (q.name in p ? [{ id: q.id, p: p[q.name]! }] : []));
}

/** A colleague in the same organization. */
export async function colleague(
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

export function contextOf(identity: LocalIdentity): RequestContext {
  return {
    deployment: 'embedded',
    userId: identity.userId,
    organizationId: identity.organizationId,
    actor: `user:${identity.userId}`,
    authMethod: 'local',
    role: 'owner',
  };
}

/** A second server on the same database whose local identity is `identity`. */
export async function serverAs(h: Harness, identity: LocalIdentity) {
  const ai = createAiModule({
    adapters: h.fake.adapters({ nativeClassify: true }),
    now: () => h.clock.now,
    deployment: 'embedded',
  });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: h.handle.db,
    modules: [mailModule, ai.module],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  const command = async (type: string, payload: object, id: Id<'cmd'> = newId('cmd')) =>
    (
      await app.inject({ method: 'POST', url: '/v1/commands', payload: { id, type, payload } })
    ).json<CommandResponse>();
  return { app, ai, command };
}

/** Runs queued backfill jobs until none is due. */
export async function drainBackfills(h: Harness): Promise<number> {
  const runner = createJobRunner({
    db: h.handle.db,
    jobs: { [AI_BACKFILL_JOB]: h.ai.module.jobs![AI_BACKFILL_JOB]! },
    runCommand: h.app.cophrase.runCommand,
    deriveCommandId: h.app.cophrase.deriveCommandId,
  });
  return runner.drain();
}

export async function queuedBackfills(h: Harness) {
  return h.handle.db.select().from(jobs).where(eq(jobs.kind, AI_BACKFILL_JOB));
}
