// SPDX-License-Identifier: AGPL-3.0-only

import {
  CommandResponse,
  Label,
  Mailbox,
  MailboxPreference,
  MessageBody,
  SessionResponse,
  SnapshotResponse,
  ThreadDetail,
  ThreadListResponse,
  ThreadSummary,
  type Change,
} from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FilesystemBlobCache } from '../src/blob-cache.ts';
import type { MailModuleOptions } from '../src/options.ts';
import {
  chunk,
  setMailboxStatus,
  upsertBodies,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import { attachments, labels, messages } from '../src/schema.ts';
import { passThroughSanitize } from '../src/testing.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  allChanges,
  attachment,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

async function command(app: FastifyInstance, type: string, payload: unknown) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: { id: newId('cmd'), type, payload },
  });
  return { status: response.statusCode, body: CommandResponse.parse(response.json()) };
}

async function listAll(
  app: FastifyInstance,
  base: string,
  limit: number,
): Promise<ThreadSummary[]> {
  const out: ThreadSummary[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page += 1) {
    const url: string = `${base}&limit=${limit}${after ? `&after=${after}` : ''}`;
    const { status, body } = await getJson<ThreadListResponse>(app, url);
    expect(status).toBe(200);
    ThreadListResponse.parse(body);
    out.push(...body.threads);
    after = body.next;
    if (!after) return out;
  }
  throw new Error('too many pages');
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail API on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let second: MailboxRef;
    let cacheDir: string;
    const sanitize = vi.fn(passThroughSanitize);
    const fetchBlob = vi.fn<NonNullable<MailModuleOptions['fetchBlob']>>((request) =>
      Promise.resolve(
        request.attachment.providerRef === 'gone'
          ? null
          : new TextEncoder().encode(`blob:${request.attachment.providerRef}`),
      ),
    );
    const fetchBody = vi.fn<NonNullable<MailModuleOptions['fetchBody']>>(() =>
      Promise.resolve({ html: '<p>fetched on demand</p>', text: 'fetched on demand' }),
    );
    const base = new Date('2026-03-01T00:00:00Z').getTime();
    const tied = new Date('2026-04-01T00:00:00Z');
    let threadIds: Id<'thr'>[] = [];
    let messageWithBody: Id<'msg'>;
    let messageWithoutBody: Id<'msg'>;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      cacheDir = await mkdtemp(join(tmpdir(), 'cophrase-mail-blobs-'));
      ({ app, identity } = await createMailApp(handle, {
        sanitize,
        sanitizePolicyVersion: 3,
        blobUrl: (path) => `cophrase://blob${path}`,
        blobCache: new FilesystemBlobCache({ dir: cacheDir }),
        fetchBlob,
        fetchBody,
      }));
      gmail = await addMailbox(handle, identity, { address: 'me@gmail.example' });
      second = await addMailbox(handle, identity, { address: 'me@work.example' });
      for (const box of [gmail, second]) {
        await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      }
      // 30 inbox threads in gmail: 10 share one timestamp (a tie across page boundaries).
      const batch = Array.from({ length: 30 }, (_, index) =>
        message({
          providerMessageId: `g${index}`,
          providerThreadId: `gt${index}`,
          internalDate: index < 10 ? tied : new Date(base + index * 3_600_000),
          unread: index % 2 === 0,
          starred: index % 7 === 0,
          folders: index % 5 === 0 ? ['INBOX', 'Label_1'] : index === 29 ? ['TRASH'] : ['INBOX'],
          attachments:
            index === 3
              ? [
                  attachment({
                    providerRef: 'logo',
                    contentId: '<logo@x>',
                    inline: true,
                    mimeType: 'image/png',
                  }),
                  attachment({ providerRef: 'doc', filename: 'evil.html', mimeType: 'text/html' }),
                  attachment({ providerRef: 'gone' }),
                ]
              : [],
        }),
      );
      const result = await handle.db.transaction((tx) => upsertMessages(tx, gmail, batch));
      messageWithBody = result.messageIds.get('g3')!;
      messageWithoutBody = result.messageIds.get('g4')!;
      await handle.db.transaction((tx) =>
        upsertBodies(tx, gmail, [
          {
            providerMessageId: 'g3',
            html: '<p>Hi</p><img src="cid:logo@x"><img src="https://tracker.example/p.gif">',
            text: 'Hi',
          },
        ]),
      );
      await handle.db.transaction((tx) =>
        upsertMessages(tx, second, [
          message({ providerMessageId: 's1', internalDate: new Date(base + 100 * 3_600_000) }),
          message({
            providerMessageId: 's2',
            internalDate: new Date(base - 3_600_000),
            folders: ['SENT'],
          }),
        ]),
      );
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
      await rm(cacheDir, { recursive: true, force: true });
    });

    it('serves the gmail inbox newest first with ties completed at the page boundary', async () => {
      const first = await getJson<ThreadListResponse>(
        app,
        `/v1/mail/threads?view=inbox&mailboxId=${gmail.id}&limit=5`,
      );
      expect(first.status).toBe(200);
      // The 10 newest share one timestamp: the page of 5 grows to all 10.
      expect(first.body.threads).toHaveLength(10);
      expect(new Set(first.body.threads.map((thread) => thread.lastMessageAt))).toEqual(
        new Set([tied.toISOString()]),
      );
      expect(first.body.next).not.toBeNull();
      const rest = await getJson<ThreadListResponse>(
        app,
        `/v1/mail/threads?view=inbox&mailboxId=${gmail.id}&limit=50&after=${first.body.next}`,
      );
      expect(rest.body.threads).toHaveLength(19);
      expect(rest.body.next).toBeNull();
      const all = await listAll(app, `/v1/mail/threads?view=inbox&mailboxId=${gmail.id}`, 4);
      threadIds = all.map((thread) => thread.id);
      expect(all).toHaveLength(29);
      expect(new Set(threadIds).size).toBe(29);
      const keys = all.map((thread) => [thread.lastMessageAt, thread.id] as const);
      const sorted = [...keys].sort((a, b) =>
        a[0] === b[0] ? (a[1] < b[1] ? 1 : -1) : a[0] < b[0] ? 1 : -1,
      );
      expect(keys).toEqual(sorted);
    });

    it('serves built-in views, label views and the unified inbox', async () => {
      const unified = await listAll(app, '/v1/mail/threads?view=inbox', 50);
      expect(unified).toHaveLength(30);
      expect(unified.filter((thread) => thread.mailboxId === second.id)).toHaveLength(1);
      const starred = await listAll(app, `/v1/mail/threads?view=starred&mailboxId=${gmail.id}`, 50);
      expect(starred.every((thread) => thread.starred)).toBe(true);
      expect(starred).toHaveLength(5); // 0, 7, 14, 21, 28
      const unread = await listAll(app, `/v1/mail/threads?view=unread&mailboxId=${gmail.id}`, 50);
      expect(unread).toHaveLength(15);
      const all = await listAll(app, '/v1/mail/threads?view=all', 50);
      expect(all).toHaveLength(31); // trash left out
      const trash = await listAll(app, `/v1/mail/threads?view=trash&mailboxId=${gmail.id}`, 50);
      expect(trash).toHaveLength(1);
      const sent = await listAll(app, '/v1/mail/threads?view=sent', 50);
      expect(sent).toHaveLength(1);
      const projectLabel = (await handle.db.select().from(labels)).find(
        (row) => row.providerId === 'Label_1' && row.mailboxId === gmail.id,
      )!;
      const labelled = await listAll(app, `/v1/mail/threads?view=label:${projectLabel.id}`, 2);
      expect(labelled).toHaveLength(6);
      const drafts = await getJson<ThreadListResponse>(app, '/v1/mail/threads?view=drafts');
      expect(drafts.body.threads).toEqual([]);
    });

    it('leaves mailboxes excluded from the unified inbox out of it', async () => {
      const update = await command(app, 'mail.mailbox_preference.update', {
        mailboxId: second.id,
        includeInUnified: false,
      });
      expect(update.body.status).toBe('applied');
      const unified = await listAll(app, '/v1/mail/threads?view=inbox', 50);
      expect(unified.every((thread) => thread.mailboxId === gmail.id)).toBe(true);
      const own = await listAll(app, `/v1/mail/threads?view=inbox&mailboxId=${second.id}`, 50);
      expect(own).toHaveLength(1);
      await command(app, 'mail.mailbox_preference.update', {
        mailboxId: second.id,
        includeInUnified: true,
      });
    });

    it('answers count and position for views', async () => {
      const count = await getJson(app, `/v1/mail/threads/count?view=inbox&mailboxId=${gmail.id}`);
      expect(count.body).toEqual({ total: 29, unread: 15 });
      const unified = await getJson(app, '/v1/mail/threads/count?view=all');
      expect(unified.body).toEqual({ total: 31, unread: 15 });
      for (const index of [0, 5, 20, 28]) {
        const position = await getJson(
          app,
          `/v1/mail/threads/position?view=inbox&mailboxId=${gmail.id}&threadId=${threadIds[index]}`,
        );
        expect(position.body).toEqual({ index });
      }
      const missing = await getJson(
        app,
        `/v1/mail/threads/position?view=trash&mailboxId=${gmail.id}&threadId=${threadIds[0]}`,
      );
      expect(missing.body).toEqual({ index: null });
    });

    it('rejects bad queries and unknown mailboxes', async () => {
      expect((await getJson(app, '/v1/mail/threads?view=nope')).status).toBe(400);
      expect((await getJson(app, '/v1/mail/threads?view=inbox&after=garbage')).status).toBe(400);
      expect(
        (await getJson(app, `/v1/mail/threads?view=inbox&mailboxId=${newId('mbx')}`)).status,
      ).toBe(404);
      expect((await getJson(app, `/v1/mail/threads?view=label:${newId('lbl')}`)).status).toBe(404);
      expect((await getJson(app, '/v1/mail/threads/not-an-id')).status).toBe(404);
    });

    it('returns thread detail with messages, labels and attachments', async () => {
      const [row] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'logo'));
      const detail = await getJson<ThreadDetail>(
        app,
        `/v1/mail/threads/${await threadOf(messageWithBody)}`,
      );
      expect(detail.status).toBe(200);
      const parsed = ThreadDetail.parse(detail.body);
      expect(parsed.messages).toHaveLength(1);
      const [first] = parsed.messages;
      expect(first).toMatchObject({
        id: messageWithBody,
        bodyState: 'available',
        labelIds: expect.any(Array) as unknown[],
      });
      expect(first!.attachments.map((file) => file.id)).toContain(row!.id);
      expect(first!.attachments.find((file) => file.id === row!.id)).toMatchObject({
        contentId: 'logo@x',
        inline: true,
      });
    });

    async function threadOf(messageId: Id<'msg'>): Promise<Id<'thr'>> {
      const [row] = await handle.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, messageId));
      return row!.threadId!;
    }

    it('sanitizes bodies on read, rewrites cid: URLs and caches per policy and image mode', async () => {
      sanitize.mockClear();
      const blocked = await getJson<MessageBody>(app, `/v1/mail/messages/${messageWithBody}/body`);
      expect(blocked.status).toBe(200);
      const body = MessageBody.parse(blocked.body);
      expect(body).toMatchObject({ policyVersion: 3, remoteImages: 1, text: 'Hi' });
      expect(body.html).toContain(
        `src="cophrase://blob/v1/mail/blobs/messages/${messageWithBody}/cid/logo%40x"`,
      );
      expect(body.html).not.toContain('<img src="https://tracker.example');
      await getJson(app, `/v1/mail/messages/${messageWithBody}/body`);
      expect(sanitize).toHaveBeenCalledTimes(1);
      const allowed = await getJson<MessageBody>(
        app,
        `/v1/mail/messages/${messageWithBody}/body?remoteImages=allow`,
      );
      expect(allowed.body.html).toContain('src="https://tracker.example/p.gif"');
      expect(allowed.body.remoteImages).toBe(0);
      expect(sanitize).toHaveBeenCalledTimes(2);
    });

    it('fetches a missing body through the hook and stores it', async () => {
      fetchBody.mockClear();
      const first = await getJson<MessageBody>(app, `/v1/mail/messages/${messageWithoutBody}/body`);
      expect(first.body).toMatchObject({
        html: '<p>fetched on demand</p>',
        text: 'fetched on demand',
      });
      await getJson(app, `/v1/mail/messages/${messageWithoutBody}/body`);
      expect(fetchBody).toHaveBeenCalledTimes(1);
    });

    it('serves text only without a sanitizer', async () => {
      const plain = await createMailApp(handle, {}, identity);
      try {
        const response = await getJson<MessageBody>(
          plain.app,
          `/v1/mail/messages/${messageWithBody}/body`,
        );
        expect(response.body).toEqual({
          html: null,
          text: 'Hi',
          remoteImages: 0,
          policyVersion: 1,
        });
      } finally {
        await plain.app.close();
      }
    });

    it('serves cid images and attachments through the blob cache, fetching on a miss', async () => {
      fetchBlob.mockClear();
      const cid = await app.inject({
        method: 'GET',
        url: `/v1/mail/blobs/messages/${messageWithBody}/cid/logo%40x`,
      });
      expect(cid.statusCode).toBe(200);
      expect(cid.headers['content-type']).toBe('image/png');
      expect(cid.body).toBe('blob:logo');
      const again = await app.inject({
        method: 'GET',
        url: `/v1/mail/blobs/messages/${messageWithBody}/cid/%3Clogo%40x%3E`,
      });
      expect(again.body).toBe('blob:logo');
      expect(fetchBlob).toHaveBeenCalledTimes(1);
      const [doc] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'doc'));
      const file = await app.inject({
        method: 'GET',
        url: `/v1/mail/blobs/attachments/${doc!.id}`,
      });
      expect(file.statusCode).toBe(200);
      expect(file.headers['content-type']).toBe('application/octet-stream');
      expect(file.headers['x-content-type-options']).toBe('nosniff');
      const [gone] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'gone'));
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/blobs/attachments/${gone!.id}` }))
          .statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/v1/mail/blobs/messages/${messageWithBody}/cid/unknown`,
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/blobs/attachments/${newId('att')}` }))
          .statusCode,
      ).toBe(404);
    });

    it("hides another user's mailboxes, threads, bodies and blobs", async () => {
      const stranger = await otherIdentity(handle);
      const other = await createMailApp(handle, { fetchBlob }, stranger);
      try {
        const thread = await threadOf(messageWithBody);
        expect((await getJson(other.app, `/v1/mail/threads/${thread}`)).status).toBe(404);
        expect((await getJson(other.app, `/v1/mail/messages/${messageWithBody}/body`)).status).toBe(
          404,
        );
        expect(
          (await getJson(other.app, `/v1/mail/threads?view=inbox&mailboxId=${gmail.id}`)).status,
        ).toBe(404);
        expect(
          (await getJson<ThreadListResponse>(other.app, '/v1/mail/threads?view=inbox')).body
            .threads,
        ).toEqual([]);
        const [doc] = await handle.db
          .select()
          .from(attachments)
          .where(eq(attachments.providerRef, 'doc'));
        expect(
          (await other.app.inject({ method: 'GET', url: `/v1/mail/blobs/attachments/${doc!.id}` }))
            .statusCode,
        ).toBe(404);
        const snapshot = await getJson(
          other.app,
          `/v1/snapshot?entity=thread&scopeType=mailbox&scopeId=${gmail.id}`,
        );
        expect(snapshot.status).toBe(403);
        const changes = await allChanges(other.app);
        expect(changes.filter((change) => change.scopeId === gmail.id)).toEqual([]);
      } finally {
        await other.app.close();
      }
    });

    it("denies a colleague in the same organization access to the user's mailboxes", async () => {
      const colleague = await colleagueIdentity(handle, identity.organizationId);
      const other = await createMailApp(handle, { fetchBlob, sanitize }, colleague);
      try {
        const thread = await threadOf(messageWithBody);
        const projectLabel = (await handle.db.select().from(labels)).find(
          (row) => row.providerId === 'Label_1' && row.mailboxId === gmail.id,
        )!;
        const [doc] = await handle.db
          .select()
          .from(attachments)
          .where(eq(attachments.providerRef, 'doc'));
        const denied = [
          `/v1/mail/threads/${thread}`,
          `/v1/mail/messages/${messageWithBody}/body`,
          `/v1/mail/blobs/messages/${messageWithBody}/cid/logo%40x`,
          `/v1/mail/blobs/attachments/${doc!.id}`,
          `/v1/mail/threads?view=label:${projectLabel.id}`,
          `/v1/mail/threads?view=inbox&mailboxId=${gmail.id}`,
          `/v1/mail/threads/count?view=inbox&mailboxId=${gmail.id}`,
          `/v1/mail/threads/position?view=inbox&mailboxId=${gmail.id}&threadId=${thread}`,
          `/v1/mail/search?q=hi&mailboxId=${gmail.id}`,
        ];
        for (const url of denied) {
          const response = await other.app.inject({ method: 'GET', url });
          expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
        }
        const position = await getJson(
          other.app,
          `/v1/mail/threads/position?view=inbox&threadId=${thread}`,
        );
        expect(position.body).toEqual({ index: null });
        const search = await getJson<{ threads: unknown[] }>(other.app, '/v1/mail/search?q=hi');
        expect(search.body.threads).toEqual([]);
        const unified = await getJson<ThreadListResponse>(other.app, '/v1/mail/threads?view=all');
        expect(unified.body.threads).toEqual([]);
        const snapshot = await getJson(
          other.app,
          `/v1/snapshot?entity=label&scopeType=mailbox&scopeId=${gmail.id}`,
        );
        expect(snapshot.status).toBe(403);
        const preference = await command(other.app, 'mail.mailbox_preference.update', {
          mailboxId: gmail.id,
          sortOrder: 9,
        });
        expect(preference.body).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      } finally {
        await other.app.close();
      }
    });

    it('pages through more than 200 threads sharing one timestamp', async () => {
      const box = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      const at = new Date('2027-01-01T00:00:00Z');
      const batch = Array.from({ length: 300 }, () => message({ internalDate: at }));
      for (const part of chunk(batch)) {
        await handle.db.transaction((tx) => upsertMessages(tx, box, part));
      }
      const first = await getJson<ThreadListResponse>(
        app,
        `/v1/mail/threads?view=inbox&mailboxId=${box.id}&limit=50`,
      );
      expect(first.body.threads).toHaveLength(250);
      expect(first.body.next).not.toBeNull();
      const all = await listAll(app, `/v1/mail/threads?view=inbox&mailboxId=${box.id}`, 50);
      expect(all).toHaveLength(300);
      expect(new Set(all.map((thread) => thread.id)).size).toBe(300);
      await handle.db.transaction((tx) => setMailboxStatus(tx, box, 'removing'));
    });

    it('lists mailbox scopes in the session and snapshots every mail entity', async () => {
      const session = SessionResponse.parse((await getJson(app, '/v1/session')).body);
      expect(session.scopes).toEqual(
        expect.arrayContaining([
          { type: 'mailbox', id: gmail.id },
          { type: 'mailbox', id: second.id },
        ]),
      );

      const mailboxSnapshot = SnapshotResponse.parse(
        (await getJson(app, `/v1/snapshot?entity=mailbox&scopeType=mailbox&scopeId=${gmail.id}`))
          .body,
      );
      expect(mailboxSnapshot.rows).toHaveLength(1);
      expect(Mailbox.parse(mailboxSnapshot.rows[0]!.data)).toMatchObject({
        id: gmail.id,
        sync: { messagesSynced: 30 },
      });

      const labelSnapshot = SnapshotResponse.parse(
        (
          await getJson(
            app,
            `/v1/snapshot?entity=label&scopeType=mailbox&scopeId=${gmail.id}&limit=3`,
          )
        ).body,
      );
      expect(labelSnapshot.hasMore).toBe(true);
      labelSnapshot.rows.forEach((row) => Label.parse(row.data));

      const threads: unknown[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = SnapshotResponse.parse(
          (
            await getJson(
              app,
              `/v1/snapshot?entity=thread&scopeType=mailbox&scopeId=${gmail.id}&limit=7${cursor ? `&cursor=${cursor}` : ''}`,
            )
          ).body,
        );
        threads.push(...page.rows.map((row) => ThreadSummary.parse(row.data)));
        if (!page.hasMore) break;
        cursor = page.cursor;
      }
      expect(threads).toHaveLength(30);

      const preferences = SnapshotResponse.parse(
        (
          await getJson(
            app,
            `/v1/snapshot?entity=mailbox_preference&scopeType=user&scopeId=${identity.userId}`,
          )
        ).body,
      );
      const parsed = preferences.rows.map((row) => MailboxPreference.parse(row.data));
      expect(parsed.map((row) => row.mailboxId)).toEqual(
        expect.arrayContaining([gmail.id, second.id]),
      );
      expect(parsed.find((row) => row.mailboxId === gmail.id)).toMatchObject({
        revision: 0,
        includeInUnified: true,
      });
    });

    it('follows the feed with an entity filter', async () => {
      const threadChanges = await allChanges(app, '&entity=thread');
      expect(threadChanges.length).toBeGreaterThanOrEqual(32);
      expect(
        threadChanges.every(
          (change) => change.entity === 'thread' && change.scopeType === 'mailbox',
        ),
      ).toBe(true);
      const mailboxAndLabels = await allChanges(app, '&entity=mailbox,label');
      expect(new Set(mailboxAndLabels.map((change) => change.entity))).toEqual(
        new Set(['mailbox', 'label']),
      );
    });

    it('updates mailbox preferences in the user scope', async () => {
      const first = await command(app, 'mail.mailbox_preference.update', {
        mailboxId: gmail.id,
        displayName: 'Personal',
        color: '#AABBCC',
        sortOrder: 2,
      });
      expect(first.body).toMatchObject({
        status: 'applied',
        result: {
          displayName: 'Personal',
          color: '#aabbcc',
          sortOrder: 2,
          includeInUnified: true,
          revision: 1,
        },
      });
      const second2 = await command(app, 'mail.mailbox_preference.update', {
        mailboxId: gmail.id,
        displayName: null,
      });
      expect(second2.body).toMatchObject({
        result: { displayName: null, color: '#aabbcc', revision: 2 },
      });
      const noop = await command(app, 'mail.mailbox_preference.update', {
        mailboxId: gmail.id,
        sortOrder: 2,
      });
      expect(noop.body).toMatchObject({ status: 'applied', result: { revision: 2 } });
      const changes = (await allChanges(app, '&entity=mailbox_preference')).filter(
        (change: Change) => change.entityId === gmail.id,
      );
      expect(changes.map((change) => [change.scopeType, change.scopeId, change.revision])).toEqual([
        ['user', identity.userId, 1],
        ['user', identity.userId, 2],
      ]);
      expect(MailboxPreference.parse(changes[1]!.data)).toMatchObject({
        mailboxId: gmail.id,
        userId: identity.userId,
      });

      const unknown = await command(app, 'mail.mailbox_preference.update', {
        mailboxId: newId('mbx'),
        sortOrder: 1,
      });
      expect(unknown.body).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      const invalid = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: newId('cmd'),
          type: 'mail.mailbox_preference.update',
          payload: { mailboxId: gmail.id, color: 'red' },
        },
      });
      expect(invalid.statusCode).toBe(400);
    });

    it('leaves removing mailboxes out of lists but keeps their scope', async () => {
      const doomed = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => upsertFolders(tx, doomed, GMAIL_FOLDERS));
      await handle.db.transaction((tx) =>
        upsertMessages(tx, doomed, [message({ internalDate: new Date(base + 500 * 3_600_000) })]),
      );
      expect(
        (await listAll(app, '/v1/mail/threads?view=inbox', 50)).some(
          (t) => t.mailboxId === doomed.id,
        ),
      ).toBe(true);
      await handle.db.transaction((tx) => setMailboxStatus(tx, doomed, 'removing'));
      expect(
        (await listAll(app, '/v1/mail/threads?view=inbox', 50)).some(
          (t) => t.mailboxId === doomed.id,
        ),
      ).toBe(false);
      const session = SessionResponse.parse((await getJson(app, '/v1/session')).body);
      expect(session.scopes).toContainEqual({ type: 'mailbox', id: doomed.id });
    });
  });
}
