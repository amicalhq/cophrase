// SPDX-License-Identifier: AGPL-3.0-only

// Several workspaces per server: one person in two workspaces. Their mail in workspace A never
// shows while a request acts in workspace B (the context the `X-CoPhrase-Workspace` header
// resolves to): not the mailboxes, threads, bodies, labels, counts, search, blobs, snapshots or
// the change feed; and commands in B can't touch A's rows by id.
import { MAIL_COMMANDS, type Change, type ThreadListResponse } from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity, members, organizations } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertBodies, upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { attachments, labels, threads } from '../src/schema.ts';
import { passThroughSanitize } from '../src/testing.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  allChanges,
  attachment,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail across workspaces on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let inA: { app: FastifyInstance; identity: LocalIdentity };
    let inB: { app: FastifyInstance; identity: LocalIdentity };
    let mailbox: MailboxRef;
    let messageId: Id<'msg'>;
    const fetchBlob = () => Promise.resolve(new TextEncoder().encode('blob'));

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      inA = await createMailApp(handle, { fetchBlob, sanitize: passThroughSanitize });
      // The same person, also a member of a second workspace.
      const team = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: team, name: 'Team', slug: team, createdAt: new Date() });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: team,
        userId: inA.identity.userId,
        role: 'member',
        createdAt: new Date(),
      });
      inB = await createMailApp(
        handle,
        { fetchBlob, sanitize: passThroughSanitize },
        { userId: inA.identity.userId, organizationId: team },
      );
      mailbox = await addMailbox(handle, inA.identity, { address: 'me@example.com' });
      await handle.db.transaction((tx) => upsertFolders(tx, mailbox, GMAIL_FOLDERS));
      const result = await handle.db.transaction((tx) =>
        upsertMessages(tx, mailbox, [
          message({
            providerMessageId: 'm1',
            providerThreadId: 't1',
            subject: 'Quarterly numbers',
            attachments: [attachment({ providerRef: 'doc', filename: 'numbers.pdf' })],
          }),
        ]),
      );
      messageId = result.messageIds.get('m1')!;
      await handle.db.transaction((tx) =>
        upsertBodies(tx, mailbox, [
          { providerMessageId: 'm1', html: '<p>Quarterly numbers</p>', text: 'Quarterly numbers' },
        ]),
      );
    });
    afterAll(async () => {
      await inA?.app.close();
      await inB?.app.close();
      await handle?.close();
    });

    const threadId = async () => {
      const [row] = await handle.db.select().from(threads).where(eq(threads.mailboxId, mailbox.id));
      return row!.id;
    };

    it('shows the mail in its own workspace', async () => {
      const list = await getJson<ThreadListResponse>(inA.app, '/v1/mail/threads?view=inbox');
      expect(list.body.threads).toHaveLength(1);
    });

    it('shows none of it in the other workspace, by any read', async () => {
      const { app } = inB;
      const thread = await threadId();
      expect(
        (await getJson<ThreadListResponse>(app, '/v1/mail/threads?view=inbox')).body.threads,
      ).toEqual([]);
      expect(
        (await getJson<ThreadListResponse>(app, '/v1/mail/threads?view=all')).body.threads,
      ).toEqual([]);
      expect(
        (await getJson(app, `/v1/mail/threads?view=inbox&mailboxId=${mailbox.id}`)).status,
      ).toBe(404);
      expect((await getJson(app, `/v1/mail/threads/${thread}`)).status).toBe(404);
      expect((await getJson(app, `/v1/mail/messages/${messageId}/body`)).status).toBe(404);
      const search = await getJson<{ threads: unknown[] }>(app, '/v1/mail/search?q=Quarterly');
      expect(search.body.threads ?? []).toEqual([]);
      const [doc] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'doc'));
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/blobs/attachments/${doc!.id}` }))
          .statusCode,
      ).toBe(404);
      expect(
        (await getJson(app, `/v1/snapshot?entity=thread&scopeType=mailbox&scopeId=${mailbox.id}`))
          .status,
      ).toBe(403);
      const changes: Change[] = await allChanges(app);
      expect(changes.filter((change) => change.scopeId === mailbox.id)).toEqual([]);
      const mailboxes = await getJson<{ mailboxes: unknown[] }>(app, '/v1/mail/mailboxes');
      expect(JSON.stringify(mailboxes.body)).not.toContain(mailbox.id);
    });

    it('refuses commands in the other workspace on the first workspace’s rows', async () => {
      const thread = await threadId();
      const [label] = await handle.db
        .select()
        .from(labels)
        .where(eq(labels.mailboxId, mailbox.id))
        .limit(1);
      const response = await inB.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: newId('cmd'),
          type: MAIL_COMMANDS.archive,
          payload: { threadIds: [thread], archived: true },
        },
      });
      // Refused: the thread isn't in this workspace.
      expect(response.json<{ status?: string }>().status).not.toBe('applied');
      expect(label).toBeDefined();
      // Nothing changed for the thread in its own workspace.
      const list = await getJson<ThreadListResponse>(inA.app, '/v1/mail/threads?view=inbox');
      expect(list.body.threads.map((row) => row.id)).toEqual([thread]);
    });
  });
}
