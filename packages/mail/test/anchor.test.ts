// SPDX-License-Identifier: AGPL-3.0-only

import { ThreadAnchorResponse, ThreadListResponse, type ThreadSummary } from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

async function page(app: FastifyInstance, query: string, after?: string | null, limit = 200) {
  const { status, body } = await getJson<ThreadListResponse>(
    app,
    `/v1/mail/threads?${query}&limit=${limit}${after ? `&after=${after}` : ''}`,
  );
  expect(status).toBe(200);
  return ThreadListResponse.parse(body);
}

async function anchor(app: FastifyInstance, query: string, index: number) {
  return getJson<{ cursor: string | null }>(app, `/v1/mail/threads/anchor?${query}&index=${index}`);
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`thread anchors on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let second: MailboxRef;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle));
      gmail = await addMailbox(handle, identity, { address: 'me@gmail.example' });
      second = await addMailbox(handle, identity, { address: 'me@work.example' });
      const base = Date.UTC(2026, 2, 1);
      const tied = new Date(Date.UTC(2026, 3, 1));
      for (const [box, prefix] of [
        [gmail, 'g'],
        [second, 's'],
      ] as const) {
        await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
        // 40 threads per mailbox; 12 share one timestamp, so ties sit on window boundaries.
        const batch = Array.from({ length: 40 }, (_, i) =>
          message({
            providerMessageId: `${prefix}${i}`,
            providerThreadId: `${prefix}t${i}`,
            internalDate: i < 12 ? tied : new Date(base + i * 3_600_000),
            folders: i % 4 === 0 ? ['INBOX', 'Label_1'] : ['INBOX'],
          }),
        );
        await handle.db.transaction((tx) => upsertMessages(tx, box, batch));
      }
    });

    afterAll(async () => {
      await app.close();
      await handle.close();
    });

    for (const [name, query] of [
      ['a mailbox inbox', () => `view=inbox&mailboxId=${gmail.id}`],
      ['the unified inbox', () => 'view=inbox'],
      ['all mail (threads index)', () => 'view=all'],
    ] as const) {
      it(`starts a window at any row of ${name}`, async () => {
        const full = (await page(app, query())).threads;
        expect(full.length).toBeGreaterThan(30);
        for (const index of [1, 5, 11, 12, 13, full.length - 1, full.length]) {
          const { status, body } = await anchor(app, query(), index);
          expect(status).toBe(200);
          ThreadAnchorResponse.parse(body);
          const window = await page(app, query(), body.cursor, 5);
          const expected = full.slice(index, index + 5).map((t) => t.id);
          expect(window.threads.slice(0, expected.length).map((t) => t.id)).toEqual(expected);
        }
      });
    }

    it('answers null past the end and anchors label views', async () => {
      const label = (await page(app, `view=inbox&mailboxId=${gmail.id}`)).threads[0]!.labelIds;
      expect(label.length).toBeGreaterThan(0);
      const all = await page(app, `view=all&mailboxId=${gmail.id}`);
      const { body: end } = await anchor(
        app,
        `view=all&mailboxId=${gmail.id}`,
        all.threads.length + 1,
      );
      expect(end.cursor).toBeNull();

      const labelled: ThreadSummary[] = all.threads.filter((t) => t.labelIds.length > 1);
      const labelId = labelled[0]!.labelIds.find((id) => !label.includes(id))!;
      const labelQuery = `view=label:${labelId}`;
      const rows = (await page(app, labelQuery)).threads;
      const { body } = await anchor(app, labelQuery, 2);
      expect((await page(app, labelQuery, body.cursor, 1)).threads[0]!.id).toBe(rows[2]!.id);
    });

    it('rejects index 0 and hides mailboxes the caller cannot read', async () => {
      expect((await anchor(app, 'view=inbox', 0)).status).toBe(400);
      const stranger = await otherIdentity(handle);
      const { app: other } = await createMailApp(handle, {}, stranger);
      try {
        const { status } = await anchor(other, `view=inbox&mailboxId=${gmail.id}`, 1);
        expect(status).toBe(404);
      } finally {
        await other.close();
      }
    });
  });
}
