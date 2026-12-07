// SPDX-License-Identifier: AGPL-3.0-only

// Fair scheduling inside the 20 s run budget: every folder keeps moving however slow or busy the
// folders before it are, Inbox stays the first folder of every run, and listings and bodies get
// their turn. Time is an injected clock that provider requests advance.
import type { DatabaseHandle } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { GraphFake } from '@cophrase/mail-providers/graph/fake';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { messageBodies, messages } from '../src/schema.ts';
import { createMailSync } from '../src/sync/index.ts';
import { DRIVERS, createMailDatabase, syncStateOf } from './helpers.ts';
import { liveMessages, mailboxRow, recent, syncHarness, type SyncHarness } from './sync-helpers.ts';

const me = { name: 'Test User', email: 'user@cophrase.test' };
const alice = { name: 'Alice', email: 'alice@example.test' };

function input(n: number, date: Date) {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date,
    text: `Plain body ${n}`,
    html: `<p>HTML body ${n}</p>`,
    messageId: `<fair-${n}-${date.getTime()}@cophrase.test>`,
  };
}

function urlOf(request: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof request === 'string') return request;
  return request instanceof URL ? request.href : request.url;
}

/** The folder a Graph delta request reads, or null for any other request. */
function deltaFolder(url: string): string | null {
  const match = /\/mailFolders\/([^/]+)\/messages\/delta/.exec(url);
  return match ? decodeURIComponent(match[1]!) : null;
}

async function subjects(handle: DatabaseHandle, mailboxId: Id<'mbx'>): Promise<Set<string>> {
  return new Set((await liveMessages(handle, mailboxId)).map((row) => row.subject));
}

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`fair folder polling on the Graph fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GraphFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;
    let clock: number;
    /** What one delta request costs on the clock, per folder. */
    let deltaCost: (folder: string) => number;
    /** Runs before a delta request is served (a mailbox that keeps changing, a lost lease). */
    let beforeDelta: (folder: string) => Promise<void>;
    /** Folders whose delta requests were served, in order. */
    let polled: string[];
    /** Answers instead of the fake (a broken folder, an expired token). */
    let intercept: (url: string) => Response | null;
    let options: NonNullable<Parameters<typeof syncHarness>[1]>;

    const run = () => harness.sync.engine.syncMailbox(handle.db, mailboxId);
    const inbox = () => fake.wellKnownId('inbox');
    const hasBody = async (providerMessageId: string) => {
      const rows = await handle.db
        .select({ id: messageBodies.messageId })
        .from(messageBodies)
        .innerJoin(messages, eq(messages.id, messageBodies.messageId))
        .where(eq(messages.providerMessageId, providerMessageId));
      return rows.length > 0;
    };

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GraphFake();
      clock = Date.now();
      deltaCost = () => 0;
      beforeDelta = () => Promise.resolve();
      intercept = () => null;
      polled = [];
      const fetch: typeof globalThis.fetch = async (request, init) => {
        const url = urlOf(request);
        const folder = deltaFolder(url);
        if (folder) {
          await beforeDelta(folder);
          polled.push(folder);
          clock += deltaCost(folder);
        }
        return intercept(url) ?? fake.fetch(request, init);
      };
      options = {
        adapters: {
          fetch,
          graph: { baseUrl: fake.baseUrl, sleep: () => Promise.resolve(), deltaPageSize: 10 },
        },
        pageSize: 10,
        now: () => clock,
        buckets: { microsoft: { capacity: 100_000, refillPerSecond: 100_000 } },
      };
      harness = await syncHarness(handle, options);
      mailboxId = await harness.addMailbox('microsoft');
      harness.credentials.setOAuth(mailboxId, fake.accessToken);
    });
    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    it('polls every folder once and waits for the next interval when nothing is slow', async () => {
      fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      polled = [];

      const result = await run();

      expect(result.delayMs).toBe(60_000);
      expect(polled[0]).toBe(inbox());
      expect(new Set(polled).size).toBe(polled.length);
      expect(polled).toContain(fake.wellKnownId('archive'));
    });

    it('reaches a later folder although every delta request outlasts the budget', async () => {
      const projects = fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      await fake.addMessage(input(1, new Date()), projects);
      deltaCost = () => 21_000;
      polled = [];

      // One run per folder at most: seven system folders and Projects.
      for (let i = 0; i < 8; i += 1) await run();

      expect(polled).toContain(projects);
      expect(await subjects(handle, mailboxId)).toContain('Message 1');
    });

    it('moves past one slow folder in the middle of the pass', async () => {
      const projects = fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      await fake.addMessage(input(1, new Date()), projects);
      const slow = fake.wellKnownId('sentitems');
      deltaCost = (folder) => (folder === slow ? 21_000 : 0);

      for (let i = 0; i < 3; i += 1) await run();

      expect(await subjects(handle, mailboxId)).toContain('Message 1');
    });

    it('keeps Inbox first in every run while the budget goes to slow folders', async () => {
      fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      deltaCost = () => 21_000;

      for (let i = 0; i < 4; i += 1) {
        polled = [];
        const result = await run();
        expect(polled[0]).toBe(inbox());
        // The next slice starts at once: the pass is not done.
        expect(result.delayMs).toBe(0);
      }
    });

    it('gets through hundreds of folders and then rests', async () => {
      const created: string[] = [];
      for (let i = 0; i < 200; i += 1) created.push(fake.createFolder(`Folder ${i}`));
      await harness.runUntilIdle(mailboxId, 2000);
      await fake.addMessage(input(1, new Date()), created.at(-1));
      deltaCost = () => 250; // 200 folders take 50 s: more than two run budgets.
      polled = [];

      const firstOfRun: (string | undefined)[] = [];
      let runs = 0;
      let delayMs: number | null = 0;
      while (delayMs === 0 && runs < 8) {
        const mark = polled.length;
        ({ delayMs } = await run());
        firstOfRun.push(polled[mark]);
        runs += 1;
      }

      for (const folder of created) expect(polled).toContain(folder);
      expect(await subjects(handle, mailboxId)).toContain('Message 1');
      expect(runs).toBeGreaterThan(1);
      expect(delayMs).toBe(60_000);
      expect(new Set(firstOfRun)).toEqual(new Set([inbox()]));
    });

    it('moves on from a consistently active Inbox', async () => {
      const projects = fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      await fake.addMessage(input(1, new Date()), projects);
      let next = 100;
      // More than a delta page arrives before every Inbox round, so Inbox always has more.
      beforeDelta = async (folder) => {
        if (folder !== inbox()) return;
        for (let i = 0; i < 11; i += 1) await fake.addMessage(input(next++, new Date()));
      };
      deltaCost = () => 6_000;

      for (let i = 0; i < 8; i += 1) {
        polled = [];
        await run();
        expect(polled[0]).toBe(inbox());
      }

      expect(await subjects(handle, mailboxId)).toContain('Message 1');
    });

    it('resumes the pass after a restart in the middle of it', async () => {
      fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      deltaCost = () => 21_000;
      polled = [];
      await run();
      await run();
      const done = polled.filter((folder) => folder !== inbox());
      expect(done.length).toBeGreaterThan(0);

      // The lease is lost during the next folder's request, and a new process takes over.
      const abort = new AbortController();
      let lost: string | undefined;
      beforeDelta = (folder) => {
        if (folder !== inbox() && !lost) {
          lost = folder;
          abort.abort(new Error('lease lost'));
        }
        return Promise.resolve();
      };
      await harness.sync.engine
        .syncMailbox(handle.db, mailboxId, { signal: abort.signal })
        .catch(() => undefined);
      expect(lost).toBeDefined();
      beforeDelta = () => Promise.resolve();

      const restarted = createMailSync({ credentials: harness.credentials, ...options });
      polled = [];
      await restarted.engine.syncMailbox(handle.db, mailboxId);
      await restarted.close();

      expect(polled[0]).toBe(inbox());
      expect(done).not.toContain(polled[1]);
      expect(polled[1]).not.toBe(lost);
    });

    it('reconciles an expired cursor in a later folder behind a slow Inbox', async () => {
      const projects = fake.createFolder('Projects');
      const gone = await fake.addMessage(input(1, recent(1)), projects);
      await fake.addMessage(input(2, recent(2)), projects);
      await harness.runUntilIdle(mailboxId);
      fake.hardDelete(gone);
      let expired = false;
      intercept = (url) => {
        if (expired || deltaFolder(url) !== projects || !url.includes('deltatoken')) return null;
        expired = true;
        return Response.json(
          { error: { code: 'syncStateNotFound', message: 'gone' } },
          { status: 410 },
        );
      };
      deltaCost = (folder) => (folder === inbox() ? 21_000 : 0);

      for (let i = 0; i < 10; i += 1) await run();

      expect(expired).toBe(true);
      expect(await subjects(handle, mailboxId)).toEqual(new Set(['Message 2']));
    });

    it('still fetches bodies while polling uses up the budget', async () => {
      await harness.runUntilIdle(mailboxId);
      deltaCost = () => 21_000;
      const id = await fake.addMessage(input(1, new Date()));

      for (let i = 0; i < 3; i += 1) await run();

      const [row] = await handle.db
        .select({ id: messageBodies.messageId })
        .from(messageBodies)
        .innerJoin(messages, eq(messages.id, messageBodies.messageId))
        .where(eq(messages.providerMessageId, id));
      expect(row).toBeDefined();
    });

    it('does not let a failing folder hold back the folders after it', async () => {
      const broken = fake.createFolder('Broken');
      const projects = fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      await fake.addMessage(input(1, new Date()), projects);
      intercept = (url) =>
        deltaFolder(url) === broken
          ? Response.json({ error: { code: 'BadRequest', message: 'broken' } }, { status: 400 })
          : null;

      for (let i = 0; i < 3; i += 1) await run();

      expect(await subjects(handle, mailboxId)).toContain('Message 1');
    });

    const refused = (status: number, headers: Record<string, string> = {}) =>
      Response.json({ error: { code: 'Refused', message: 'refused' } }, { status, headers });

    it('keeps receiving behind a failing Inbox, and the run still counts as failed', async () => {
      const projects = fake.createFolder('Projects');
      await harness.runUntilIdle(mailboxId);
      const first = await fake.addMessage(input(1, new Date()), projects);
      intercept = (url) => (deltaFolder(url) === inbox() ? refused(400) : null);

      const result = await run();

      expect(await subjects(handle, mailboxId)).toContain('Message 1');
      expect(await hasBody(first)).toBe(true);
      expect(result.delayMs).toBe(30_000);
      const state = await syncStateOf(handle.db, mailboxId);
      expect(state).toMatchObject({ errorCode: 'provider', failureCount: 1 });
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('ready');

      for (let i = 0; i < 4; i += 1) await run();
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('error');

      await fake.addMessage(input(2, new Date()), projects);
      await run();
      expect(await subjects(handle, mailboxId)).toContain('Message 2');
    });

    it('polls a failing Inbox once a run', async () => {
      await harness.runUntilIdle(mailboxId);
      intercept = (url) => (deltaFolder(url) === inbox() ? refused(400) : null);
      polled = [];

      await run();

      expect(polled.filter((folder) => folder === inbox())).toHaveLength(1);
    });

    it('runs listings and bodies in the run of a failing folder', async () => {
      const broken = fake.createFolder('Broken');
      const projects = fake.createFolder('Projects');
      const gone = await fake.addMessage(input(1, recent(1)), projects);
      await fake.addMessage(input(2, recent(2)), projects);
      await harness.runUntilIdle(mailboxId);
      fake.hardDelete(gone);
      const fresh = await fake.addMessage(input(3, new Date()));
      let expired = false;
      intercept = (url) => {
        if (deltaFolder(url) === broken) return refused(400);
        if (expired || deltaFolder(url) !== projects || !url.includes('deltatoken')) return null;
        expired = true;
        return Response.json(
          { error: { code: 'syncStateNotFound', message: 'gone' } },
          { status: 410 },
        );
      };

      const result = await run();

      expect(await subjects(handle, mailboxId)).toEqual(new Set(['Message 2', 'Message 3']));
      expect(await hasBody(fresh)).toBe(true);
      expect(result.delayMs).toBe(30_000);
      expect((await syncStateOf(handle.db, mailboxId))?.failureCount).toBe(1);
    });

    it('stops at once when the credential fails in Inbox', async () => {
      await harness.runUntilIdle(mailboxId);
      intercept = (url) => (deltaFolder(url) === inbox() ? refused(401) : null);
      polled = [];

      const result = await run();

      expect(new Set(polled)).toEqual(new Set([inbox()]));
      expect(result.delayMs).toBeNull();
      expect((await mailboxRow(handle, mailboxId))?.status).toBe('reconnect_required');
    });

    it('stops at once when Inbox is rate limited, without counting a failure', async () => {
      await harness.runUntilIdle(mailboxId);
      intercept = (url) =>
        deltaFolder(url) === inbox() ? refused(429, { 'Retry-After': '7' }) : null;
      polled = [];

      const result = await run();

      expect(new Set(polled)).toEqual(new Set([inbox()]));
      expect(result.delayMs).toBe(7_000);
      expect((await syncStateOf(handle.db, mailboxId))?.failureCount).toBe(0);
    });

    it('stops at once when the network is gone, not trying every folder', async () => {
      await harness.runUntilIdle(mailboxId);
      intercept = (url) => {
        if (deltaFolder(url) === inbox()) throw new TypeError('fetch failed');
        return null;
      };
      polled = [];

      const result = await run();

      expect(new Set(polled)).toEqual(new Set([inbox()]));
      expect(result.delayMs).toBe(30_000);
      expect(await syncStateOf(handle.db, mailboxId)).toMatchObject({
        errorCode: 'network',
        failureCount: 1,
      });
    });
  });

  describe.runIf(driver.enabled)(`reserved work on the Gmail fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;
    let clock: number;
    let historyCost: number;

    const run = () => harness.sync.engine.syncMailbox(handle.db, mailboxId);

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      clock = Date.now();
      historyCost = 0;
      const fetch: typeof globalThis.fetch = (request, init) => {
        if (urlOf(request).includes('/history')) clock += historyCost;
        return fake.fetch(request, init);
      };
      harness = await syncHarness(handle, {
        adapters: { fetch, gmail: { sleep: () => Promise.resolve() } },
        pageSize: 40,
        gmailQuota: false,
        now: () => clock,
      });
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
    });
    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    it('runs a reconcile listing and bodies while history polling uses up the budget', async () => {
      const gone = fake.insertMessage(input(1, recent(1)));
      fake.insertMessage(input(2, recent(2)));
      await harness.runUntilIdle(mailboxId);
      fake.deleteMessage(gone);
      fake.expireHistory();
      fake.insertMessage(input(3, new Date()));
      historyCost = 21_000;

      for (let i = 0; i < 5; i += 1) await run();

      expect(await subjects(handle, mailboxId)).toEqual(new Set(['Message 2', 'Message 3']));
      const bodies = await handle.db.select().from(messageBodies);
      expect(bodies.length).toBeGreaterThanOrEqual(3);
    });
  });
}
