// SPDX-License-Identifier: AGPL-3.0-only

// Durability with mail, on the utility process's database runtime (real PGlite data
// directories under $TMPDIR):
// - a process syncing a Gmail mailbox is killed with SIGKILL mid-sync: everything it reported
//   committed is there after the restart (WAL replay, no rebuild), and sync resumes from the
//   saved listing page token and history cursor instead of starting over;
// - a data directory with a truncated pg_control and mail relation file is rebuilt from the
//   local-data backup: the mailbox and its preferences survive and the mail re-syncs.
import { loadServerConfig } from '@cophrase/config';
import { jobs } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  SYNC_JOB,
  createMailModule,
  createMailSync,
  createMailbox,
  type CredentialProvider,
} from '@cophrase/mail';
import { mailboxPreferences, mailboxes } from '@cophrase/mail/schema';
import { GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { bootServer } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, truncateSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openUtilityDatabase } from './embedded-runtime.ts';

const CHILD = fileURLToPath(new URL('./testing/mail-sync-child.ts', import.meta.url));
const silent = { info: () => {}, warn: () => {}, error: () => {} };
const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

const credentials: CredentialProvider = {
  getCredentials: () => Promise.resolve({ kind: 'oauth', accessToken: 'token', expiresAt: null }),
  refresh: () => Promise.resolve({ kind: 'oauth', accessToken: 'token', expiresAt: null }),
  markInvalid: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cophrase-mail-durability-'));
  roots.push(root);
  return root;
}

/** A Gmail fake (any bearer token) with `count` Inbox messages from the last days. */
function seededFake(count: number): GmailFake {
  const gmail = new GmailFake({ accessToken: null, requestLogLimit: 100_000 });
  const now = Date.now();
  for (let i = 0; i < count; i += 1) {
    gmail.loadMessage(
      {
        from: { email: `sender${i % 50}@example.test` },
        to: [{ email: gmail.address }],
        subject: `Message ${i}`,
        date: new Date(Math.floor((now - (i + 1) * 60_000) / 1000) * 1000),
        text: `Body ${i}`,
      },
      { labelIds: ['INBOX'] },
    );
  }
  gmail.finishLoad();
  return gmail;
}

/** Serves the fake over HTTP for another process, with a little latency per request. */
async function serveFake(gmail: GmailFake, latencyMs: number): Promise<string> {
  const server = createServer((request, response) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    setTimeout(() => {
      gmail
        .handle(new Request(`https://gmail.googleapis.com${request.url}`, { headers }))
        .then(async (reply) => {
          response.writeHead(reply.status, Object.fromEntries(reply.headers));
          response.end(Buffer.from(await reply.arrayBuffer()));
        })
        .catch(() => response.destroy());
    }, latencyMs);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The utility database with the mail module and a sync engine talking to `gmail` directly. */
async function openMail(dataDir: string, gmail: GmailFake) {
  const sync = createMailSync({
    credentials,
    adapters: { fetch: gmail.fetch, gmail: { sleep: () => Promise.resolve() } },
    buckets: { gmail: { capacity: 100_000, refillPerSecond: 100_000 } },
    // The fake has no per-minute quota; the ledger would hold sync for a minute per ~120 messages.
    gmailQuota: false,
    bodyPrefetchDays: 0,
  });
  const modules = [createMailModule({ sync })];
  const database = await openUtilityDatabase({ dataDir, modules, log: silent });
  const server = await bootServer({
    config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: dataDir }),
    deployment: 'embedded',
    modules,
    database: database.handle,
    migrate: false,
    listen: false,
    jobRunner: false,
    logger: false,
  });
  const { db } = database.handle;
  return {
    database,
    server,
    db,
    sync,
    async syncUntilIdle(mailboxId: Id<'mbx'>) {
      for (let run = 0; run < 200; run += 1) {
        if ((await sync.engine.syncMailbox(db, mailboxId)).delayMs !== 0) return;
      }
      throw new Error('sync never became idle');
    },
    async messageSubjects(): Promise<string[]> {
      return rows<{ subject: string }>(
        await db.execute(sql`select subject from mail.messages where deleted_at is null`),
      ).map((row) => row.subject);
    },
    async stop() {
      await server.close();
      await sync.close();
      await database.close();
    },
  };
}

interface ChildReport {
  mailboxId: Id<'mbx'>;
  messages: number;
  pageToken: string | null;
}

describe('mail durability on the utility database runtime', () => {
  it('loses nothing committed when killed mid-sync, and resumes from the saved cursors', async () => {
    const COUNT = 3_000;
    const gmail = seededFake(COUNT);
    const base = await serveFake(gmail, 2);
    const dataDir = join(tempRoot(), 'pglite');

    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, MAIL_CHILD_DATA_DIR: dataDir, GMAIL_BASE: base },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<NodeJS.Signals | number | null>((resolve) =>
      child.once('exit', (code, signal) => resolve(signal ?? code)),
    );
    let last: ChildReport | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      last = JSON.parse(line) as ChildReport;
      // Past first paint and well into the listing: kill it while the next run is writing.
      if (last.messages >= 1_000) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        child.kill('SIGKILL');
        break;
      }
    }
    expect(await exited, stderr).toBe('SIGKILL');
    expect(last, stderr).toBeDefined();
    const reported = last!;
    expect(reported.messages).toBeLessThan(COUNT);

    // New mail while the app was down: only the saved history cursor can find it.
    gmail.insertMessage(
      {
        from: { email: 'late@example.test' },
        to: [{ email: gmail.address }],
        subject: 'Arrived while down',
        date: new Date(),
        text: 'Late',
      },
      { labelIds: ['INBOX'] },
    );

    const second = await openMail(dataDir, gmail);
    try {
      // A crash is WAL replay, not a rebuild.
      expect(second.database.recovery).toBeUndefined();
      const [state] = rows<{ messages: number; pageToken: string | null; cursor: string | null }>(
        await second.db.execute(sql`
          select (select count(*) from mail.messages)::int as messages,
                 backfill_state->'listing'->>'pageToken' as "pageToken", cursor
          from mail.sync_states where mailbox_id = ${reported.mailboxId} and folder_id is null`),
      );
      // Everything reported committed survived (and maybe the batches after it).
      expect(state!.messages).toBeGreaterThanOrEqual(reported.messages);
      expect(state!.pageToken).not.toBeNull();
      expect(state!.cursor).not.toBeNull();

      gmail.requests.length = 0;
      await second.syncUntilIdle(reported.mailboxId);
      // The listing went on from the saved page token; history ran from the saved cursor.
      const listings = gmail.requests.filter(
        (request) => request.path === 'messages' && !request.query.has('labelIds'),
      );
      expect(listings[0]?.query.get('pageToken')).toBe(state!.pageToken);
      const history = gmail.requests.find((request) => request.path === 'history');
      expect(history?.query.get('startHistoryId')).toBe(state!.cursor);
      expect(gmail.requests.some((request) => request.path === 'profile')).toBe(false);

      const subjects = await second.messageSubjects();
      expect(subjects).toHaveLength(COUNT + 1);
      expect(new Set(subjects).size).toBe(COUNT + 1);
      expect(subjects).toContain('Arrived while down');
    } finally {
      await second.stop();
    }
  }, 180_000);

  it('rebuilds a damaged data directory: mailbox preferences survive and mail re-syncs', async () => {
    const COUNT = 300;
    const gmail = seededFake(COUNT);
    const root = tempRoot();
    const dataDir = join(root, 'pglite');

    const first = await openMail(dataDir, gmail);
    const identity = first.server.localIdentity!;
    const mailboxId = await first.db.transaction((tx) =>
      createMailbox(tx, {
        organizationId: identity.organizationId,
        ownerUserId: identity.userId,
        provider: 'gmail',
        address: gmail.address,
        capabilities: {
          multiLabel: true,
          categories: false,
          folders: false,
          serverSearch: true,
          write: false,
        },
        authMethod: 'oauth',
      }),
    );
    await first.db.insert(mailboxPreferences).values({
      userId: identity.userId,
      mailboxId,
      organizationId: identity.organizationId,
      displayName: 'Work mail',
      color: '#0f766e',
      sortOrder: 3,
    });
    await first.syncUntilIdle(mailboxId);
    expect(await first.messageSubjects()).toHaveLength(COUNT);
    const [heap] = rows<{ path: string }>(
      await first.db.execute(sql`select pg_relation_filepath('mail.messages') as path`),
    );
    // Quitting writes the final local-data backup.
    await first.stop();

    truncateSync(join(dataDir, 'global', 'pg_control'), 100);
    truncateSync(join(dataDir, heap!.path), 0);

    const second = await openMail(dataDir, gmail);
    try {
      expect(second.database.recovery).toBeDefined();
      expect(second.database.recovery!.backup).not.toBeNull();
      const [mailbox] = await second.db.select().from(mailboxes);
      expect(mailbox).toMatchObject({ id: mailboxId, status: 'syncing', messageCount: 0 });
      expect(await second.db.select().from(mailboxPreferences)).toMatchObject([
        { mailboxId, displayName: 'Work mail', color: '#0f766e', sortOrder: 3 },
      ]);
      // afterRestore queued a fresh sync; mail comes back from the provider.
      expect(await second.db.select().from(jobs).where(eq(jobs.kind, SYNC_JOB))).toHaveLength(1);
      expect(await second.messageSubjects()).toHaveLength(0);
      await second.syncUntilIdle(mailboxId);
      expect(await second.messageSubjects()).toHaveLength(COUNT);
      const [after] = await second.db.select().from(mailboxes);
      expect(after!.status).toBe('ready');
    } finally {
      await second.stop();
    }
  }, 180_000);
});
