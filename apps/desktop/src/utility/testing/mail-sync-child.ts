// SPDX-License-Identifier: AGPL-3.0-only

// Test child for mail-durability.test.ts: the utility process's database runtime and the mail
// sync engine in a plain Node process, syncing one Gmail mailbox from a fake reached over HTTP
// (`GMAIL_BASE`). After every sync run it prints what is committed, as one JSON line:
// `{"mailboxId","messages","pageToken"}`. The parent kills it with SIGKILL mid-sync.
import { loadServerConfig } from '@cophrase/config';
import {
  createMailModule,
  createMailSync,
  createMailbox,
  type CredentialProvider,
} from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { bootServer } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { openUtilityDatabase } from '../embedded-runtime.ts';

const dataDir = process.env.MAIL_CHILD_DATA_DIR!;
const base = process.env.GMAIL_BASE!;

/** Every provider request goes to the parent's fake, path and query unchanged. */
const fetchToFake: typeof globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  return globalThis.fetch(new Request(`${base}${url.pathname}${url.search}`, request));
};

/** The fake accepts any bearer token. */
const credentials: CredentialProvider = {
  getCredentials: () =>
    Promise.resolve({ kind: 'oauth', accessToken: 'child-token', expiresAt: null }),
  refresh: () => Promise.resolve({ kind: 'oauth', accessToken: 'child-token', expiresAt: null }),
  markInvalid: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};

const sync = createMailSync({
  credentials,
  adapters: { fetch: fetchToFake, gmail: { sleep: () => Promise.resolve() } },
  buckets: { gmail: { capacity: 100_000, refillPerSecond: 100_000 } },
  // The fake has no per-minute quota. With the ledger on, sync stops after its first minute's
  // share (about 120 messages) and waits on an unref'd timer, so this process, with nothing else
  // keeping its event loop alive, exits with an unsettled top-level await instead of syncing.
  gmailQuota: false,
  runBudgetMs: 1_000,
  // Bodies are not part of this test.
  bodyPrefetchDays: 0,
});
const modules = [createMailModule({ sync })];
const silent = { info: () => {}, warn: () => {}, error: () => {} };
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
const identity = server.localIdentity!;
const [existing] = await db.select({ id: mailboxes.id }).from(mailboxes);
const mailboxId =
  existing?.id ??
  (await db.transaction((tx) =>
    createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider: 'gmail',
      address: 'user@cophrase.test',
      capabilities: {
        multiLabel: true,
        categories: false,
        folders: false,
        serverSearch: true,
        write: false,
      },
      authMethod: 'oauth',
    }),
  ));

for (;;) {
  const { delayMs } = await sync.engine.syncMailbox(db, mailboxId);
  const [row] = (
    (await db.execute(sql`
      select (select count(*) from mail.messages)::int as messages,
             (select backfill_state->'listing'->>'pageToken' from mail.sync_states
              where mailbox_id = ${mailboxId} and folder_id is null) as "pageToken"`)) as {
      rows: { messages: number; pageToken: string | null }[];
    }
  ).rows;
  process.stdout.write(`${JSON.stringify({ mailboxId, ...row })}\n`);
  if (delayMs !== 0) break;
}
await server.close();
await database.close();
process.exit(0);
