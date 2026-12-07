// SPDX-License-Identifier: AGPL-3.0-only

// Test-only diagnostics, served on the debug port when the app runs under end-to-end tests.
// They read state the tests assert on (migrations, raw secret rows); they are never served
// in normal runs.
import type { FakeAiProvider, FakeReply } from '@cophrase/ai/testing';
import { AI_COMMANDS, SETTINGS_COMMANDS, defaultUserSetting } from '@cophrase/contracts';
import { migrationsTableFor, MIGRATIONS_SCHEMA, trustedScope, type Database } from '@cophrase/db';
import { isId, newId, type Id } from '@cophrase/ids';
import {
  createMailbox,
  upsertFolders,
  upsertMessages,
  type SecretCipher as MailSecretCipher,
} from '@cophrase/mail';
import type { InProcessDispatcher } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { RpcHandlers } from '../shared/rpc.ts';
import type { UtilityDatabase } from './embedded-runtime.ts';
import type { SecretStore } from './secret-store.ts';

/** Rows of a raw query; both drivers return `{ rows }`. */
function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

/**
 * Applied migrations per module. A module without migrations (one that only adds jobs, routes or
 * hooks) has no journal table and counts 0.
 */
export async function migrationCounts(
  db: Database,
  ids: readonly string[],
): Promise<Record<string, number>> {
  const migrations: Record<string, number> = {};
  for (const id of ids) {
    const name = migrationsTableFor(id);
    const [exists] = rowsOf<{ found: boolean }>(
      await db.execute(
        sql`select to_regclass(${`${MIGRATIONS_SCHEMA}.${name}`}) is not null as found`,
      ),
    );
    if (!exists?.found) {
      migrations[id] = 0;
      continue;
    }
    const [row] = rowsOf<{ count: number }>(
      await db.execute(
        sql`select count(*)::int as count from ${sql.identifier(MIGRATIONS_SCHEMA)}.${sql.identifier(name)}`,
      ),
    );
    migrations[id] = Number(row?.count ?? 0);
  }
  return migrations;
}

export function diagnostics(options: {
  db: Database;
  moduleIds: readonly string[];
  firstRun: boolean;
  dataDir: string;
  database: UtilityDatabase;
  secretStore: SecretStore;
  localUserId: string;
  organizationId: string;
  /** The mail module's cipher (seeding an IMAP password like linking stores it). */
  mailCipher: MailSecretCipher;
  dispatcher: InProcessDispatcher;
  /** End-to-end builds: the scripted model provider AI calls go to. */
  fakeAi?: FakeAiProvider;
}): RpcHandlers {
  const { db, secretStore } = options;
  return {
    async status() {
      return {
        firstRun: options.firstRun,
        dataDir: options.dataDir,
        pid: process.pid,
        migrations: await migrationCounts(db, ['core', ...options.moduleIds]),
      };
    },
    /** The embedded runtime: rebuild report, lane statistics, WAL since the last checkpoint. */
    async runtime() {
      const { database } = options;
      return {
        created: database.created,
        recovery: database.recovery ?? null,
        backupsDir: database.backupsDir,
        walSinceCheckpoint: await database.maintenance.walSinceCheckpoint(),
        lanes: database.handle.runtime?.scheduler.stats(),
      };
    },
    /** A table's main relation file, relative to the data directory (corruption tests). */
    async relationPath(params: { table: string }) {
      const [row] = rowsOf<{ path: string }>(
        await db.execute(sql`select pg_relation_filepath(${params.table}::regclass) as path`),
      );
      return row?.path;
    },
    /** Writes a local-data backup now (normally every 15 minutes) if local data changed. */
    async backupNow() {
      return options.database.backups.backupNow();
    },
    /** A provider on the fake and AI settings pointing every tier at it. */
    async aiSetup() {
      // Release builds compile this branch (and the testing import) out.
      if (!COPHRASE_E2E_BUILD || !options.fakeAi) {
        throw new Error('No fake AI provider in this build');
      }
      const { fakeAiSettings } = await import('@cophrase/ai/testing');
      const command = async (type: string, payload: unknown) => {
        const response = await options.dispatcher.request({
          method: 'POST',
          path: '/v1/commands',
          body: { id: newId('cmd'), type, payload },
        });
        const body = response.body as { status?: string };
        if (body.status !== 'applied') throw new Error(`${type} was refused`);
      };
      const id = newId('aip');
      await command(AI_COMMANDS.createProvider, {
        id,
        providerType: 'openai',
        displayName: 'Fake provider',
        apiKey: 'test-key-not-real',
      });
      await command(SETTINGS_COMMANDS.update, { key: 'ai', value: fakeAiSettings(id) });
      return id;
    },
    /** The next model calls answer with `replies`, in order. */
    aiScript(params: { replies: FakeReply[] }) {
      if (!COPHRASE_E2E_BUILD || !options.fakeAi) {
        throw new Error('No fake AI provider in this build');
      }
      options.fakeAi.on().replies(...params.replies);
      return null;
    },
    /**
     * The performance test's mailbox (`e2e/perf.spec.ts`): one IMAP mailbox (a closed port, so
     * sync fails fast and quietly) whose Inbox holds `count` single-message threads, written
     * from index `from`. Called in chunks: one call stays well under the RPC timeout.
     */
    async seedPerfMailbox(params: { mailboxId?: string; from: number; count: number }) {
      if (!COPHRASE_E2E_BUILD) throw new Error('Perf seeding is end-to-end only');
      const organizationId = trustedScope(options.organizationId as Id<'org'>);
      const mailboxId =
        (params.mailboxId as Id<'mbx'> | undefined) ??
        (await db.transaction(async (tx) => {
          const id = await createMailbox(tx, {
            organizationId,
            ownerUserId: options.localUserId as Id<'usr'>,
            provider: 'imap',
            address: 'sam@perf.example.test',
            displayName: 'Perf',
            status: 'ready',
            capabilities: {
              multiLabel: false,
              categories: false,
              folders: true,
              serverSearch: true,
              write: true,
              send: true,
            },
            authMethod: 'password',
            providerConfig: {
              imap: { host: '127.0.0.1', port: 9, security: 'tls' },
              smtp: { host: '127.0.0.1', port: 9, security: 'tls' },
              username: 'sam',
            },
          });
          await upsertFolders(tx, { id, organizationId }, [
            {
              providerId: 'INBOX',
              name: 'INBOX',
              parentProviderId: null,
              type: 'system',
              systemId: 'inbox',
              isFolder: true,
            },
          ]);
          return id;
        }));
      if (!params.mailboxId) {
        // Launch straight to the Inbox (Home shows on launch by default): the test times the inbox.
        const response = await options.dispatcher.request({
          method: 'POST',
          path: '/v1/commands',
          body: {
            id: newId('cmd'),
            type: SETTINGS_COMMANDS.update,
            payload: {
              key: 'home',
              value: { ...defaultUserSetting('home'), showOnLaunch: false },
            },
          },
        });
        const body = response.body as { status?: string };
        if (body.status !== 'applied') throw new Error('home settings were refused');
      }
      const mailbox = { id: mailboxId, organizationId };
      const now = Date.now();
      for (let start = params.from; start < params.from + params.count; start += 100) {
        const end = Math.min(start + 100, params.from + params.count);
        const batch = Array.from({ length: end - start }, (_, k) => {
          const i = start + k;
          const sender = i % 500;
          return {
            providerMessageId: `<perf-${i}@seed.example>`,
            providerThreadId: `perf-t-${i}`,
            rfcMessageId: `<perf-${i}@seed.example>`,
            inReplyTo: null,
            references: [],
            from: { name: `Sender ${sender}`, email: `sender${sender}@perf.example.test` },
            to: [{ name: 'Sam', email: 'sam@perf.example.test' }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: `Quarterly update ${i}: numbers, plans and the next review`,
            snippet: `Message ${i}. A short preview line of the body, long enough to fill a row.`,
            internalDate: new Date(now - i * 60_000),
            unread: i % 3 === 0,
            starred: i % 50 === 0,
            draft: false,
            placements: [{ folderProviderId: 'INBOX' }],
            attachments: [],
            sizeEstimate: 4000,
            providerVersion: null,
          };
        });
        await db.transaction((tx) => upsertMessages(tx, mailbox, batch));
      }
      return mailboxId;
    },
    async capabilities() {
      const response = await options.dispatcher.request({
        method: 'GET',
        path: '/v1/capabilities',
      });
      return response.body;
    },
    async putSecret(params: { kind: string; plaintext: string }) {
      return secretStore.put({
        owner: options.localUserId,
        kind: params.kind,
        plaintext: params.plaintext,
      });
    },
    async getSecret(params: { id: string }) {
      if (!isId(params.id, 'sec')) throw new Error('Not a secret id');
      return secretStore.get(params.id);
    },
    /** The stored row as hex, so a test can check that no plaintext reached the database. */
    async rawSecret(params: { id: string }) {
      const [row] = rowsOf<{ hex: string; key_version: number }>(
        await db.execute(
          sql`select encode(ciphertext, 'hex') as hex, key_version from secrets where id = ${params.id}`,
        ),
      );
      return row ? { ciphertextHex: row.hex, keyVersion: row.key_version } : undefined;
    },
  };
}
