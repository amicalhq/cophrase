// SPDX-License-Identifier: AGPL-3.0-only

// Reconciliation after a cursor expired when more local messages have to be checked than one
// query or state write should hold: the sweep walks them by a stable key, in small steps, and
// resumes from where it stopped.
import type { DatabaseHandle } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { GraphFake } from '@cophrase/mail-providers/graph/fake';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { syncStates } from '../src/schema.ts';
import { createMailSync } from '../src/sync/index.ts';
import { DRIVERS, createMailDatabase, syncStateOf } from './helpers.ts';
import { liveMessages, mailboxRow, syncHarness, type SyncHarness } from './sync-helpers.ts';

const me = { name: 'Test User', email: 'user@cophrase.test' };
const alice = { name: 'Alice', email: 'alice@example.test' };
const GHOSTS = 5_001;

function input(n: number, date: Date) {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date,
    text: `Plain body ${n}`,
    html: `<p>HTML body ${n}</p>`,
    messageId: `<sweep-${n}-${date.getTime()}@cophrase.test>`,
  };
}

function urlOf(request: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof request === 'string') return request;
  return request instanceof URL ? request.href : request.url;
}

/**
 * `count` local copies of a stored message at its timestamp, with its memberships: mail that was
 * synced earlier and is gone at the provider.
 */
async function seedGhosts(
  handle: DatabaseHandle,
  templateProviderId: string,
  count: number,
): Promise<void> {
  const result = await handle.db.execute(sql`
    select column_name from information_schema.columns
    where table_schema = 'mail' and table_name = 'messages' and is_generated = 'NEVER'
      and column_name not in ('id', 'provider_message_id', 'rfc_message_id')`);
  const names = (result as { rows: { column_name: string }[] }).rows;
  const list = sql.join(
    names.map((row) => sql.identifier(row.column_name)),
    sql`, `,
  );
  await handle.db.execute(sql`
    insert into mail.messages (id, provider_message_id, ${list})
    select 'msg_' || lpad(i::text, 26, '0'), 'ghost-' || i, ${list}
    from mail.messages t, generate_series(1, ${count}::int) i
    where t.provider_message_id = ${templateProviderId}`);
  await handle.db.execute(sql`
    insert into mail.message_labels (message_id, label_id, mailbox_id, provider_state)
    select 'msg_' || lpad(i::text, 26, '0'), l.label_id, l.mailbox_id, l.provider_state
    from mail.message_labels l
    join mail.messages t on t.id = l.message_id
    cross join generate_series(1, ${count}::int) i
    where t.provider_message_id = ${templateProviderId}`);
}

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`bulk deletion on the Gmail fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;
    let clock: number;
    let requestCost: number;
    /** Runs before a request is served (a provider that starts failing). */
    let beforeRequest: (url: string) => void;
    let options: NonNullable<Parameters<typeof syncHarness>[1]>;

    async function setUp() {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      clock = Date.now();
      requestCost = 0;
      beforeRequest = () => undefined;
      const fetch: typeof globalThis.fetch = (request, init) => {
        beforeRequest(urlOf(request));
        clock += requestCost;
        return fake.fetch(request, init);
      };
      options = {
        adapters: { fetch, gmail: { sleep: () => Promise.resolve() } },
        pageSize: 40,
        gmailQuota: false,
        now: () => clock,
        // Pacing is not what these tests look at, and 5,000 gets would take minutes of it.
        buckets: { gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 } },
      };
      harness = await syncHarness(handle, options);
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
    }
    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    it('removes all of a bulk deletion beyond the local page size, at equal timestamps', async () => {
      await setUp();
      const date = new Date(Date.now() - 3_600_000);
      const template = fake.insertMessage(input(1, date));
      await harness.runUntilIdle(mailboxId);
      await seedGhosts(handle, template, GHOSTS);
      expect(await liveMessages(handle, mailboxId)).toHaveLength(GHOSTS + 1);

      fake.deleteMessage(template);
      fake.expireHistory();
      await harness.runUntilIdle(mailboxId, 1000);
      await harness.runUntilIdle(mailboxId);

      expect(await liveMessages(handle, mailboxId)).toEqual([]);
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');
    });

    it('keeps what is left after a partial deletion, also at the same timestamp', async () => {
      await setUp();
      const date = new Date(Date.now() - 3_600_000);
      const kept: string[] = [];
      for (let i = 0; i < 30; i += 1) kept.push(fake.insertMessage(input(i, date)));
      kept.push(fake.insertMessage(input(30, new Date(date.getTime() - 60_000))));
      await harness.runUntilIdle(mailboxId);
      await seedGhosts(handle, kept[0]!, GHOSTS);

      fake.expireHistory();
      await harness.runUntilIdle(mailboxId, 1000);

      const live = (await liveMessages(handle, mailboxId)).map((row) => row.providerMessageId);
      expect(live.sort()).toEqual([...kept].sort());
    });

    it('resumes a sweep after a restart without starting over', async () => {
      await setUp();
      const date = new Date(Date.now() - 3_600_000);
      const template = fake.insertMessage(input(1, date));
      await harness.runUntilIdle(mailboxId);
      await seedGhosts(handle, template, GHOSTS);
      fake.deleteMessage(template);
      fake.expireHistory();

      // The process dies after 3,000 re-checks.
      let checks = 0;
      let dead = false;
      beforeRequest = (url) => {
        if (!url.includes('/messages/ghost-')) return;
        checks += 1;
        if (checks === 3_000) {
          dead = true;
          throw new Error('process died');
        }
      };
      for (let i = 0; i < 400 && !dead; i += 1) {
        await harness.sync.engine.syncMailbox(handle.db, mailboxId);
      }
      expect(dead).toBe(true);
      expect((await liveMessages(handle, mailboxId)).length).toBeLessThan(GHOSTS);

      const restarted = createMailSync({ credentials: harness.credentials, ...options });
      for (let i = 0; i < 1000; i += 1) {
        const { delayMs } = await restarted.engine.syncMailbox(handle.db, mailboxId);
        if (delayMs !== 0) break;
      }
      await restarted.close();

      expect(await liveMessages(handle, mailboxId)).toEqual([]);
      // A restart repeats at most the step it was in, not the messages already checked.
      expect(checks).toBeLessThanOrEqual(GHOSTS + 200);
    });

    it('stores a bounded sweep state and keeps moving within short runs', async () => {
      await setUp();
      const date = new Date(Date.now() - 3_600_000);
      const template = fake.insertMessage(input(1, date));
      await harness.runUntilIdle(mailboxId);
      await seedGhosts(handle, template, GHOSTS);
      fake.deleteMessage(template);
      fake.expireHistory();
      requestCost = 100;

      let largest = 0;
      let runs = 0;
      for (; runs < 2000; runs += 1) {
        const { delayMs } = await harness.sync.engine.syncMailbox(handle.db, mailboxId);
        const state = (await syncStateOf(handle.db, mailboxId))?.backfillState;
        largest = Math.max(largest, JSON.stringify(state ?? {}).length);
        if (delayMs !== 0) break;
      }

      expect(await liveMessages(handle, mailboxId)).toEqual([]);
      expect(largest).toBeLessThan(64 * 1024);
      expect(runs).toBeGreaterThan(1);
    });

    it('finishes a saved listing that holds all its candidates in one list', async () => {
      await setUp();
      const date = new Date(Date.now() - 3_600_000);
      const template = fake.insertMessage(input(1, date));
      await harness.runUntilIdle(mailboxId);
      await seedGhosts(handle, template, 1_200);
      const state = await syncStateOf(handle.db, mailboxId);
      const candidates = Array.from({ length: 1_200 }, (_, i) => `ghost-${i + 1}`);
      const listing = { mode: 'reconcile', pageToken: null, upper: null, candidates, pages: 0 };
      await handle.db
        .update(syncStates)
        .set({ status: 'reconciling', backfillState: { phase: 'listing', listing } })
        .where(eq(syncStates.id, state!.id));

      await harness.runUntilIdle(mailboxId, 100);

      const live = await liveMessages(handle, mailboxId);
      expect(live.map((row) => row.providerMessageId)).toEqual([template]);
    });
  });

  describe.runIf(driver.enabled)(`bulk deletion on the Graph fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let harness: SyncHarness;

    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    it('sweeps a folder beyond the local page size and leaves other folders alone', async () => {
      handle = await createMailDatabase(driver);
      const fake = new GraphFake();
      harness = await syncHarness(handle, {
        adapters: {
          fetch: fake.fetch,
          graph: { baseUrl: fake.baseUrl, sleep: () => Promise.resolve(), deltaPageSize: 10 },
        },
        pageSize: 10,
        buckets: { microsoft: { capacity: 1_000_000, refillPerSecond: 1_000_000 } },
      });
      const mailboxId = await harness.addMailbox('microsoft');
      harness.credentials.setOAuth(mailboxId, fake.accessToken);
      const projects = fake.createFolder('Projects');
      const date = new Date(Date.now() - 3_600_000);
      const template = await fake.addMessage(input(1, date), projects);
      const elsewhere = await fake.addMessage(input(2, date));
      await harness.runUntilIdle(mailboxId);
      await seedGhosts(handle, template, GHOSTS);

      fake.hardDelete(template);
      fake.expireDeltaTokens();
      await harness.runUntilIdle(mailboxId, 1000);

      const live = await liveMessages(handle, mailboxId);
      expect(live.map((row) => row.providerMessageId)).toEqual([elsewhere]);
    });
  });
}
