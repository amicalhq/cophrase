// SPDX-License-Identifier: AGPL-3.0-only

// First paint and change-feed order (sync side), on PGlite with the embedded server:
// - first paint: after linking a Gmail mailbox of 100k messages (the Gmail fake), the 50 newest
//   Inbox threads are committed and their thread upserts are in the change feed before any
//   other folder, label or body work starts, within 10 s of link completion;
// - during the initial sync that follows, thread-list reads stay under 150 ms p95;
// - incremental changes appear within one poll interval (small mailbox, always runs).
// The 100k part is slow and runs only with PERF=1
// (`PERF=1 pnpm --filter @cophrase/mail exec vitest run test/first-paint.test.ts`).
import { loadServerConfig } from '@cophrase/config';
import type { ThreadListResponse } from '@cophrase/contracts';
import {
  runInteractive,
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
} from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import type { Id } from '@cophrase/ids';
import {
  FAKE_ACCESS_TOKEN,
  GmailFake,
  populateLargeMailbox,
} from '@cophrase/mail-providers/gmail/fake';
import {
  createJobRunner,
  createServer,
  moduleMigrations,
  localServerIdentity,
} from '@cophrase/server';
import { inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { createKeyCipher } from '../src/broker/secrets.ts';
import { createSelfBroker } from '../src/broker/self-broker.ts';
import { createMailModule, mailModule } from '../src/module.ts';
import { OAuthClientResolver } from '../src/oauth/clients.ts';
import { threads } from '../src/schema.ts';
import { createMailSync, type MailSync, type MailSyncOptions } from '../src/sync/index.ts';
import { allChanges } from './helpers.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const DESKTOP_CLIENT = { clientId: 'desktop-client.apps.test', clientSecret: 'desktop-not-secret' };
const REDIRECT = 'http://127.0.0.1:53111/callback';
const FIRST_PAINT_THREADS = 50;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

interface Harness {
  handle: DatabaseHandle;
  identity: LocalIdentity;
  gmail: GmailFake;
  app: FastifyInstance;
  sync: MailSync;
  broker: ReturnType<typeof createSelfBroker>;
  fetch: typeof globalThis.fetch;
  link(): Promise<Id<'mbx'>>;
  inbox(limit?: number, after?: string): Promise<ThreadListResponse>;
  close(): Promise<void>;
}

/**
 * The embedded server with the mail module, the self broker and the sync engine, all talking
 * to one Gmail fake (its OAuth server included). `onRequest` sees every provider request first.
 */
async function harness(
  gmail: GmailFake,
  syncOptions: Omit<MailSyncOptions, 'credentials'>,
  onRequest: (request: Request) => Promise<void> = () => Promise.resolve(),
): Promise<Harness> {
  const handle = await createTestPglite({ modules: moduleMigrations([mailModule]) });
  const identity = await ensureLocalIdentity(handle.db);
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    await onRequest(request.clone());
    return gmail.handle(request);
  };
  const cipher = createKeyCipher(randomBytes(32));
  const broker = createSelfBroker({
    cipher,
    clients: new OAuthClientResolver({ builtIn: { 'google-desktop': DESKTOP_CLIENT }, cipher }),
    fetch,
  });
  const sync = createMailSync({
    ...syncOptions,
    credentials: broker,
    adapters: { fetch, gmail: { sleep: () => Promise.resolve() } },
  });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [createMailModule({ sync, linking: { broker, publicUrl: 'http://localhost:8080' } })],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  const post = async <T>(url: string, payload: object) => {
    const response = await app.inject({ method: 'POST', url, payload });
    expect(response.statusCode).toBe(200);
    return response.json<T>();
  };
  return {
    handle,
    identity,
    gmail,
    app,
    sync,
    broker,
    fetch,
    async link() {
      const started = await post<{ flowId: string; authorizeUrl: string }>(
        '/v1/mail/oauth/gmail/start',
        { client: 'desktop', redirectUri: REDIRECT },
      );
      const back = new URL(gmail.oauth.authorize(started.authorizeUrl));
      const { mailboxId } = await post<{ mailboxId: Id<'mbx'> }>('/v1/mail/oauth/complete', {
        flowId: started.flowId,
        state: back.searchParams.get('state'),
        code: back.searchParams.get('code'),
      });
      return mailboxId;
    },
    // Renderer requests run in the interactive lane in the desktop utility process.
    inbox: (limit = FIRST_PAINT_THREADS, after) =>
      runInteractive(async () => {
        const response = await app.inject({
          url: `/v1/mail/threads?view=inbox&limit=${limit}${after ? `&after=${after}` : ''}`,
        });
        expect(response.statusCode).toBe(200);
        return response.json<ThreadListResponse>();
      }),
    async close() {
      await app.close();
      await sync.close();
      await handle.close();
    },
  };
}

/** The fake's newest Inbox threads, from its own listing (thread IDs, newest first). */
async function newestInboxThreads(gmail: GmailFake, count: number): Promise<string[]> {
  const seen: string[] = [];
  let pageToken: string | undefined;
  while (seen.length < count) {
    const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
    url.searchParams.set('labelIds', 'INBOX');
    url.searchParams.set('maxResults', '500');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const response = await gmail.fetch(url, {
      // Before linking the fake accepts its default token.
      headers: { authorization: `Bearer ${FAKE_ACCESS_TOKEN}` },
    });
    const body = (await response.json()) as {
      messages?: { threadId: string }[];
      nextPageToken?: string;
    };
    for (const ref of body.messages ?? []) {
      if (!seen.includes(ref.threadId)) seen.push(ref.threadId);
      if (seen.length === count) break;
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return seen;
}

/** First-paint work: profile, labels, the Inbox listing and its metadata gets. */
function isFirstPaintRequest(request: Request): boolean {
  const url = new URL(request.url);
  if (url.hostname === 'oauth2.googleapis.com') return true;
  const path = url.pathname.replace(/^.*\/gmail\/v1\/users\/[^/]+\//, '');
  if (path === 'profile' || path === 'labels') return true;
  if (path === 'messages') return url.searchParams.getAll('labelIds').join(',') === 'INBOX';
  if (/^messages\/[^/]+$/.test(path)) return url.searchParams.get('format') === 'full';
  return false;
}

let open: Harness | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe.skipIf(!process.env.PERF)('first paint of a 100k-message Gmail mailbox (PGlite)', () => {
  it('commits and emits the 50 newest Inbox threads first, within 10 s of linking', async () => {
    const report: Record<string, string> = {};
    const gmail = new GmailFake({
      oauth: { clients: [{ ...DESKTOP_CLIENT, redirectUris: 'loopback' }] },
    });
    const loadStart = performance.now();
    const summary = populateLargeMailbox(gmail, {
      count: Number(process.env.MAIL_PERF_MESSAGES ?? 100_000),
      newest: new Date(Date.now() - 60_000),
    });
    report.fake = `${summary.count} messages, ${summary.threads} threads, ${summary.inbox} in Inbox, loaded in ${Math.round(performance.now() - loadStart)} ms`;

    let linkedAt = 0;
    // Set from the request hook (closures, so not narrowed by the checker).
    const seen: { firstOther?: { path: string; at: number }; snapshot?: Promise<void> } = {};
    const stop = new AbortController();
    let checkFirstPaint: () => Promise<void> = () => Promise.resolve();
    const h = (open = await harness(
      gmail,
      // Production defaults: token bucket, page size, 20 s run budget.
      {},
      async (request) => {
        if (!linkedAt || seen.firstOther || isFirstPaintRequest(request)) return;
        const url = new URL(request.url);
        seen.firstOther = { path: `${url.pathname}${url.search}`, at: performance.now() };
        // The engine waits for this request: the database is exactly as first paint left it.
        seen.snapshot = checkFirstPaint();
        await seen.snapshot;
        stop.abort(new Error('first paint measured'));
        throw new TypeError('fetch failed');
      },
    ));
    const expected = await newestInboxThreads(gmail, FIRST_PAINT_THREADS);
    expect(expected).toHaveLength(FIRST_PAINT_THREADS);

    let committed: Record<string, unknown> = {};
    checkFirstPaint = async () => {
      const elapsed = performance.now() - linkedAt;
      const page = await h.inbox(FIRST_PAINT_THREADS);
      const ids = page.threads.map((thread) => thread.id);
      const rows =
        ids.length === 0
          ? []
          : await h.handle.db
              .select({ id: threads.id, providerThreadId: threads.providerThreadId })
              .from(threads)
              .where(inArray(threads.id, ids));
      const emitted = new Set(
        (await allChanges(h.app, '&entity=thread'))
          .filter((change) => change.op === 'upsert')
          .map((change) => change.entityId),
      );
      const counts = (
        (await h.handle.db.execute(sql`
          select (select count(*) from mail.message_bodies)::int as bodies,
                 (select count(*) from mail.messages)::int as messages`)) as {
          rows: { bodies: number; messages: number }[];
        }
      ).rows[0]!;
      committed = {
        elapsed,
        listed: page.threads.length,
        providerThreads: rows.map((row) => row.providerThreadId),
        emitted: ids.filter((id) => emitted.has(id)).length,
        ...counts,
      };
    };

    const mailboxId = await h.link();
    linkedAt = performance.now();
    await h.sync.engine
      .syncMailbox(h.handle.db, mailboxId, { signal: stop.signal })
      .catch((error: unknown) => {
        if (!stop.signal.aborted) throw error;
      });
    await seen.snapshot;

    expect(seen.firstOther).toBeDefined();
    const result = committed as {
      elapsed: number;
      listed: number;
      providerThreads: string[];
      emitted: number;
      bodies: number;
      messages: number;
    };
    report['first paint'] =
      `${Math.round(result.elapsed)} ms after link, ${result.messages} messages committed, next request ${seen.firstOther!.path.slice(0, 80)}`;
    process.stderr.write(
      `\nfirst paint (PGlite)\n${Object.entries(report)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join('\n')}\n`,
    );
    expect(result.elapsed).toBeLessThan(10_000);
    expect(result.listed).toBe(FIRST_PAINT_THREADS);
    expect(result.providerThreads.sort()).toEqual([...expected].sort());
    // Every first-paint thread already went out on the change feed.
    expect(result.emitted).toBe(FIRST_PAINT_THREADS);
    // No body work and no listing beyond the first-paint pages (≤ 4 × 50 messages).
    expect(result.bodies).toBe(0);
    expect(result.messages).toBeLessThanOrEqual(4 * FIRST_PAINT_THREADS);
  }, 600_000);

  it('keeps thread-list reads under 150 ms p95 during the initial sync', async () => {
    const gmail = new GmailFake({
      oauth: { clients: [{ ...DESKTOP_CLIENT, redirectUris: 'loopback' }] },
    });
    populateLargeMailbox(gmail, {
      count: Number(process.env.MAIL_PERF_MESSAGES ?? 100_000),
      newest: new Date(Date.now() - 60_000),
    });
    // No provider quota: the engine writes as fast as the fake answers (harder than real Gmail).
    const h = (open = await harness(gmail, {
      buckets: { gmail: { capacity: 100_000, refillPerSecond: 100_000 } },
      runBudgetMs: 5_000,
    }));
    const mailboxId = await h.link();
    const duration = Number(process.env.MAIL_PERF_SYNC_MS ?? 60_000);
    const until = performance.now() + duration;
    let syncing = true;
    const engine = (async () => {
      try {
        while (performance.now() < until) {
          const { delayMs } = await h.sync.engine.syncMailbox(h.handle.db, mailboxId);
          if (delayMs !== 0) break;
        }
      } finally {
        syncing = false;
      }
    })();
    const first: number[] = [];
    const deep: number[] = [];
    let cursor: string | null = null;
    while (syncing) {
      let start = performance.now();
      const page = await h.inbox(50);
      first.push(performance.now() - start);
      // A scroll position further down, as far as the sync has got.
      start = performance.now();
      const next = await h.inbox(50, cursor ?? page.next ?? undefined);
      deep.push(performance.now() - start);
      cursor = next.next ?? page.next;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await engine;
    const synced = (
      (await h.handle.db.execute(sql`select count(*)::int as n from mail.messages`)) as {
        rows: { n: number }[];
      }
    ).rows[0]!.n;
    const stats = h.handle.runtime?.scheduler.stats();
    const all = [...first, ...deep];
    process.stderr.write(
      `\nthread list during initial sync (PGlite, ${Math.round(duration / 1000)} s, ${synced} messages synced)\n` +
        `  first window p95: ${p95(first).toFixed(1)} ms (${first.length} reads)\n` +
        `  deeper window p95: ${p95(deep).toFixed(1)} ms\n` +
        `  all reads p95: ${p95(all).toFixed(1)} ms, max ${Math.max(...all).toFixed(1)} ms\n` +
        (stats
          ? `  interactive wait p95: ${stats.interactive.waitP95Ms.toFixed(1)} ms; background hold p95: ${stats.background.holdP95Ms.toFixed(1)} ms\n`
          : ''),
    );
    expect(synced).toBeGreaterThan(1_000);
    expect(p95(all)).toBeLessThan(150);
  }, 600_000);
});

describe('incremental sync after linking (PGlite)', () => {
  it('shows a new message within one poll interval', async () => {
    const POLL_MS = 1_000;
    const gmail = new GmailFake({
      oauth: { clients: [{ ...DESKTOP_CLIENT, redirectUris: 'loopback' }] },
    });
    for (let i = 0; i < 20; i += 1) {
      gmail.insertMessage(
        {
          from: { email: 'alice@example.test' },
          to: [{ email: gmail.address }],
          subject: `Seed ${i}`,
          date: new Date(Date.now() - (i + 1) * 3_600_000),
          text: `Body ${i}`,
        },
        { labelIds: ['INBOX'] },
      );
    }
    const h = (open = await harness(gmail, { pollIntervalMs: POLL_MS }));
    const runner = createJobRunner({ db: h.handle.db, jobs: h.sync.jobs, pollIntervalMs: 50 });
    await h.link();
    await runner.start();
    try {
      await expect
        .poll(async () => (await h.inbox(100)).threads.length, { timeout: 20_000 })
        .toBe(20);
      // Let the initial sync settle into polling (bodies prefetched, status ready).
      await expect
        .poll(
          async () =>
            (
              (await h.handle.db.execute(sql`select status from mail.mailboxes limit 1`)) as {
                rows: { status: string }[];
              }
            ).rows[0]?.status,
          { timeout: 20_000 },
        )
        .toBe('ready');
      const inserted = performance.now();
      gmail.insertMessage(
        {
          from: { email: 'bob@example.test' },
          to: [{ email: gmail.address }],
          subject: 'Arrives while polling',
          date: new Date(),
          text: 'New mail',
        },
        { labelIds: ['INBOX', 'UNREAD'] },
      );
      await expect
        .poll(async () => (await h.inbox(5)).threads.map((thread) => thread.subject), {
          timeout: POLL_MS * 3 * TIMING_SCALE,
          interval: 20,
        })
        .toContain('Arrives while polling');
      const elapsed = performance.now() - inserted;
      // One poll interval, plus the runner's pickup and the run itself.
      expect(elapsed).toBeLessThan(POLL_MS + 500 * TIMING_SCALE);
    } finally {
      await runner.stop();
    }
  });
});
