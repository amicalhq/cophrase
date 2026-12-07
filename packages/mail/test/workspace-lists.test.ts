// SPDX-License-Identifier: AGPL-3.0-only

// Lists for a person in several workspaces: inline view queries and `mailboxIds` on thread
// lists and search, label clauses by name resolved per workspace, the rank endpoint against
// list order, `after` cursors and a merged order, and `other` reading the person's splits from
// their home through the registered home settings reader.
import {
  MAIL_COMMANDS,
  defaultUserSetting,
  SearchResponse,
  ThreadListResponse,
  threadSortKey,
  type CommandResponse,
  type ThreadSummary,
  type ViewClause,
  type ViewQueryShape,
} from '@cophrase/contracts';
import {
  notifications,
  userSettings,
  type DatabaseHandle,
  members,
  organizations,
  type LocalIdentity,
} from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { labels, mailboxPreferences, threadStates, threads, views } from '../src/schema.ts';
import { sendCheckInSummaries } from '../src/notify/check-in.ts';
import { createView } from '../src/views/commands.ts';
import { dropMailboxFromViews } from '../src/views/home.ts';
import { readStoredSetting, registerHomeSettings } from '../src/settings.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  changesSince,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

type App = { app: FastifyInstance; identity: LocalIdentity };

async function list(app: FastifyInstance, query: string, start?: string): Promise<ThreadSummary[]> {
  const out: ThreadSummary[] = [];
  let after: string | null = start ?? null;
  for (;;) {
    const { status, body } = await getJson<ThreadListResponse>(
      app,
      `/v1/mail/threads?${query}&limit=4${after ? `&after=${after}` : ''}`,
    );
    expect(status, JSON.stringify(body)).toBe(200);
    const page = ThreadListResponse.parse(body);
    out.push(...page.threads);
    if (!page.next) return out;
    after = page.next;
  }
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const inline = (clauses: ViewClause[]) =>
  `query=${encodeURIComponent(JSON.stringify({ raw: '', clauses } satisfies ViewQueryShape))}`;
const label = (value: string, negated = false): ViewClause => ({ kind: 'label', value, negated });
const unread: ViewClause = { kind: 'is', value: 'unread', negated: false };

async function rank(app: FastifyInstance, query: string, sortKey: string): Promise<number> {
  const { status, body } = await getJson<{ rank: number }>(
    app,
    `/v1/mail/threads/rank?${query}&sortKey=${sortKey}`,
  );
  expect(status, JSON.stringify(body)).toBe(200);
  return body.rank;
}

/** Newest first by `(sortAt, id)`, as lists order and clients merge. */
function compareDesc(a: ThreadSummary, b: ThreadSummary): number {
  return Date.parse(b.sortAt) - Date.parse(a.sortAt) || (a.id < b.id ? 1 : -1);
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`lists across workspaces on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let inA: App;
    let inB: App;
    let gmail: MailboxRef;
    let work: MailboxRef;
    let team: MailboxRef;

    async function command(app: FastifyInstance, type: string, payload: object) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      return response.json<CommandResponse>();
    }

    async function seed(box: MailboxRef, prefix: string) {
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      const base = Date.UTC(2026, 4, 1);
      const batch = Array.from({ length: 14 }, (_, i) =>
        message({
          providerMessageId: `${prefix}${i}`,
          providerThreadId: `${prefix}t${i}`,
          // Pairs share a timestamp (ties inside a mailbox, and across mailboxes and workspaces).
          internalDate: new Date(base + Math.floor(i / 2) * 3_600_000),
          subject: i % 3 === 0 ? `Hello ${prefix} ${i}` : `Notes ${prefix} ${i}`,
          unread: i % 2 === 0,
          starred: i % 4 === 0,
          folders: i % 7 === 6 ? ['SPAM'] : i % 3 === 0 ? ['INBOX', 'Label_1'] : ['INBOX'],
        }),
      );
      await handle.db.transaction((tx) => upsertMessages(tx, box, batch));
    }

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      inA = await createMailApp(handle);
      const teamOrg = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: teamOrg, name: 'Team', slug: teamOrg, createdAt: new Date() });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: teamOrg,
        userId: inA.identity.userId,
        role: 'member',
        createdAt: new Date(),
      });
      inB = await createMailApp(
        handle,
        {},
        { userId: inA.identity.userId, organizationId: teamOrg },
      );
      gmail = await addMailbox(handle, inA.identity, { address: 'me@gmail.example' });
      work = await addMailbox(handle, inA.identity, { address: 'me@work.example' });
      team = await addMailbox(handle, inB.identity, { address: 'me@team.example' });
      await seed(gmail, 'g');
      await seed(work, 'w');
      await seed(team, 't');
    });

    afterAll(async () => {
      await inA?.app.close();
      await inB?.app.close();
      await handle?.close();
    });

    it('lists an inline query like the stored view and split it stands for', async () => {
      const clauses = [label('projects'), unread];
      const id = newId('vw');
      const created = await command(inA.app, MAIL_COMMANDS.createView, {
        id,
        name: 'Projects unread',
        query: { raw: 'label:projects is:unread', clauses },
      });
      expect(created.status).toBe('applied');
      const stored = await list(inA.app, `view=view:${id}`);
      expect(stored.length).toBeGreaterThan(0);
      expect(ids(await list(inA.app, `view=all&${inline(clauses)}`))).toEqual(ids(stored));
      // The view defaults to `all`.
      expect(ids(await list(inA.app, inline(clauses)))).toEqual(ids(stored));
      expect(ids(await list(inA.app, `view=inbox&${inline(clauses)}`))).toEqual(
        ids(await list(inA.app, `view=split:${id}`)),
      );
      const count = await getJson<{ total: number }>(
        inA.app,
        `/v1/mail/threads/count?view=all&${inline(clauses)}`,
      );
      expect(count.body.total).toBe(stored.length);
    });

    it('ANDs an inline query with any other view', async () => {
      const starred = await list(inA.app, 'view=starred');
      const narrowed = await list(inA.app, `view=starred&${inline([unread])}`);
      expect(ids(narrowed)).toEqual(ids(starred.filter((row) => row.unreadCount > 0)));
      expect(narrowed.length).toBeGreaterThan(0);
      const spam = await list(inA.app, 'view=spam');
      expect(spam.length).toBeGreaterThan(0);
      // Spam stays listable: the narrowing leaves spam and trash to the view.
      expect(ids(await list(inA.app, `view=spam&${inline([unread])}`))).toEqual(
        ids(spam.filter((row) => row.unreadCount > 0)),
      );
    });

    it('narrows to mailboxIds, ignoring other workspaces’ mailboxes', async () => {
      const one = await list(inA.app, `view=all&mailboxId=${work.id}`);
      expect(one.length).toBeGreaterThan(0);
      expect(ids(await list(inA.app, `view=all&mailboxIds=${work.id}`))).toEqual(ids(one));
      expect(ids(await list(inA.app, `view=all&mailboxIds=${work.id},${team.id}`))).toEqual(
        ids(one),
      );
      expect(await list(inA.app, `view=all&mailboxIds=${team.id}`)).toEqual([]);
      expect(ids(await list(inB.app, `view=inbox&mailboxIds=${work.id},${team.id}`))).toEqual(
        ids(await list(inB.app, `view=inbox&mailboxId=${team.id}`)),
      );
      expect(
        (await getJson(inA.app, `/v1/mail/threads?mailboxId=${work.id}&mailboxIds=${work.id}`))
          .status,
      ).toBe(400);
      // A label of a mailbox not named lists nothing.
      const [workProjects] = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(sql`${labels.mailboxId} = ${work.id} and ${labels.name} = 'Projects'`);
      expect(await list(inA.app, `view=label:${workProjects!.id}&mailboxIds=${gmail.id}`)).toEqual(
        [],
      );
    });

    it('resolves label clauses by name to the workspace’s own labels', async () => {
      const projects = await handle.db
        .select({ id: labels.id, organizationId: labels.organizationId })
        .from(labels)
        .where(sql`${labels.name} = 'Projects'`);
      const own = (organizationId: string) =>
        new Set<string>(
          projects.filter((row) => row.organizationId === organizationId).map((row) => row.id),
        );
      for (const side of [inA, inB]) {
        const rows = await list(side.app, `view=all&${inline([label('Projects')])}`);
        expect(rows.length).toBeGreaterThan(0);
        const mine = own(side.identity.organizationId);
        expect(rows.every((row) => row.labelIds.some((id) => mine.has(id)))).toBe(true);
      }
      // A label id is meaningful only in its own workspace.
      const fromA = projects.find((row) => row.organizationId === inA.identity.organizationId)!;
      expect(
        await list(
          inB.app,
          `view=all&${inline([{ kind: 'label_id', value: fromA.id, negated: false }])}`,
        ),
      ).toEqual([]);
    });

    it('ranks rows as the list orders them and as after= continues', async () => {
      const scopes = [
        'view=all',
        'view=inbox',
        `view=all&mailboxIds=${gmail.id}`,
        `view=all&${inline([label('projects')])}`,
        `view=starred&${inline([unread])}`,
      ];
      for (const scope of scopes) {
        const rows = await list(inA.app, scope);
        expect(rows.length).toBeGreaterThan(1);
        for (const [index, row] of rows.entries()) {
          const key = threadSortKey(row);
          expect(await rank(inA.app, scope, key)).toBe(index);
          const after = ThreadListResponse.parse(
            (await getJson(inA.app, `/v1/mail/threads?${scope}&limit=1&after=${key}`)).body,
          );
          expect(after.threads[0]?.id).toBe(rows[index + 1]?.id);
        }
        // A key no row has: the rows newer than it.
        const last = rows.at(-1)!;
        const before = threadSortKey({
          id: last.id,
          sortAt: new Date(Date.parse(last.sortAt) - 1).toISOString(),
        });
        expect(await rank(inA.app, scope, before)).toBe(rows.length);
      }
      expect((await getJson(inA.app, '/v1/mail/threads/rank?view=all&sortKey=nope')).status).toBe(
        400,
      );
    });

    it('sums leg ranks into the merged position across workspaces', async () => {
      const legA = await list(inA.app, 'view=inbox');
      const legB = await list(inB.app, 'view=inbox');
      const merged = [...legA, ...legB].sort(compareDesc);
      for (const [position, row] of merged.entries()) {
        const key = threadSortKey(row);
        const sum =
          (await rank(inA.app, 'view=inbox', key)) + (await rank(inB.app, 'view=inbox', key));
        expect(sum).toBe(position);
      }
    });

    it('searches within mailboxIds and an inline view query', async () => {
      const search = async (app: FastifyInstance, extra: string) => {
        const { status, body } = await getJson(app, `/v1/mail/search?q=subject:hello${extra}`);
        expect(status, JSON.stringify(body)).toBe(200);
        return SearchResponse.parse(body).threads;
      };
      const everything = await search(inA.app, '');
      expect(new Set(everything.map((row) => row.mailboxId))).toEqual(new Set([gmail.id, work.id]));
      const onlyWork = await search(inA.app, `&mailboxIds=${work.id},${team.id}`);
      expect(onlyWork.length).toBeGreaterThan(0);
      expect(onlyWork.every((row) => row.mailboxId === work.id)).toBe(true);
      expect(await search(inA.app, `&mailboxIds=${team.id}`)).toEqual([]);
      const unreadHello = await search(inA.app, `&${inline([unread])}`);
      expect(ids(unreadHello)).toEqual(ids(everything.filter((row) => row.unreadCount > 0)));
      const notProjects = await search(inB.app, `&${inline([label('projects', true)])}`);
      expect(notProjects).toEqual([]);
    });

    it('reads the splits of other from the home', async () => {
      const home = inA.identity.organizationId;
      const split = newId('vw');
      expect(
        (
          await command(inA.app, MAIL_COMMANDS.createView, {
            id: split,
            name: 'Projects',
            query: { raw: 'label:projects', clauses: [label('projects')] },
          })
        ).status,
      ).toBe('applied');
      await handle.db.insert(userSettings).values({
        organizationId: home,
        userId: inA.identity.userId,
        key: 'layout',
        value: { splits: [split], showOther: true, sidebar: [] },
      });
      const inboxB = await list(inB.app, 'view=inbox');
      // Without a reader, B has no splits of its own: Other is its whole Inbox.
      expect(ids(await list(inB.app, 'view=other'))).toEqual(ids(inboxB));
      const unregister = registerHomeSettings({
        setting: (db, userId, key) => readStoredSetting(db, { userId, organizationId: home }, key),
        home: () => Promise.resolve(home),
      });
      try {
        const projectsB = new Set(
          ids(await list(inB.app, `view=inbox&${inline([label('projects')])}`)),
        );
        expect(projectsB.size).toBeGreaterThan(0);
        expect(ids(await list(inB.app, 'view=other'))).toEqual(
          ids(inboxB.filter((row) => !projectsB.has(row.id))),
        );
      } finally {
        unregister();
      }
      await handle.db
        .delete(userSettings)
        .where(
          sql`${userSettings.userId} = ${inA.identity.userId} and ${userSettings.key} = 'layout'`,
        );
    });

    /** Runs `fn` with A registered as the person's home. */
    async function inHome<T>(fn: () => Promise<T>): Promise<T> {
      const home = inA.identity.organizationId;
      const unregister = registerHomeSettings({
        setting: (db, userId, key) => readStoredSetting(db, { userId, organizationId: home }, key),
        home: () => Promise.resolve(home),
      });
      try {
        return await fn();
      } finally {
        unregister();
      }
    }

    it('keeps views in the home whatever workspace a command names', async () => {
      await inHome(async () => {
        const id = newId('vw');
        const created = await command(inB.app, MAIL_COMMANDS.createView, {
          id,
          name: 'From B',
          query: { raw: 'label:projects', clauses: [label('projects')] },
          // A colleague-free set: B's and A's mailboxes, and one nobody here can read.
          mailboxIds: [team.id, gmail.id, newId('mbx')],
        });
        expect(created.status, JSON.stringify(created)).toBe('applied');
        const [row] = await handle.db.select().from(views).where(eq(views.id, id));
        expect(row?.organizationId).toBe(inA.identity.organizationId);
        expect(row?.mailboxIds).toEqual([team.id, gmail.id]);
        const homeFeed = await changesSince(handle, inA.identity.organizationId, '0', [
          { type: 'user', id: inA.identity.userId },
        ]);
        expect(homeFeed.changes.some((c) => c.entityId === id && c.op === 'upsert')).toBe(true);
        const teamFeed = await changesSince(handle, inB.identity.organizationId, '0', [
          { type: 'user', id: inA.identity.userId },
        ]);
        expect(teamFeed.changes.some((c) => c.entityId === id)).toBe(false);
        // The view lists in B from the home's row, over B's mailboxes it names.
        expect(ids(await list(inB.app, `view=view:${id}`))).toEqual(
          ids(await list(inB.app, `view=all&mailboxIds=${team.id}&${inline([label('projects')])}`)),
        );
        expect(
          (await command(inB.app, MAIL_COMMANDS.updateView, { id, name: 'Renamed in B' })).status,
        ).toBe('applied');
        expect((await command(inB.app, MAIL_COMMANDS.deleteView, { id })).status).toBe('applied');
        expect(await handle.db.select().from(views).where(eq(views.id, id))).toEqual([]);
      });
    });

    it('takes null (every mailbox) and [] (none), and refuses a token writing the home from B', async () => {
      await inHome(async () => {
        const id = newId('vw');
        const created = await command(inB.app, MAIL_COMMANDS.createView, {
          id,
          name: 'Everything',
          query: { raw: '', clauses: [] },
          mailboxIds: null,
        });
        expect(created.status, JSON.stringify(created)).toBe('applied');
        const stored = async () =>
          (await handle.db.select().from(views).where(eq(views.id, id)))[0]?.mailboxIds;
        expect(await stored()).toBeNull();
        expect(
          (await command(inB.app, MAIL_COMMANDS.updateView, { id, mailboxIds: [] })).status,
        ).toBe('applied');
        expect(await stored()).toEqual([]);
        expect(
          (await command(inB.app, MAIL_COMMANDS.updateView, { id, mailboxIds: null })).status,
        ).toBe('applied');
        expect(await stored()).toBeNull();
        // A token (or MCP grant) of B never writes the home's views.
        await expect(
          handle.db.transaction((tx) =>
            createView.handle(
              {
                deployment: 'remote',
                organizationId: inB.identity.organizationId,
                userId: inB.identity.userId,
                actor: 'token:key_x',
                authMethod: 'token',
                role: 'owner',
                commandId: newId('cmd'),
                commandType: MAIL_COMMANDS.createView,
                expectedRevision: undefined,
                recordChange: () => {},
              },
              { id: newId('vw'), name: 'By token', query: { raw: '', clauses: [] } },
              tx,
              undefined,
            ),
          ),
        ).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'home_setting' } });
        expect((await command(inB.app, MAIL_COMMANDS.deleteView, { id })).status).toBe('applied');
      });
    });

    it('lists nothing for a view whose only mailbox was unlinked, and Other keeps it all', async () => {
      await inHome(async () => {
        const id = newId('vw');
        expect(
          (
            await command(inA.app, MAIL_COMMANDS.createView, {
              id,
              name: 'Team projects',
              query: { raw: 'label:projects', clauses: [label('projects')] },
              mailboxIds: [team.id],
            })
          ).status,
        ).toBe('applied');
        await handle.db.insert(userSettings).values({
          organizationId: inA.identity.organizationId,
          userId: inA.identity.userId,
          key: 'layout',
          value: { splits: [id], showOther: true, sidebar: [] },
        });
        const inboxB = await list(inB.app, 'view=inbox');
        expect((await list(inB.app, 'view=other')).length).toBeLessThan(inboxB.length);
        await handle.db.transaction((tx) => dropMailboxFromViews(tx, team.id));
        const [row] = await handle.db.select().from(views).where(eq(views.id, id));
        expect(row?.mailboxIds).toEqual([]);
        expect(await list(inB.app, `view=view:${id}`)).toEqual([]);
        expect(await list(inA.app, `view=view:${id}`)).toEqual([]);
        expect(ids(await list(inB.app, 'view=other'))).toEqual(ids(inboxB));
        await handle.db.delete(views).where(eq(views.id, id));
        await handle.db
          .delete(userSettings)
          .where(
            sql`${userSettings.userId} = ${inA.identity.userId} and ${userSettings.key} = 'layout'`,
          );
      });
    });

    it('counts rank plus the rows after a key as the view’s count', async () => {
      for (const scope of ['view=inbox', `view=starred&${inline([unread])}`]) {
        const rows = await list(inA.app, scope);
        const { body } = await getJson<{ total: number }>(
          inA.app,
          `/v1/mail/threads/count?${scope}`,
        );
        expect(body.total).toBe(rows.length);
        for (const [index, row] of rows.entries()) {
          const key = threadSortKey(row);
          const after = await list(inA.app, scope, key);
          expect((await rank(inA.app, scope, key)) + 1 + after.length).toBe(body.total);
          expect(index + 1 + after.length).toBe(body.total);
        }
        // A key newer than every row ranks 0; one older than every row ranks all.
        const first = rows[0]!;
        const newest = threadSortKey({
          id: first.id,
          sortAt: new Date(Date.parse(first.sortAt) + 60_000).toISOString(),
        });
        expect(await rank(inA.app, scope, newest)).toBe(0);
        const oldest = threadSortKey({ id: first.id, sortAt: new Date(0).toISOString() });
        expect(await rank(inA.app, scope, oldest)).toBe(body.total);
      }
      // An empty leg ranks 0; a search-path view is not counted.
      expect(
        await rank(
          inA.app,
          `view=all&mailboxIds=${team.id}`,
          threadSortKey((await list(inA.app, 'view=all'))[0]!),
        ),
      ).toBe(0);
      const searchPath = `view=all&${inline([{ kind: 'subject', value: 'hello', negated: false }])}`;
      expect(
        (
          await getJson(
            inA.app,
            `/v1/mail/threads/rank?${searchPath}&sortKey=${threadSortKey((await list(inA.app, 'view=all'))[0]!)}`,
          )
        ).status,
      ).toBe(400);
    });

    it('narrows other, people and held legs with an inline query', async () => {
      const filtered = async (view: string) => {
        const all = await list(inA.app, `view=${view}`);
        return ids(all.filter((row) => row.starred));
      };
      const starred: ViewClause = { kind: 'is', value: 'starred', negated: false };
      for (const view of ['other', 'people']) {
        const narrowed = await list(inA.app, `view=${view}&${inline([starred])}`);
        expect(ids(narrowed)).toEqual(await filtered(view));
      }
      // Held with check-ins off is empty, inline query or not.
      expect(await list(inA.app, `view=held&${inline([starred])}`)).toEqual([]);
    });

    it('ignores mailboxes the person cannot read, and refuses mailboxId with mailboxIds', async () => {
      const colleague = await colleagueIdentity(handle, inA.identity.organizationId);
      const theirs = await addMailbox(handle, colleague, { address: 'them@example.com' });
      await seed(theirs, 'c');
      expect(await list(inA.app, `view=all&mailboxIds=${theirs.id}`)).toEqual([]);
      expect(ids(await list(inA.app, `view=all&mailboxIds=${theirs.id},${work.id}`))).toEqual(
        ids(await list(inA.app, `view=all&mailboxId=${work.id}`)),
      );
      const search = await getJson(
        inA.app,
        `/v1/mail/search?q=subject:hello&mailboxIds=${theirs.id}`,
      );
      expect(SearchResponse.parse(search.body).threads).toEqual([]);
      expect(
        (
          await getJson(
            inA.app,
            `/v1/mail/search?q=subject:hello&mailboxId=${work.id}&mailboxIds=${work.id}`,
          )
        ).status,
      ).toBe(400);
    });

    it('summarises a check-in in the home over held threads of every workspace', async () => {
      const home = inA.identity.organizationId;
      const at = new Date(Date.UTC(2026, 6, 11, 9, 0));
      const value = {
        ...defaultUserSetting('home'),
        checkIns: { enabled: true, times: ['09:00'], timeZone: 'UTC' },
      };
      await handle.db.insert(userSettings).values([
        { organizationId: home, userId: inA.identity.userId, key: 'home', value },
        // A row left behind in the other workspace: skipped once a home exists.
        {
          organizationId: inB.identity.organizationId,
          userId: inA.identity.userId,
          key: 'home',
          value,
        },
      ]);
      const held = new Date(at.getTime() - 60_000);
      for (const box of [gmail, team]) {
        const [thread] = await handle.db
          .select({ id: threads.id })
          .from(threads)
          .where(eq(threads.mailboxId, box.id))
          .limit(1);
        await handle.db.insert(threadStates).values({
          userId: inA.identity.userId,
          organizationId: box.organizationId,
          threadId: thread!.id,
          mailboxId: box.id,
          heldSince: held,
        });
      }
      // A mailbox left out of the unified Inbox is not counted.
      const [workThread] = await handle.db
        .select({ id: threads.id })
        .from(threads)
        .where(eq(threads.mailboxId, work.id))
        .limit(1);
      await handle.db.insert(threadStates).values({
        userId: inA.identity.userId,
        organizationId: home,
        threadId: workThread!.id,
        mailboxId: work.id,
        heldSince: held,
      });
      await handle.db.insert(mailboxPreferences).values({
        userId: inA.identity.userId,
        mailboxId: work.id,
        organizationId: home,
        includeInUnified: false,
      });
      const sent = await inHome(() =>
        sendCheckInSummaries(handle.db, new Date(at.getTime() + 60_000)),
      );
      expect(sent.map((entry) => entry.organizationId)).toEqual([home]);
      const summaries = (
        await handle.db
          .select({ data: notifications.data, organizationId: notifications.organizationId })
          .from(notifications)
          .where(eq(notifications.userId, inA.identity.userId))
      ).filter((row) => (row.data as { kind: string }).kind === 'check_in');
      expect(summaries).toEqual([
        {
          organizationId: home,
          data: { kind: 'check_in', count: 2, checkpoint: at.toISOString() },
        },
      ]);
    });
  });
}
