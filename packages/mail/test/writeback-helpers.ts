// SPDX-License-Identifier: AGPL-3.0-only

// Harness for triage and write-back tests: a mail app with the sync engine whose adapter is a
// ScriptedProvider, a controllable clock, seeding through the repository, commands over HTTP,
// write-back runs, and the outbox invariant check.
import { loadServerConfig } from '@cophrase/config';
import type { CommandResponse } from '@cophrase/contracts';
import {
  type DatabaseHandle,
  ensureLocalIdentity,
  jobs,
  type LocalIdentity,
  notifications,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { ProviderFolder, ProviderMessage } from '@cophrase/mail-providers';
import { createServer, localServerIdentity } from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { createMailModule } from '../src/module.ts';
import {
  createMailbox,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import {
  labels,
  mailboxes,
  messageLabels,
  messages,
  threadStates,
  threads,
  writebackOps,
} from '../src/schema.ts';
import { createMailSync, type MailSync } from '../src/sync/index.ts';
import { runWriteback, type WritebackRunResult } from '../src/writeback/job.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { message as fixture, UNPACED_BUCKETS } from './helpers.ts';
import { FakeCredentials } from './sync-helpers.ts';
import { ScriptedProvider } from './writeback-fake.ts';

export const LABEL_FOLDERS: ProviderFolder[] = [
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
LABEL_FOLDERS.push(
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
    name: 'Receipts',
    parentProviderId: null,
    type: 'user',
    systemId: null,
    isFolder: false,
  },
);

export const FOLDER_FOLDERS: ProviderFolder[] = [
  ['inbox', 'inbox'],
  ['archive', 'archive'],
  ['deleteditems', 'trash'],
  ['junkemail', 'spam'],
  ['sentitems', 'sent'],
  ['projects', null],
].map(([providerId, systemId]) => ({
  providerId: providerId!,
  name: providerId!,
  parentProviderId: null,
  type: systemId ? ('system' as const) : ('user' as const),
  systemId: (systemId ?? null) as ProviderFolder['systemId'],
  isFolder: true,
  uidValidity: '1',
}));

export type Applied = Extract<CommandResponse, { status: 'applied' }>;

export interface Harness {
  handle: DatabaseHandle;
  identity: LocalIdentity;
  app: FastifyInstance;
  sync: MailSync;
  clock: { now: number };
  provider: ScriptedProvider;
  credentials: FakeCredentials;
  mailbox: MailboxRef;
  /** Seeds a provider message locally (and at the fake). Returns its ids. */
  seed(
    fixture?: Partial<ProviderMessage> & {
      folders?: (string | { folderProviderId: string; uid?: string })[];
    },
  ): Promise<{
    messageId: Id<'msg'>;
    threadId: Id<'thr'>;
    providerMessageId: string;
  }>;
  /** Provider data arriving through sync (the reconciler). */
  providerUpsert(messages: ProviderMessage[], options?: { incremental?: boolean }): Promise<void>;
  /** Posts a command and expects it applied. */
  command(type: string, payload: unknown, id?: Id<'cmd'>): Promise<Applied>;
  /** One write-back run at `clock.now` (+ `afterMs`, which also advances the clock). */
  writeback(afterMs?: number, token?: string): Promise<WritebackRunResult>;
  /** Lines every run logged (`info` and `debug`), oldest first. */
  logs: { level: 'info' | 'debug' | 'warn'; obj: Record<string, unknown>; message?: string }[];
  /** Test hook passed to every run (see `WritebackDeps.afterSettlesQueued`). */
  afterSettlesQueued: (() => Promise<void>) | null;
  labelId(providerId: string): Promise<Id<'lbl'>>;
  close(): Promise<void>;
}

export async function harness(
  handle: DatabaseHandle,
  model: 'labels' | 'folders',
  options: { write?: boolean } = {},
): Promise<Harness> {
  const identity = await ensureLocalIdentity(handle.db);
  const clock = { now: Date.parse('2026-11-03T12:00:00Z') };
  const provider = new ScriptedProvider(model);
  const credentials = new FakeCredentials();
  const sync = createMailSync({
    credentials,
    createAdapter: () => provider.adapter(),
    now: () => clock.now,
    writeback: { random: () => 0.5 },
    buckets: UNPACED_BUCKETS,
  });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [createMailModule({ sync })],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  const providerName = model === 'labels' ? 'gmail' : 'microsoft';
  const id = await handle.db.transaction((tx) =>
    createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider: providerName,
      address: `${newId('usr')}@cophrase.test`,
      capabilities: {
        multiLabel: model === 'labels',
        categories: false,
        folders: model === 'folders',
        serverSearch: true,
        write: options.write ?? true,
      },
      authMethod: 'oauth',
      status: 'ready',
    }),
  );
  credentials.setOAuth(id, 'token');
  const mailbox = { id, organizationId: identity.organizationId };
  await handle.db.transaction((tx) =>
    upsertFolders(tx, mailbox, model === 'labels' ? LABEL_FOLDERS : FOLDER_FOLDERS),
  );
  const inbox = model === 'labels' ? 'INBOX' : 'inbox';
  // Every run gets its own lease token, like successive job claims.
  let runs = 0;
  const h: Harness = {
    handle,
    identity,
    app,
    sync,
    clock,
    provider,
    credentials,
    mailbox,
    async seed(input = {}) {
      const { folders, ...rest } = input;
      const m = fixture({ ...rest, folders: folders ?? [inbox] });
      provider.add(m.providerMessageId, {
        unread: m.unread,
        starred: m.starred,
        folders: m.placements.map((p) => p.folderProviderId),
      });
      const result = await handle.db.transaction((tx) => upsertMessages(tx, mailbox, [m]));
      const messageId = result.messageIds.get(m.providerMessageId)!;
      const [row] = await handle.db.select().from(messages).where(eq(messages.id, messageId));
      return { messageId, threadId: row!.threadId!, providerMessageId: m.providerMessageId };
    },
    async providerUpsert(list, extra = {}) {
      await handle.db.transaction((tx) =>
        upsertMessages(tx, mailbox, list, {
          ...(model === 'folders' ? { coveredFolders: [] } : {}),
          ...extra,
        }),
      );
    },
    async command(type, payload, commandId = newId('cmd')) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: commandId, type, payload: payload as object },
      });
      expect(response.statusCode).toBeLessThan(500);
      const body = response.json<CommandResponse>();
      expect(body).toMatchObject({ status: 'applied' });
      return body as Applied;
    },
    async writeback(afterMs = 0, token = `lease-${(runs += 1)}`) {
      clock.now += afterMs;
      return runWriteback(
        handle.db,
        id,
        {
          adapterFor: (db, row) => sync.engine.adapterFor(db, row),
          notifier: platformNotifier,
          now: () => clock.now,
          random: () => 0.5,
          afterSettlesQueued: () => h.afterSettlesQueued?.() ?? Promise.resolve(),
        },
        {
          lease: { token },
          log: {
            warn: (obj, message) => h.logs.push({ level: 'warn', obj: obj as never, message }),
            info: (obj, message) => h.logs.push({ level: 'info', obj: obj as never, message }),
            debug: (obj, message) => h.logs.push({ level: 'debug', obj: obj as never, message }),
          },
        },
      );
    },
    logs: [],
    afterSettlesQueued: null,
    async labelId(providerId) {
      const [row] = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(and(eq(labels.mailboxId, id), eq(labels.providerId, providerId)));
      return row!.id;
    },
    async close() {
      await app.close();
      await sync.close();
      await handle.db.delete(mailboxes);
      await handle.db.delete(jobs);
      await handle.db.delete(notifications);
    },
  };
  return h;
}

/**
 * The outbox invariant: an attribute is pending iff a queued or in-flight write op targets it.
 * Flags both ways; memberships: every pending membership is backed by an op on that label (or a
 * move from or to it), and every label op's membership is pending.
 */
export async function expectInvariant(h: Harness): Promise<void> {
  const ops = (
    await h.handle.db.select().from(writebackOps).where(eq(writebackOps.mailboxId, h.mailbox.id))
  ).filter((op) => op.kind !== 'settle');
  const rows = await h.handle.db
    .select()
    .from(messages)
    .where(eq(messages.mailboxId, h.mailbox.id));
  const memberships = await h.handle.db
    .select()
    .from(messageLabels)
    .where(eq(messageLabels.mailboxId, h.mailbox.id));
  const has = (messageId: string, attribute: string) =>
    ops.some((op) => op.messageId === messageId && op.attribute === attribute);
  for (const row of rows) {
    for (const flag of ['unread', 'starred'] as const) {
      const pending = row[`${flag}ProviderState`] === 'pending';
      expect({ message: row.id, flag, pending }).toEqual({
        message: row.id,
        flag,
        pending: has(row.id, flag),
      });
    }
  }
  for (const membership of memberships) {
    const pending = membership.providerState !== 'synced';
    const backed =
      has(membership.messageId, `label:${membership.labelId}`) ||
      ops.some(
        (op) =>
          op.kind === 'move' &&
          op.messageId === membership.messageId &&
          (op.labelId === membership.labelId || op.fromLabelId === membership.labelId),
      );
    // Pending implies an op (the converse is checked per op below).
    const report = { label: membership.labelId, message: membership.messageId, pending };
    expect({ ...report, backed: pending ? backed : true }).toEqual({ ...report, backed: true });
  }
  for (const op of ops) {
    if (op.kind === 'move') {
      const state = (labelId: string | null) =>
        memberships.find((m) => m.messageId === op.messageId && m.labelId === labelId)
          ?.providerState ?? 'none';
      // The source is leaving; the destination is arriving, unless a later move leaves it too.
      expect({ op: op.id, from: state(op.fromLabelId) }).toEqual({
        op: op.id,
        from: 'pending_remove',
      });
      const leftAgain = ops.some(
        (other) =>
          other.kind === 'move' &&
          other.messageId === op.messageId &&
          other.fromLabelId === op.labelId,
      );
      expect({ op: op.id, to: state(op.labelId) }).toEqual({
        op: op.id,
        to: leftAgain ? 'pending_remove' : 'pending_add',
      });
    }
    if (op.attribute.startsWith('label:')) {
      const labelId = op.attribute.slice(6);
      const membership = memberships.find(
        (m) => m.messageId === op.messageId && m.labelId === labelId,
      );
      // A pending add has a row; a pending remove keeps its row as pending_remove.
      expect(membership?.providerState ?? 'none').not.toBe('synced');
    }
  }
}

export async function opsOf(h: Harness) {
  return h.handle.db.select().from(writebackOps).where(eq(writebackOps.mailboxId, h.mailbox.id));
}

export async function membershipOf(h: Harness, messageId: Id<'msg'>, providerId: string) {
  const labelId = await h.labelId(providerId);
  const [row] = await h.handle.db
    .select()
    .from(messageLabels)
    .where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, labelId)));
  return row?.providerState ?? null;
}

export async function messageRow(h: Harness, messageId: Id<'msg'>) {
  const [row] = await h.handle.db.select().from(messages).where(eq(messages.id, messageId));
  return row!;
}

export async function threadRow(h: Harness, threadId: Id<'thr'>) {
  const [row] = await h.handle.db.select().from(threads).where(eq(threads.id, threadId));
  return row!;
}

export async function threadState(h: Harness, threadId: Id<'thr'>) {
  const [row] = await h.handle.db
    .select()
    .from(threadStates)
    .where(eq(threadStates.threadId, threadId));
  return row;
}

export async function notificationsOf(h: Harness) {
  return h.handle.db.select().from(notifications);
}

/** Runs write-back until nothing is due now (settles included). */
export async function drain(h: Harness, afterMs = 3000): Promise<void> {
  await h.writeback(afterMs);
  for (let round = 0; round < 5; round += 1) {
    const due = (await opsOf(h)).filter((op) => op.dueAt.getTime() <= h.clock.now);
    if (due.length === 0) return;
    await h.writeback(0);
  }
}
