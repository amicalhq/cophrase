// SPDX-License-Identifier: AGPL-3.0-only

// Push sync test harness: a server outside the app (`deployment: 'remote'`, local identity)
// with the mail module and push on, the Gmail, Graph and Google Calendar fakes behind one fetch,
// Pub/Sub's push fake, and a `deliver` that hands the fakes' notifications to the server in process.
import { loadServerConfig } from '@cophrase/config';
import { jobs, type DatabaseHandle, ensureLocalIdentity, type LocalIdentity } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { GoogleCalendarFake } from '@cophrase/mail-providers/google-calendar/fake';
import { FAKE_GRAPH_BASE_URL, GraphFake } from '@cophrase/mail-providers/graph/fake';
import { PubSubPushFake, type Deliver } from '@cophrase/mail-providers/push/fakes';
import { createEventHub, createServer, type EventHub, localServerIdentity } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createMailModule } from '../src/module.ts';
import type { PushSettings } from '../src/push/service.ts';
import { createMailbox } from '../src/repository.ts';
import { providerSubscriptions } from '../src/schema.ts';
import { createMailSync, type MailSync, type MailSyncOptions } from '../src/sync/index.ts';
import { CAPABILITIES, FakeCredentials } from './sync-helpers.ts';
import { UNPACED_BUCKETS } from './helpers.ts';

export const PUBLIC_URL = 'https://mail.example.test';
export const GMAIL_AUDIENCE = `${PUBLIC_URL}/v1/push/gmail`;
export const GMAIL_SERVICE_ACCOUNT = 'gmail-push@push-project.iam.gserviceaccount.com';
export const GMAIL_TOPIC = 'projects/push-project/topics/gmail';

export interface Log {
  warnings: Array<{ obj: object; message: string | undefined }>;
  infos: Array<{ obj: object; message: string | undefined }>;
  warn: (obj: object, message?: string) => void;
  info: (obj: object, message?: string) => void;
}

export function collectingLog(): Log {
  const log: Log = {
    warnings: [],
    infos: [],
    warn: (obj, message) => log.warnings.push({ obj, message }),
    info: (obj, message) => log.infos.push({ obj, message }),
  };
  return log;
}

export interface PushHarness {
  handle: DatabaseHandle;
  identity: LocalIdentity;
  app: FastifyInstance;
  events: EventHub;
  sync: MailSync;
  credentials: FakeCredentials;
  gmail: GmailFake;
  graph: GraphFake;
  calendar: GoogleCalendarFake;
  pubsub: PubSubPushFake;
  deliver: Deliver;
  /** Moves the push clock (renewal and lapse) without touching the fakes or the database. */
  advance(ms: number): void;
  /** The push and sync clock. */
  now(): number;
  addMailbox(
    provider: 'gmail' | 'microsoft',
    options?: { address?: string; services?: Array<'mail' | 'calendar'> },
  ): Promise<Id<'mbx'>>;
  rows(mailboxId: Id<'mbx'>): Promise<Array<typeof providerSubscriptions.$inferSelect>>;
  queued(kind: string, mailboxId: Id<'mbx'>): Promise<Array<typeof jobs.$inferSelect>>;
  close(): Promise<void>;
}

/** Hands a fetch Request to the server under test (`app.inject`) and returns its answer. */
export function injector(app: FastifyInstance): Deliver {
  return async (request) => {
    const url = new URL(request.url);
    const body = Buffer.from(await request.arrayBuffer());
    const response = await app.inject({
      method: request.method as 'POST',
      url: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(request.headers),
      ...(body.length > 0 ? { payload: body } : {}),
    });
    const empty = response.statusCode === 204 || response.rawPayload.length === 0;
    return new Response(empty ? null : new Uint8Array(response.rawPayload), {
      status: response.statusCode,
      headers: { 'content-type': String(response.headers['content-type'] ?? '') },
    });
  };
}

export async function pushHarness(
  handle: DatabaseHandle,
  options: { push?: Partial<PushSettings>; sync?: Partial<MailSyncOptions> } = {},
): Promise<PushHarness> {
  let offset = 0;
  const now = () => Date.now() + offset;
  const credentials = new FakeCredentials();
  const identity = await ensureLocalIdentity(handle.db);
  const events = createEventHub({ debounceMs: 1 });
  const gmail = new GmailFake({ address: 'user@cophrase.test' });
  const graph = new GraphFake({ address: 'user@cophrase.test', now });
  const calendar = new GoogleCalendarFake({
    address: 'user@cophrase.test',
    accessToken: FAKE_ACCESS_TOKEN,
    now,
  });
  gmail.push.now = now;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(FAKE_GRAPH_BASE_URL)) return graph.fetch(input, init);
    if (url.includes('/calendar/v3/')) return calendar.fetch(input, init);
    return gmail.fetch(input, init);
  };
  const pubsub = new PubSubPushFake({
    endpoint: GMAIL_AUDIENCE,
    audience: GMAIL_AUDIENCE,
    serviceAccount: GMAIL_SERVICE_ACCOUNT,
  });
  const sync = createMailSync({
    credentials,
    pollIntervalMs: 60_000,
    gmailQuota: false,
    buckets: UNPACED_BUCKETS,
    adapters: {
      fetch,
      gmail: { sleep: () => Promise.resolve() },
      graph: { baseUrl: FAKE_GRAPH_BASE_URL, sleep: () => Promise.resolve() },
    },
    ...options.sync,
    push: {
      publicUrl: PUBLIC_URL,
      gmail: {
        topic: GMAIL_TOPIC,
        audience: GMAIL_AUDIENCE,
        serviceAccount: GMAIL_SERVICE_ACCOUNT,
        jwksUrl: pubsub.jwksUrl,
      },
      fetch,
      jwksFetch: pubsub.fetch,
      baseUrls: { graph: FAKE_GRAPH_BASE_URL },
      debounceMs: 50,
      now,
      ...options.push,
    },
  });
  // The providers post to the push settings' public URL, which the routes never compare.
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [createMailModule({ sync })],
    deployment: 'remote',
    localIdentityPolicy: { allowed: true },
    serverIdentity: localServerIdentity('remote', { allowed: true }, identity),
    events,
    heartbeatMs: 60_000,
  });
  const deliver = injector(app);
  graph.subscriptions.deliver = deliver;
  calendar.push.deliver = deliver;
  pubsub.deliver = deliver;
  return {
    handle,
    identity,
    app,
    events,
    sync,
    credentials,
    gmail,
    graph,
    calendar,
    pubsub,
    deliver,
    advance(ms) {
      offset += ms;
    },
    now,
    async addMailbox(provider, extra = {}) {
      const id = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: identity.organizationId,
          ownerUserId: identity.userId,
          provider,
          address: extra.address ?? 'user@cophrase.test',
          capabilities: CAPABILITIES[provider],
          authMethod: 'oauth',
          status: 'ready',
          ...(extra.services ? { services: extra.services } : {}),
        }),
      );
      credentials.setOAuth(id, provider === 'gmail' ? FAKE_ACCESS_TOKEN : graph.accessToken);
      return id;
    },
    rows(mailboxId) {
      return handle.db
        .select()
        .from(providerSubscriptions)
        .where(eq(providerSubscriptions.mailboxId, mailboxId));
    },
    queued(kind, mailboxId) {
      return handle.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, kind),
            eq(jobs.status, 'queued'),
            sql`${jobs.payload}->>'mailboxId' = ${mailboxId}`,
          ),
        );
    },
    async close() {
      await app.close();
      events.close();
      await sync.close();
    },
  };
}
