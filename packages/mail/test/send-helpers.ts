// SPDX-License-Identifier: AGPL-3.0-only

// Harness for send pipeline tests: a mail app with the sync engine on the Gmail or Graph fake
// (fetch can be wrapped to lose responses), the outgoing sanitizer and an owned blob store, a
// controllable clock, draft rows, commands over HTTP and send runs with their own lease tokens.
import type { DomainEventSink } from '../src/hooks.ts';
import { loadServerConfig } from '@cophrase/config';
import type { CommandResponse } from '@cophrase/contracts';
import {
  jobs,
  notifications,
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createMessageId, REQUESTED_SCOPES } from '@cophrase/mail-providers';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { FAKE_GRAPH_TOKEN, GraphFake } from '@cophrase/mail-providers/graph/fake';
import { createOutgoingSanitizer } from '@cophrase/sanitize';
import {
  BlobService,
  FilesystemBlobStore,
  createPlatformModule,
  createServer,
  localServerIdentity,
} from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { createMailModule } from '../src/module.ts';
import { createMailbox, type MailboxRef } from '../src/repository.ts';
import { draftAttachments, drafts, mailboxes, messages } from '../src/schema.ts';
import { runSend, type SendHooks, type SendRunResult, type SendSettings } from '../src/send/job.ts';
import { createMailSync, type MailSync } from '../src/sync/index.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { FakeCredentials } from './sync-helpers.ts';
import { UNPACED_BUCKETS } from './helpers.ts';

export const ME = { name: 'Me', email: 'me@cophrase.test' };
export const ALICE = { name: 'Alice', email: 'alice@example.test' };

export type Applied = Extract<CommandResponse, { status: 'applied' }>;
export type FetchFn = typeof globalThis.fetch;

/** Wraps fetch: requests for which `lose` answers true reach the server, then the response is lost. */
export interface FetchControl {
  /** Requests matching this lose their response after the server acted (once each). */
  loseAfter: ((url: string, init?: RequestInit) => boolean) | null;
  /** Requests matching this fail like a network error before reaching the server. */
  failBefore: ((url: string, init?: RequestInit) => boolean) | null;
  /** While true, every request fails like a network error before reaching the server. */
  offline: boolean;
  /**
   * The next request matching `match` is answered with `status` (a gateway's 429/503/504), once:
   * `after` lets the server act first (the provider accepted it), otherwise it never arrives.
   */
  respond: {
    match: (url: string, init?: RequestInit) => boolean;
    status: number;
    after: boolean;
    retryAfterSeconds?: number;
  } | null;
}

export interface SendHarness {
  provider: 'gmail' | 'microsoft';
  handle: DatabaseHandle;
  identity: LocalIdentity;
  app: FastifyInstance;
  sync: MailSync;
  clock: { now: number };
  gmail: GmailFake;
  graph: GraphFake;
  fetch: FetchControl;
  credentials: FakeCredentials;
  /** Stores a valid grant (with the scopes a link requests) under this access token. */
  grant(accessToken: string): void;
  blobs: BlobService;
  mailbox: MailboxRef;
  address: string;
  /** Inserts an editing draft (new mail to Alice unless overridden). */
  draft(overrides?: Partial<typeof drafts.$inferInsert>): Promise<Id<'drf'>>;
  draftRow(id: Id<'drf'>): Promise<typeof drafts.$inferSelect>;
  command(type: string, payload: unknown): Promise<CommandResponse>;
  applied(type: string, payload: unknown): Promise<Applied>;
  /** One send run at `clock.now` with a fresh lease token (or `token`). */
  run(options?: {
    token?: string;
    hooks?: SendHooks;
    settings?: SendSettings;
  }): Promise<SendRunResult>;
  /** Runs sync until idle (folders and messages from the fake). */
  syncNow(): Promise<void>;
  /** Messages delivered by the fake. */
  deliveries(): number;
  /** Provider drafts the fake has created so far. */
  draftsCreated(): number;
  /** Local messages carrying this Message-ID (live ones). */
  localCopies(rfcMessageId: string): Promise<(typeof messages.$inferSelect)[]>;
  logs: { level: string; obj: Record<string, unknown>; message?: string }[];
  close(): Promise<void>;
}

export async function sendHarness(
  handle: DatabaseHandle,
  provider: 'gmail' | 'microsoft',
  options: { settings?: SendSettings; domainEvents?: DomainEventSink } = {},
): Promise<SendHarness> {
  const identity = await ensureLocalIdentity(handle.db);
  const clock = { now: Date.parse('2026-11-04T12:00:00Z') };
  const address = `${newId('usr').slice(4, 14)}@cophrase.test`;
  const gmail = new GmailFake({ address, quota: undefined });
  // Draft edits are stamped by the test clock (`lastModifiedDateTime`), as the job sees time.
  const graph = new GraphFake({ address, now: () => clock.now });
  const control: FetchControl = {
    loseAfter: null,
    failBefore: null,
    offline: false,
    respond: null,
  };
  const base: FetchFn = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith(graph.baseUrl) ? graph.fetch(input, init) : gmail.fetch(input, init);
  };
  const wrapped: FetchFn = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (control.offline) throw new TypeError('fetch failed (injected: offline)');
    if (control.failBefore?.(url, init)) {
      control.failBefore = null;
      throw new TypeError('fetch failed (injected, before the request)');
    }
    const respond = control.respond;
    if (respond?.match(url, init)) {
      control.respond = null;
      if (respond.after) await (await base(input, init)).arrayBuffer().catch(() => undefined);
      return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'injected' } }), {
        status: respond.status,
        headers: {
          'content-type': 'application/json',
          ...(respond.retryAfterSeconds !== undefined
            ? { 'retry-after': String(respond.retryAfterSeconds) }
            : {}),
        },
      });
    }
    const response = await base(input, init);
    if (control.loseAfter?.(url, init)) {
      control.loseAfter = null;
      await response.arrayBuffer().catch(() => undefined);
      throw new TypeError('fetch failed (injected, response lost)');
    }
    return response;
  };
  const credentials = new FakeCredentials();
  const root = await mkdtemp(join(tmpdir(), 'cophrase-send-'));
  const blobs = new BlobService({ store: new FilesystemBlobStore({ root }) });
  const sync = createMailSync({
    credentials,
    adapters: {
      fetch: wrapped,
      gmail: { sleep: () => Promise.resolve() },
      graph: { baseUrl: graph.baseUrl, sleep: () => Promise.resolve() },
    },
    pollIntervalMs: 60_000,
    buckets: UNPACED_BUCKETS,
    now: () => clock.now,
  });
  const outgoing = createOutgoingSanitizer();
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [
      createPlatformModule({ blobs }),
      createMailModule({
        sync,
        outgoing,
        blobs,
        now: () => new Date(clock.now),
        ...(options.domainEvents ? { domainEvents: options.domainEvents } : {}),
      }),
    ],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  const id = await handle.db.transaction((tx) =>
    createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider,
      address,
      capabilities: {
        multiLabel: provider === 'gmail',
        categories: provider === 'microsoft',
        folders: provider === 'microsoft',
        serverSearch: true,
        write: true,
        send: true,
        draftSync: 'provider',
      },
      authMethod: 'oauth',
      status: 'syncing',
    }),
  );
  const grant = (accessToken: string) =>
    credentials.current.set(id, {
      kind: 'oauth',
      accessToken,
      expiresAt: null,
      scope: REQUESTED_SCOPES[provider].join(' '),
    });
  grant(provider === 'gmail' ? FAKE_ACCESS_TOKEN : FAKE_GRAPH_TOKEN);
  const mailbox = { id, organizationId: identity.organizationId };
  let runs = 0;
  const h: SendHarness = {
    provider,
    handle,
    identity,
    app,
    sync,
    clock,
    gmail,
    graph,
    fetch: control,
    credentials,
    grant,
    blobs,
    mailbox,
    address,
    async draft(overrides = {}) {
      const draftId = newId('drf');
      await handle.db.insert(drafts).values({
        id: draftId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: id,
        kind: 'new',
        fromAddress: { email: address, name: 'Me' },
        addresses: { to: [ALICE], cc: [], bcc: [] },
        subject: 'Plans',
        bodyHtml: '<p>Hello <b>Alice</b></p>',
        bodyText: 'Hello Alice',
        rfcMessageId: createMessageId(address, clock.now),
        revision: 1,
        ...overrides,
      });
      return draftId;
    },
    async draftRow(draftId) {
      const [row] = await handle.db.select().from(drafts).where(eq(drafts.id, draftId));
      return row!;
    },
    async command(type, payload) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload: payload as object },
      });
      expect(response.statusCode).toBeLessThan(500);
      return response.json<CommandResponse>();
    },
    async applied(type, payload) {
      const body = await h.command(type, payload);
      expect(body, JSON.stringify(body)).toMatchObject({ status: 'applied' });
      return body as Applied;
    },
    async run({ token = `lease-${(runs += 1)}`, hooks, settings } = {}) {
      return runSend(
        handle.db,
        id,
        {
          ...options.settings,
          ...settings,
          random: () => 0.5,
          adapterFor: (db, row) => sync.engine.adapterFor(db, row),
          dropAdapter: (mailboxId) => sync.engine.dropAdapter(mailboxId),
          notifier: platformNotifier,
          now: () => clock.now,
          options: () => ({
            outgoing,
            blobs,
            fetchBody: sync.fetchBody,
            fetchBlob: sync.fetchBlob,
            fetchAttachments: sync.fetchAttachments,
            ...(options.domainEvents ? { domainEvents: options.domainEvents } : {}),
          }),
          ...(hooks ? { hooks } : {}),
        },
        {
          lease: { token },
          log: {
            warn: (obj, message) => h.logs.push({ level: 'warn', obj: obj as never, message }),
            info: (obj, message) => h.logs.push({ level: 'info', obj: obj as never, message }),
          },
        },
      );
    },
    async syncNow() {
      for (let run = 0; run < 50; run += 1) {
        const result = await sync.engine.syncMailbox(handle.db, id);
        if (result.delayMs !== 0) return;
      }
      throw new Error('mailbox never became idle');
    },
    deliveries: () => (provider === 'gmail' ? gmail.deliveries.length : graph.deliveries.length),
    draftsCreated: () => (provider === 'gmail' ? gmail.draftsCreated : graph.draftsCreated),
    async localCopies(rfcMessageId) {
      const rows = await handle.db
        .select()
        .from(messages)
        .where(and(eq(messages.mailboxId, id), eq(messages.rfcMessageId, rfcMessageId)));
      return rows.filter((row) => row.deletedAt === null && !row.draft);
    },
    logs: [],
    async close() {
      await app.close();
      await sync.close();
      await handle.db.delete(draftAttachments);
      await handle.db.delete(drafts);
      await handle.db.delete(mailboxes);
      await handle.db.delete(jobs);
      await handle.db.delete(notifications);
      await rm(root, { recursive: true, force: true });
    },
  };
  await h.syncNow();
  return h;
}

/** `true` for the provider's send request (Gmail `drafts/send`, Graph `/messages/{id}/send`). */
export function isSendRequest(url: string, init?: RequestInit): boolean {
  const method = init?.method ?? 'GET';
  return (
    method === 'POST' &&
    (/\/drafts\/send(\?|$)/.test(url) || /\/messages\/[^/]+\/send(\?|$)/.test(url))
  );
}
