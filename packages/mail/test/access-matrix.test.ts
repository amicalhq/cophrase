// SPDX-License-Identifier: AGPL-3.0-only

// Mail's one access rule with rights granted by another module (delegated mailboxes): an owner, a
// viewer (`read`), a responder (`read`, `draft`, `send`), a colleague without a grant, and a
// person of another workspace holding a forged grant. Each reaches exactly what their rights
// allow by every read (lists, thread, body, search, snapshot, feed) and command, owner-only
// features stay the owner's, and a property test over random grants checks nothing escapes.
import {
  CommandResponse,
  MAILBOX_RIGHTS,
  type Change,
  type MailboxRight,
  type SessionResponse,
  type SnapshotResponse,
  type ThreadListResponse,
} from '@cophrase/contracts';
import { appendChanges, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { defineModule, type MailboxGrant, type ThreadGrant } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accessibleMailboxes, accessibleThreads } from '../src/access.ts';
import { upsertBodies, upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { drafts, labelMirrors, labels, threads } from '../src/schema.ts';
import { resolveThreads } from '../src/triage/run.ts';
import { passThroughSanitize } from '../src/testing.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  allChanges,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

/** Grants keyed by user, as a module delegating mailboxes would make them. */
const grants = new Map<Id<'usr'>, MailboxGrant[]>();
const threadGrants = new Map<Id<'usr'>, ThreadGrant[]>();
const granting = defineModule({
  id: 'granting-test',
  mailboxAccess: (ctx) => Promise.resolve(grants.get(ctx.userId) ?? []),
  threadAccess: (ctx) => Promise.resolve(threadGrants.get(ctx.userId) ?? []),
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail access rights on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    const apps = new Map<string, { app: FastifyInstance; identity: LocalIdentity }>();
    let mailbox: MailboxRef;
    let thread: Id<'thr'>;
    let messageId: Id<'msg'>;
    const fetchBlob = () => Promise.resolve(new TextEncoder().encode('blob'));
    const deps = { fetchBlob, sanitize: passThroughSanitize };

    const as = (who: string) => apps.get(who)!;
    const grant = (who: string, rights: MailboxRight[]) =>
      grants.set(as(who).identity.userId, [{ mailboxId: mailbox.id, rights }]);

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      const owner = await createMailApp(handle, deps, undefined, [granting]);
      apps.set('owner', owner);
      for (const who of ['viewer', 'responder', 'outsider']) {
        const identity = await colleagueIdentity(handle, owner.identity.organizationId);
        apps.set(who, await createMailApp(handle, deps, identity, [granting]));
      }
      apps.set(
        'foreign',
        await createMailApp(handle, deps, await otherIdentity(handle), [granting]),
      );
      mailbox = await addMailbox(handle, owner.identity, { address: 'support@example.com' });
      await handle.db.transaction((tx) => upsertFolders(tx, mailbox, GMAIL_FOLDERS));
      const stored = await handle.db.transaction((tx) =>
        upsertMessages(tx, mailbox, [
          message({ providerMessageId: 'm1', providerThreadId: 't1', subject: 'Refund request' }),
        ]),
      );
      messageId = stored.messageIds.get('m1')!;
      await handle.db.transaction((tx) =>
        upsertBodies(tx, mailbox, [
          { providerMessageId: 'm1', html: '<p>Refund request</p>', text: 'Refund request' },
        ]),
      );
      const [row] = await handle.db.select().from(threads).where(eq(threads.mailboxId, mailbox.id));
      thread = row!.id;
    });
    beforeEach(() => {
      grants.clear();
      threadGrants.clear();
      grant('viewer', ['read']);
      grant('responder', ['read', 'draft', 'send']);
      // A forged grant from another workspace must not reach across.
      grants.set(as('foreign').identity.userId, [
        { mailboxId: mailbox.id, rights: [...MAILBOX_RIGHTS] },
      ]);
    });
    afterAll(async () => {
      for (const { app } of apps.values()) await app.close();
      await handle?.close();
    });

    async function command(who: string, type: string, payload: unknown) {
      const response = await as(who).app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      return CommandResponse.parse(response.json());
    }

    async function reads(who: string) {
      const { app } = as(who);
      const list = await getJson<ThreadListResponse>(
        app,
        `/v1/mail/threads?view=inbox&mailboxId=${mailbox.id}`,
      );
      const search = await getJson<{ threads?: unknown[] }>(app, '/v1/mail/search?q=Refund');
      const snapshot = await getJson(
        app,
        `/v1/snapshot?entity=thread&scopeType=mailbox&scopeId=${mailbox.id}`,
      );
      const changes: Change[] = await allChanges(app);
      return {
        list: list.status === 200 ? list.body.threads.length : list.status,
        thread: (await getJson(app, `/v1/mail/threads/${thread}`)).status,
        body: (await getJson(app, `/v1/mail/messages/${messageId}/body`)).status,
        search: search.body.threads?.length ?? 0,
        snapshot: snapshot.status,
        feed: changes.some((change) => change.scopeId === mailbox.id),
      };
    }

    const NONE = { list: 404, thread: 404, body: 404, search: 0, snapshot: 403, feed: false };
    const ALL = { list: 1, thread: 200, body: 200, search: 1, snapshot: 200, feed: true };

    it('lets each role read exactly what its rights allow', async () => {
      expect(await reads('owner')).toEqual(ALL);
      expect(await reads('viewer')).toEqual(ALL);
      expect(await reads('responder')).toEqual(ALL);
      expect(await reads('outsider')).toEqual(NONE);
      expect(await reads('foreign')).toEqual(NONE);
    });

    it('keeps a delegated mailbox out of members’ unified inbox, but in the owner’s', async () => {
      const unified = async (who: string) =>
        (await getJson<ThreadListResponse>(as(who).app, '/v1/mail/threads?view=inbox')).body.threads
          .length;
      expect(await unified('owner')).toBe(1);
      expect(await unified('viewer')).toBe(0);
    });

    it('needs draft for triage and drafting, and administer for account actions', async () => {
      // The triage gate: every triage command resolves its targets through it.
      const triage = async (who: string) =>
        handle.db.transaction(async (tx) => {
          const result = await resolveThreads(as(who).identity, tx, [thread], { move: false });
          // Past the access check, a thread is kept or skipped for a provider reason.
          return result.skipped.some((skip) => skip.reason === 'not_found') ? 0 : 1;
        });
      expect(await triage('viewer')).toBe(0);
      expect(await triage('outsider')).toBe(0);
      expect(await triage('responder')).toBe(1);
      expect(await triage('owner')).toBe(1);
      const draft = async (who: string) =>
        (
          await command(who, 'mail.draft.create', {
            id: newId('drf'),
            kind: 'new',
            mailboxId: mailbox.id,
          })
        ).status;
      expect(await draft('viewer')).toBe('rejected');
      expect(await draft('outsider')).toBe('rejected');
      expect(await draft('responder')).toBe('applied');
      // New mail with no mailbox named: a member with no mailbox of their own writes from the
      // delegated one they may draft in; read-only access is not enough.
      const defaulted = async (who: string) => {
        const id = newId('drf');
        const response = await command(who, 'mail.draft.create', { id, kind: 'new' });
        const [row] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        return row?.mailboxId ?? response.status;
      };
      expect(await defaulted('responder')).toBe(mailbox.id);
      expect(await defaulted('viewer')).toBe('rejected');
      expect(await defaulted('outsider')).toBe('rejected');
      // Resync and removal check `administer`, which only the owner holds here.
      const administer = async (who: string) =>
        (await accessibleMailboxes(as(who).identity, handle.db, { right: 'administer' })).length;
      expect(await administer('responder')).toBe(0);
      expect(await administer('owner')).toBe(1);
    });

    it('serves members only the mailbox’s mail, never the owner’s own data in its scope', async () => {
      // The owner's calendar is written in the mailbox's scope too.
      await handle.db.transaction((tx) =>
        appendChanges(tx, mailbox.organizationId, [
          {
            scopeType: 'mailbox',
            scopeId: mailbox.id,
            entity: 'calendar_event',
            entityId: 'evt-private',
            op: 'upsert',
            revision: 1,
            actor: 'system:test',
            data: { summary: 'Dentist' },
          },
        ]),
      );
      const private_ = async (who: string) =>
        (await allChanges(as(who).app)).some((change) => change.entityId === 'evt-private');
      expect(await private_('owner')).toBe(true);
      expect(await private_('viewer')).toBe(false);
      expect(await private_('responder')).toBe(false);
      const views = async (who: string) =>
        (
          await getJson(
            as(who).app,
            `/v1/snapshot?entity=view&scopeType=mailbox&scopeId=${mailbox.id}`,
          )
        ).status;
      expect(await views('owner')).toBe(200);
      expect(await views('viewer')).toBe(403);
      const session = await getJson<SessionResponse>(as('viewer').app, '/v1/session');
      const delegated = session.body.scopes.find((scope) => scope.id === mailbox.id);
      expect(delegated?.entities).toEqual(['mailbox', 'label', 'thread', 'send_as_alias', 'draft']);
    });

    it('hides the owner’s private labels and their mirrors from members, in feed and snapshot', async () => {
      const owner = as('owner').identity;
      const [privateLabel] = await handle.db
        .insert(labels)
        .values({
          organizationId: owner.organizationId,
          ownerType: 'user',
          ownerId: owner.userId,
          source: 'app',
          type: 'user',
          name: 'Job hunt',
          syncToProvider: true,
        })
        .returning({ id: labels.id });
      const [mirror] = await handle.db
        .insert(labels)
        .values({
          organizationId: owner.organizationId,
          mailboxId: mailbox.id,
          ownerType: 'mailbox',
          ownerId: mailbox.id,
          source: 'provider',
          type: 'user',
          name: 'AI/Job hunt',
          providerId: 'Label_ai_job',
        })
        .returning({ id: labels.id, revision: labels.revision });
      await handle.db.insert(labelMirrors).values({
        labelId: privateLabel!.id,
        mailboxId: mailbox.id,
        organizationId: owner.organizationId,
        providerLabelId: mirror!.id,
        status: 'active',
      });
      const [summary] = (
        await getJson<ThreadListResponse>(
          as('owner').app,
          `/v1/mail/threads?view=all&mailboxId=${mailbox.id}`,
        )
      ).body.threads;
      await handle.db.transaction((tx) =>
        appendChanges(tx, mailbox.organizationId, [
          {
            scopeType: 'mailbox',
            scopeId: mailbox.id,
            entity: 'thread',
            entityId: thread,
            op: 'upsert',
            revision: 99,
            actor: 'system:test',
            data: { ...summary!, labelIds: [...summary!.labelIds, privateLabel!.id, mirror!.id] },
          },
          {
            scopeType: 'mailbox',
            scopeId: mailbox.id,
            entity: 'label',
            entityId: mirror!.id,
            op: 'upsert',
            revision: 1,
            actor: 'system:test',
            data: { id: mirror!.id, name: 'AI/Job hunt' },
          },
        ]),
      );
      const seen = async (who: string) => {
        const changes = await allChanges(as(who).app);
        const threadData = changes.filter((c) => c.entityId === thread && c.revision === 99);
        const labelIds = threadData.flatMap((c) => (c.data as { labelIds: string[] }).labelIds);
        const snapshot = await getJson<SnapshotResponse>(
          as(who).app,
          `/v1/snapshot?entity=label&scopeType=mailbox&scopeId=${mailbox.id}`,
        );
        return {
          privateInThread: labelIds.includes(privateLabel!.id) || labelIds.includes(mirror!.id),
          mirrorInFeed: changes.some((c) => c.entity === 'label' && c.entityId === mirror!.id),
          mirrorInSnapshot: snapshot.body.rows.some((row) => row.entityId === mirror!.id),
        };
      };
      expect(await seen('owner')).toEqual({
        privateInThread: true,
        mirrorInFeed: true,
        mirrorInSnapshot: true,
      });
      expect(await seen('viewer')).toEqual({
        privateInThread: false,
        mirrorInFeed: false,
        mirrorInSnapshot: false,
      });
    });

    it('accepts a thread grant only for a thread of the named mailbox', async () => {
      const viewer = as('viewer').identity.userId;
      threadGrants.set(viewer, [
        { mailboxId: newId('mbx'), threadId: thread, rights: ['read'] },
        { mailboxId: mailbox.id, threadId: newId('thr'), rights: ['read'] },
      ]);
      expect(await accessibleThreads(as('viewer').identity, handle.db, 'read')).toEqual([]);
      threadGrants.set(viewer, [{ mailboxId: mailbox.id, threadId: thread, rights: ['read'] }]);
      expect(await accessibleThreads(as('viewer').identity, handle.db, 'read')).toEqual([
        { mailboxId: mailbox.id, threadId: thread },
      ]);
      expect(await accessibleThreads(as('foreign').identity, handle.db, 'read')).toEqual([]);
    });

    it('keeps owner-only features to the owner', async () => {
      const own = async (who: string) =>
        (await accessibleMailboxes(as(who).identity, handle.db)).map((row) => row.id);
      expect(await own('owner')).toEqual([mailbox.id]);
      expect(await own('responder')).toEqual([]);
    });

    it('drops everything when the grant goes', async () => {
      grants.delete(as('viewer').identity.userId);
      expect(await reads('viewer')).toEqual(NONE);
    });

    it('never lets a random grant escape its rights (property)', async () => {
      const people = ['viewer', 'responder', 'outsider', 'foreign'];
      let seed = 7;
      const random = () => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed / 2 ** 31;
      };
      for (let round = 0; round < 40; round += 1) {
        grants.clear();
        const expected = new Map<string, Set<MailboxRight>>();
        for (const who of people) {
          const rights = MAILBOX_RIGHTS.filter(() => random() < 0.4);
          const stray =
            random() < 0.3 ? [{ mailboxId: newId('mbx'), rights: [...MAILBOX_RIGHTS] }] : [];
          grants.set(as(who).identity.userId, [{ mailboxId: mailbox.id, rights }, ...stray]);
          expected.set(who, new Set(who === 'foreign' ? [] : rights));
        }
        for (const who of people) {
          for (const right of MAILBOX_RIGHTS) {
            const rows = await accessibleMailboxes(as(who).identity, handle.db, { right });
            expect(rows.map((row) => row.id)).toEqual(
              expected.get(who)!.has(right) ? [mailbox.id] : [],
            );
            for (const row of rows) expect(row.owned).toBe(false);
          }
        }
      }
    });
  });
}
