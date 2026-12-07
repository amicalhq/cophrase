// SPDX-License-Identifier: AGPL-3.0-only

// Saved views, presets, splits, "Other" and the check-in hold through the HTTP routes, on PGlite
// and (with TEST_DATABASE_URL) Postgres: list, count, position and anchor agree with each other
// and with a brute-force filter over every thread.
import {
  MAIL_COMMANDS,
  SnapshotResponse,
  ThreadListResponse,
  View,
  type CommandResponse,
  type ThreadSummary,
  type ViewClause,
  filterView,
} from '@cophrase/contracts';
import { userSettings, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { labels, mailboxPreferences, threadStates, threads } from '../src/schema.ts';
import { presetViewId } from '../src/views/presets.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  attachment,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

const SENDERS = ['alice@example.com', 'bob@news.example', 'carol@example.org'];

async function list(app: FastifyInstance, view: string, extra = ''): Promise<ThreadSummary[]> {
  const out: ThreadSummary[] = [];
  let after: string | null = null;
  for (;;) {
    const { status, body } = await getJson<ThreadListResponse>(
      app,
      `/v1/mail/threads?view=${view}&limit=7${extra}${after ? `&after=${after}` : ''}`,
    );
    expect(status, JSON.stringify(body)).toBe(200);
    const page = ThreadListResponse.parse(body);
    out.push(...page.threads);
    if (!page.next) return out;
    after = page.next;
  }
}

async function command(app: FastifyInstance, type: string, payload: object) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: { id: newId('cmd'), type, payload },
  });
  return response.json<CommandResponse>();
}

const clause = (value: ViewClause): ViewClause => value;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`views on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let work: MailboxRef;
    let projects: Id<'lbl'>;
    const clock = { now: new Date(Date.UTC(2026, 5, 10, 12, 0)) };

    async function setSetting(key: string, value: unknown) {
      await handle.db
        .insert(userSettings)
        .values({ organizationId: identity.organizationId, userId: identity.userId, key, value })
        .onConflictDoUpdate({
          target: [userSettings.organizationId, userSettings.userId, userSettings.key],
          set: { value },
        });
    }

    async function allThreads() {
      return handle.db.select().from(threads);
    }

    async function createView(clauses: ViewClause[], name = 'View'): Promise<Id<'vw'>> {
      const id = newId('vw');
      const result = await command(app, MAIL_COMMANDS.createView, {
        id,
        name,
        query: { raw: name, clauses },
      });
      expect(result.status).toBe('applied');
      return id;
    }

    /** List, count, positions and anchors of a view agree with `expected` (ids in order). */
    async function expectView(view: string, expected: string[] | null, counted = true) {
      const rows = await list(app, view);
      if (expected) expect(rows.map((row) => row.id)).toEqual(expected);
      const count = await getJson<{ total: number; unread: number }>(
        app,
        `/v1/mail/threads/count?view=${view}`,
      );
      if (!counted) {
        expect(count.status).toBe(400);
        return rows;
      }
      expect(count.status).toBe(200);
      expected ??= rows.map((row) => row.id);
      expect(count.body.total).toBe(expected.length);
      expect(count.body.unread).toBe(rows.filter((row) => row.unreadCount > 0).length);
      for (const index of [0, Math.floor(expected.length / 2), expected.length - 1]) {
        if (index < 0 || index >= expected.length) continue;
        const position = await getJson<{ index: number | null }>(
          app,
          `/v1/mail/threads/position?view=${view}&threadId=${expected[index]}`,
        );
        expect(position.body.index).toBe(index);
        if (index === 0) continue;
        // Anchor `index` (1-based) is the key of row `index - 1`: the window starts at `index`.
        const anchor = await getJson<{ cursor: string | null }>(
          app,
          `/v1/mail/threads/anchor?view=${view}&index=${index}`,
        );
        const window = ThreadListResponse.parse(
          (await getJson(app, `/v1/mail/threads?view=${view}&limit=1&after=${anchor.body.cursor}`))
            .body,
        ).threads;
        expect(window[0]?.id).toBe(expected[index]);
      }
      return rows;
    }

    const sortDesc = (rows: { id: string; sortAt: Date }[]) =>
      [...rows]
        .sort((a, b) => b.sortAt.getTime() - a.sortAt.getTime() || (b.id < a.id ? -1 : 1))
        .map((row) => row.id);

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle, { now: () => clock.now }));
      gmail = await addMailbox(handle, identity, { address: 'me@gmail.example' });
      work = await addMailbox(handle, identity, { address: 'me@work.example' });
      for (const [box, prefix] of [
        [gmail, 'g'],
        [work, 'w'],
      ] as const) {
        await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
        const batch = Array.from({ length: 30 }, (_, i) =>
          message({
            providerMessageId: `${prefix}${i}`,
            providerThreadId: `${prefix}t${i}`,
            internalDate: new Date(
              Date.UTC(2026, 4, 1) + i * 3_600_000 + (prefix === 'w' ? 60_000 : 0),
            ),
            from: { name: `Sender ${i % 3}`, email: SENDERS[i % 3]! },
            subject: i % 5 === 0 ? `Invoice ${i}` : `Hello ${i}`,
            unread: i % 2 === 0,
            starred: i % 7 === 0,
            attachments: i % 4 === 0 ? [attachment({ providerRef: `${prefix}a${i}` })] : [],
            folders:
              i % 10 === 9
                ? ['SPAM']
                : i % 3 === 0
                  ? ['INBOX', 'Label_1']
                  : i % 3 === 1
                    ? ['INBOX']
                    : ['Label_1'],
          }),
        );
        await handle.db.transaction((tx) => upsertMessages(tx, box, batch));
      }
      const [label] = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(sql`${labels.mailboxId} = ${gmail.id} and ${labels.name} = 'Projects'`);
      projects = label!.id;
    });

    afterAll(async () => {
      await app.close();
      await handle.close();
    });

    it('serves built-in presets with stable ids and stores one on first change', async () => {
      const snapshot = async () =>
        SnapshotResponse.parse(
          (
            await getJson(
              app,
              `/v1/snapshot?entity=view&scopeType=user&scopeId=${identity.userId}&limit=3`,
            )
          ).body,
        );
      const first = await snapshot();
      // Paged: three rows per page across stored and virtual presets.
      let rows = [...first.rows];
      let cursor = first.cursor;
      while (cursor) {
        const next = SnapshotResponse.parse(
          (
            await getJson(
              app,
              `/v1/snapshot?entity=view&scopeType=user&scopeId=${identity.userId}&limit=3&cursor=${cursor}`,
            )
          ).body,
        );
        rows = [...rows, ...next.rows];
        cursor = next.cursor;
      }
      const presets = rows.map((row) => View.parse(row.data));
      expect(presets.map((view) => view.presetKey).sort()).toEqual([
        'all',
        'done',
        'drafts',
        'inbox',
        'screener',
        'sent',
        'snoozed',
        'spam',
        'starred',
        'trash',
      ]);
      const inboxId = presetViewId(identity.userId, 'inbox');
      expect(presets.find((view) => view.presetKey === 'inbox')?.id).toBe(inboxId);

      const renamed = await command(app, MAIL_COMMANDS.updateView, {
        id: inboxId,
        name: 'Priority',
      });
      expect(renamed).toMatchObject({
        status: 'applied',
        result: { name: 'Priority', revision: 1 },
      });
      const query = await command(app, MAIL_COMMANDS.updateView, {
        id: inboxId,
        query: { raw: 'x', clauses: [] },
      });
      expect(query).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
      const removed = await command(app, MAIL_COMMANDS.deleteView, { id: inboxId });
      expect(removed).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
      const again = SnapshotResponse.parse(
        (
          await getJson(
            app,
            `/v1/snapshot?entity=view&scopeType=user&scopeId=${identity.userId}&limit=100`,
          )
        ).body,
      );
      const inbox = again.rows.filter((row) => row.entityId === inboxId);
      expect(inbox).toHaveLength(1);
      expect(View.parse(inbox[0]!.data)).toMatchObject({ name: 'Priority', revision: 1 });
      // The preset view lists exactly the Inbox.
      expect((await list(app, `view:${inboxId}`)).map((row) => row.id)).toEqual(
        (await list(app, 'inbox')).map((row) => row.id),
      );
    });

    it('creates, updates and deletes a saved view', async () => {
      const id = await createView(
        [clause({ kind: 'is', value: 'starred', negated: false })],
        'Stars',
      );
      const updated = await command(app, MAIL_COMMANDS.updateView, {
        id,
        name: 'Starred mail',
        color: '#AABBCC',
        position: 42,
      });
      expect(updated).toMatchObject({
        status: 'applied',
        result: { name: 'Starred mail', color: '#aabbcc', position: 42, revision: 2 },
      });
      const deleted = await command(app, MAIL_COMMANDS.deleteView, { id });
      expect(deleted.status).toBe('applied');
      expect((await getJson(app, `/v1/mail/threads?view=view:${id}`)).status).toBe(404);
      expect((await command(app, MAIL_COMMANDS.deleteView, { id })).status).toBe('rejected');
    });

    it('answers index-backed predicates from thread columns, with counts', async () => {
      const rows = await allThreads();
      const inbox = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(sql`${labels.systemId} = 'inbox'`);
      const inboxIds = new Set<string>(inbox.map((label) => label.id));
      const named = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(sql`${labels.name} = 'Projects'`);
      const projectIds = new Set<string>(named.map((label) => label.id));
      const inInbox = (row: (typeof rows)[number]) => row.labelIds.some((id) => inboxIds.has(id));
      const cases: [ViewClause[], (row: (typeof rows)[number]) => boolean][] = [
        [[{ kind: 'is', value: 'unread', negated: false }], (r) => r.inAll && r.unreadCount > 0],
        [[{ kind: 'is', value: 'read', negated: false }], (r) => r.inAll && r.unreadCount === 0],
        [[{ kind: 'is', value: 'starred', negated: true }], (r) => r.inAll && !r.starred],
        [
          [{ kind: 'has', value: 'attachment', negated: false }],
          (r) => r.inAll && r.hasAttachments,
        ],
        [
          [{ kind: 'label_id', value: projects, negated: false }],
          (r) => r.labelIds.includes(projects) && r.inAll,
        ],
        [
          [
            { kind: 'label', value: 'projects', negated: false },
            { kind: 'in', value: 'inbox', negated: true },
          ],
          (r) => r.inAll && !inInbox(r) && r.labelIds.some((id) => projectIds.has(id)),
        ],
        [
          [{ kind: 'mailbox', value: work.id, negated: false }],
          (r) => r.inAll && r.mailboxId === work.id,
        ],
        [
          [
            { kind: 'mailbox', value: gmail.id, negated: true },
            { kind: 'is', value: 'unread', negated: false },
            { kind: 'in', value: 'inbox', negated: false },
          ],
          (r) => r.inAll && r.mailboxId !== gmail.id && r.unreadCount > 0 && inInbox(r),
        ],
        [[{ kind: 'in', value: 'spam', negated: false }], (r) => r.labelIds.length > 0 && !r.inAll],
        [[], (r) => r.inAll],
      ];
      for (const [clauses, keep] of cases) {
        const id = await createView(clauses);
        await expectView(`view:${id}`, sortDesc(rows.filter(keep)));
      }
    });

    it('narrows a list with the filter bar as a counted view over the unified scope', async () => {
      const rows = await allThreads();
      const inboxLabels = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(sql`${labels.systemId} = 'inbox'`);
      const inboxIds = new Set<string>(inboxLabels.map((label) => label.id));
      const inInbox = (row: (typeof rows)[number]) => row.labelIds.some((id) => inboxIds.has(id));
      const named = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(sql`${labels.name} = 'Projects'`);
      const projectIds = new Set<string>(named.map((label) => label.id));
      expect(projectIds.size).toBe(2);
      const encoded = (spec: Parameters<typeof filterView>[0]) =>
        encodeURIComponent(filterView(spec));
      const read = { kind: 'is', value: 'read', negated: false } as const;
      // Read at thread level: no unread message left, whatever single messages say.
      await expectView(
        encoded({ base: 'inbox', clauses: [read] }),
        sortDesc(rows.filter((r) => inInbox(r) && r.unreadCount === 0)),
      );
      await expectView(
        encoded({ base: 'inbox', clauses: [{ kind: 'label', value: 'Projects', negated: false }] }),
        // By name: each account's Projects label counts.
        sortDesc(rows.filter((r) => inInbox(r) && r.labelIds.some((id) => projectIds.has(id)))),
      );
      // A mailbox left out of the unified Inbox stays out of its filtered lists too.
      await handle.db
        .insert(mailboxPreferences)
        .values({
          userId: identity.userId,
          mailboxId: work.id,
          organizationId: identity.organizationId,
          includeInUnified: false,
        })
        .onConflictDoUpdate({
          target: [mailboxPreferences.userId, mailboxPreferences.mailboxId],
          set: { includeInUnified: false },
        });
      await expectView(
        encoded({ base: 'inbox', clauses: [read] }),
        sortDesc(rows.filter((r) => inInbox(r) && r.unreadCount === 0 && r.mailboxId === gmail.id)),
      );
      await handle.db
        .update(mailboxPreferences)
        .set({ includeInUnified: true })
        .where(sql`${mailboxPreferences.mailboxId} = ${work.id}`);
      // The date is the thread's latest message: index-backed, so counted.
      const since = new Date(Date.UTC(2026, 4, 2));
      await expectView(
        encoded({
          base: 'inbox',
          clauses: [{ kind: 'since', value: since.toISOString(), negated: false }],
        }),
        sortDesc(rows.filter((r) => inInbox(r) && r.lastMessageAt >= since)),
      );
      expect(
        (
          await getJson(
            app,
            `/v1/mail/threads?view=${encodeURIComponent('filter:{"base":"spam"}')}`,
          )
        ).status,
      ).toBe(400);
    });

    it('lists unread Inbox mail from people as the people view, counted', async () => {
      const inbox = await list(app, 'inbox');
      const unread = inbox.filter((row) => row.unreadCount > 0);
      const list_ = unread[0]!;
      await handle.db.execute(
        sql`update mail.messages set list_id = 'news.example' where thread_id = ${list_.id}`,
      );
      await expectView(
        'people',
        unread.filter((row) => row.id !== list_.id).map((row) => row.id),
      );
      await handle.db.execute(
        sql`update mail.messages set list_id = null where thread_id = ${list_.id}`,
      );
    });

    it('runs sender, subject and date clauses on the search path without counts', async () => {
      const rows = await allThreads();
      const subjects = new Map(rows.map((row) => [row.id, row.subject]));
      const fromBob = await createView([
        { kind: 'from', value: 'news.example', negated: false },
        { kind: 'in', value: 'inbox', negated: false },
      ]);
      const listed = await expectView(`view:${fromBob}`, null, false);
      expect(listed.length).toBeGreaterThan(0);
      for (const row of listed) {
        expect(row.participants.some((p) => p.email === 'bob@news.example')).toBe(true);
      }
      const invoices = await createView([{ kind: 'subject', value: 'invoice', negated: false }]);
      const found = await list(app, `view:${invoices}`);
      expect(found.map((row) => row.id)).toEqual(
        sortDesc(rows.filter((row) => row.inAll && /^Invoice/.test(subjects.get(row.id)!))),
      );
      const position = await getJson(
        app,
        `/v1/mail/threads/position?view=view:${invoices}&threadId=${found[0]!.id}`,
      );
      expect(position.status).toBe(400);
    });

    it('splits the Inbox and lists the rest as Other, counted only when every split is', async () => {
      const inbox = (await list(app, 'inbox')).map((row) => row.id);
      const starred = await createView([{ kind: 'is', value: 'starred', negated: false }]);
      const work1 = await createView([{ kind: 'mailbox', value: work.id, negated: false }]);
      await setSetting('layout', { splits: [starred, work1], showOther: true, sidebar: [] });
      const rows = await allThreads();
      const byId = new Map(rows.map((row) => [row.id, row]));
      const splitStarred = inbox.filter((id) => byId.get(id)!.starred);
      await expectView(`split:${starred}`, splitStarred);
      const splitWork = inbox.filter((id) => byId.get(id)!.mailboxId === work.id);
      await expectView(`split:${work1}`, splitWork);
      const other = inbox.filter((id) => !splitStarred.includes(id) && !splitWork.includes(id));
      await expectView('other', other);
      // A search-path split makes Other uncounted.
      const alice = await createView([{ kind: 'from', value: 'alice@', negated: false }]);
      await setSetting('layout', { splits: [starred, alice], showOther: true, sidebar: [] });
      const otherRows = await list(app, 'other');
      expect((await getJson(app, '/v1/mail/threads/count?view=other')).status).toBe(400);
      for (const row of otherRows) {
        expect(inbox).toContain(row.id);
        expect(row.starred).toBe(false);
        expect(row.participants.some((p) => p.email === 'alice@example.com')).toBe(false);
      }
      expect(otherRows.length).toBeGreaterThan(0);
      await setSetting('layout', { splits: [], showOther: true, sidebar: [] });
    });

    it('holds Inbox threads that arrived after the checkpoint and lists them as held', async () => {
      const inbox = (await list(app, 'inbox')).map((row) => row.id);
      const held = inbox.slice(0, 3);
      const old = inbox[3]!;
      // Held at 10:00 and 13:00 (after the 12:00 check-in below) versus before it.
      for (const [index, id] of held.entries()) {
        await handle.db.insert(threadStates).values({
          userId: identity.userId,
          threadId: id,
          organizationId: identity.organizationId,
          mailboxId: (await allThreads()).find((row) => row.id === id)!.mailboxId,
          heldSince: new Date(Date.UTC(2026, 5, 10, index === 0 ? 10 : 12, 30)),
        });
      }
      await handle.db.insert(threadStates).values({
        userId: identity.userId,
        threadId: old,
        organizationId: identity.organizationId,
        mailboxId: (await allThreads()).find((row) => row.id === old)!.mailboxId,
        heldSince: new Date(Date.UTC(2026, 5, 9, 8, 0)),
      });
      // Check-ins off: nothing is held.
      await expectView('held', []);
      await setSetting('home', {
        checkIns: { enabled: true, times: ['12:00'], timeZone: 'UTC' },
        preview: 'all',
      });
      clock.now = new Date(Date.UTC(2026, 5, 10, 13, 0));
      const heldNow = held.slice(1);
      await expectView('held', heldNow);
      await expectView(
        'inbox',
        inbox.filter((id) => !heldNow.includes(id)),
      );
      // The filter bar keeps the hold: held threads stay out of a filtered Inbox.
      const unreadInbox = await list(
        app,
        encodeURIComponent(
          filterView({ base: 'inbox', clauses: [{ kind: 'is', value: 'unread', negated: false }] }),
        ),
      );
      expect(unreadInbox.some((row) => heldNow.includes(row.id))).toBe(false);
      const starred = await createView([{ kind: 'in', value: 'inbox', negated: false }]);
      await expectView(
        `view:${starred}`,
        inbox.filter((id) => !heldNow.includes(id)),
      );
      // The next check-in releases them.
      clock.now = new Date(Date.UTC(2026, 5, 11, 12, 5));
      await expectView('held', []);
      await expectView('inbox', inbox);
      // A manual check-in counts too; held mail before it is released.
      clock.now = new Date(Date.UTC(2026, 5, 10, 13, 0));
      await setSetting('home', {
        checkIns: { enabled: true, times: ['12:00'], timeZone: 'UTC' },
        manualCheckInAt: '2026-06-10T12:45:00.000Z',
        preview: 'all',
      });
      await expectView('held', []);
      await setSetting('home', {
        checkIns: { enabled: true, times: ['12:00'], timeZone: 'UTC' },
        preview: 'people',
      });
      // People only: a mailing-list message takes its thread out of the preview.
      await handle.db.execute(
        sql`update mail.messages set list_id = 'news.example' where thread_id = ${heldNow[0]}`,
      );
      await expectView('held', heldNow.slice(1));
      await setSetting('home', {
        checkIns: { enabled: true, times: ['12:00'], timeZone: 'UTC' },
        preview: 'vip',
      });
      await expectView('held', []);
      await setSetting('home', { checkIns: { enabled: false } });
    });

    it('keeps derived preset ids out of reach of other users', async () => {
      const intruder = await createMailApp(handle, {}, await otherIdentity(handle));
      try {
        const mine = presetViewId(identity.userId, 'starred');
        const taken = await command(intruder.app, MAIL_COMMANDS.createView, {
          id: mine,
          name: 'Squat',
          query: { raw: '', clauses: [] },
        });
        expect(taken).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
        const renamed = await command(app, MAIL_COMMANDS.updateView, { id: mine, name: 'Stars' });
        expect(renamed).toMatchObject({ status: 'applied', result: { name: 'Stars' } });
        // A conflict reads the same whether the id is the caller's or someone else's.
        const own = await createView([], 'Own');
        const theirs = newId('vw');
        expect(
          (
            await command(intruder.app, MAIL_COMMANDS.createView, {
              id: theirs,
              name: 'Theirs',
              query: { raw: '', clauses: [] },
            })
          ).status,
        ).toBe('applied');
        const payload = { name: 'Again', query: { raw: '', clauses: [] } };
        const ownConflict = await command(app, MAIL_COMMANDS.createView, { id: own, ...payload });
        const otherConflict = await command(app, MAIL_COMMANDS.createView, {
          id: theirs,
          ...payload,
        });
        expect(ownConflict).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
        const strip = (value: CommandResponse) =>
          value.status === 'rejected' ? { ...value.error } : value;
        expect(strip(otherConflict)).toEqual(strip(ownConflict));
        expect((await getJson(app, `/v1/mail/threads?view=view:${theirs}`)).status).toBe(404);
      } finally {
        await intruder.app.close();
      }
    });

    it('rejects views the caller does not own', async () => {
      expect((await getJson(app, `/v1/mail/threads?view=view:${newId('vw')}`)).status).toBe(404);
      expect((await getJson(app, `/v1/mail/threads?view=split:${newId('vw')}`)).status).toBe(404);
    });
  });
}
