// SPDX-License-Identifier: AGPL-3.0-only

// Views live in the person's home workspace: unlinking a mailbox (directly and through the
// purge) takes it out of views wherever they are, a view's mailboxes are readable ones of any
// workspace the person belongs to, and a handed-over home's views and home-kept settings go to
// the new home.
import { View } from '@cophrase/contracts';
import {
  personalWorkspaces,
  userSettings,
  type DatabaseHandle,
  members,
  organizations,
  users,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { noCredentials } from '../src/credentials.ts';
import type { MailboxRef } from '../src/repository.ts';
import { mailboxes, views } from '../src/schema.ts';
import { purgeMailbox } from '../src/sync/purge.ts';
import { dropMailboxFromViews, moveHomeData, readableMailboxIds } from '../src/views/home.ts';
import { DRIVERS, addMailbox, changesSince, createMailDatabase } from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`views in the home on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    const userId = newId('usr');
    const home = newId('org');
    const other = newId('org');
    let homeBox: MailboxRef;
    let otherBox: MailboxRef;

    const view = (
      organizationId: Id<'org'>,
      fields: Partial<typeof views.$inferInsert>,
      owner: Id<'usr'> = userId,
    ) => ({
      id: newId('vw'),
      organizationId,
      userId: owner,
      name: 'View',
      query: { raw: '', clauses: [] },
      revision: 1,
      ...fields,
    });

    async function rowsOf(owner: Id<'usr'> = userId) {
      return handle.db.select().from(views).where(eq(views.userId, owner));
    }

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      await handle.db.insert(users).values({
        id: userId,
        name: 'Pat',
        email: `${userId}@example.com`,
        emailVerified: true,
      });
      for (const [id, name] of [
        [home, 'Personal'],
        [other, 'Acme'],
      ] as const) {
        await handle.db.insert(organizations).values({ id, name, slug: id, createdAt: new Date() });
        await handle.db.insert(members).values({
          id: newId('mem'),
          organizationId: id,
          userId,
          role: 'owner',
          createdAt: new Date(),
        });
      }
      await handle.db.insert(personalWorkspaces).values({ userId, organizationId: home });
      homeBox = await addMailbox(handle, { userId, organizationId: home });
      otherBox = await addMailbox(handle, { userId, organizationId: other });
    });

    afterAll(async () => {
      await handle?.close();
    });

    it('removes an unlinked mailbox from views in another workspace', async () => {
      const spanning = view(home, { name: 'Both', mailboxIds: [otherBox.id, homeBox.id] });
      const unlinked = newId('mbx');
      const inboxOfOther = view(home, {
        name: 'Other inbox',
        presetKey: 'mailbox_inbox',
        mailboxIds: [unlinked],
      });
      const only = view(home, { name: 'Only', mailboxIds: [unlinked] });
      await handle.db.insert(views).values([spanning, inboxOfOther, only]);
      const before = (await changesSince(handle, home, '0', [{ type: 'user', id: userId }])).cursor;
      expect(await handle.db.transaction((tx) => dropMailboxFromViews(tx, unlinked))).toEqual([
        home,
      ]);
      const byId = new Map((await rowsOf()).map((row) => [row.id, row]));
      expect(byId.has(inboxOfOther.id)).toBe(false);
      expect(byId.get(spanning.id)?.mailboxIds).toEqual([otherBox.id, homeBox.id]);
      // Its last mailbox gone, a view covers none (it never widens to every mailbox).
      expect(byId.get(only.id)?.mailboxIds).toEqual([]);
      const changes = (await changesSince(handle, home, before, [{ type: 'user', id: userId }]))
        .changes;
      expect(changes.find((c) => c.entityId === inboxOfOther.id)?.op).toBe('delete');
      expect(View.parse(changes.find((c) => c.entityId === only.id)?.data).mailboxIds).toEqual([]);
    });

    it('purges a mailbox out of views in the home', async () => {
      const doomed = await addMailbox(handle, { userId, organizationId: other });
      await handle.db
        .update(mailboxes)
        .set({ status: 'removing' })
        .where(eq(mailboxes.id, doomed.id));
      const spanning = view(home, { name: 'Doomed and home', mailboxIds: [doomed.id, homeBox.id] });
      const inbox = view(home, {
        name: 'Doomed inbox',
        presetKey: 'mailbox_inbox',
        mailboxIds: [doomed.id],
      });
      await handle.db.insert(views).values([spanning, inbox]);
      const before = (await changesSince(handle, home, '0', [{ type: 'user', id: userId }])).cursor;
      const notified: string[] = [];
      expect(
        await purgeMailbox(handle.db, doomed.id, {
          credentials: noCredentials,
          notify: (organizationId) => notified.push(organizationId),
        }),
      ).toBe(true);
      const byId = new Map((await rowsOf()).map((row) => [row.id, row]));
      expect(byId.get(spanning.id)?.mailboxIds).toEqual([homeBox.id]);
      expect(byId.has(inbox.id)).toBe(false);
      const changes = (await changesSince(handle, home, before, [{ type: 'user', id: userId }]))
        .changes;
      expect(changes.find((c) => c.entityId === inbox.id)?.op).toBe('delete');
      expect(changes.find((c) => c.entityId === spanning.id)?.op).toBe('upsert');
      expect(new Set(notified)).toEqual(new Set([other, home]));
    });

    it('reads mailboxes only where the person is a member', async () => {
      const foreign = newId('mbx');
      expect(
        await handle.db.transaction((tx) =>
          readableMailboxIds(tx, userId, [homeBox.id, otherBox.id, foreign]),
        ),
      ).toEqual(new Set([homeBox.id, otherBox.id]));
      await handle.db
        .delete(members)
        .where(and(eq(members.userId, userId), eq(members.organizationId, other)));
      expect(
        await handle.db.transaction((tx) =>
          readableMailboxIds(tx, userId, [homeBox.id, otherBox.id]),
        ),
      ).toEqual(new Set([homeBox.id]));
    });

    it('moves a handed-over home’s views and home-kept settings to the new home', async () => {
      const next = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: next, name: 'New home', slug: next, createdAt: new Date() });
      const scopes = [{ type: 'user' as const, id: userId }];
      const layout = { splits: [], showOther: true, sidebar: [] };
      await handle.db.insert(userSettings).values([
        { organizationId: home, userId, key: 'layout', value: layout, revision: 3 },
        { organizationId: home, userId, key: 'appearance', value: { themeMode: 'dark' } },
        // Kept per workspace: stays where it is.
        { organizationId: home, userId, key: 'compose', value: {} },
        // The new home's own value of a key wins.
        { organizationId: next, userId, key: 'appearance', value: { themeMode: 'light' } },
      ]);
      const settingsOf = async (organizationId: Id<'org'>) =>
        new Map(
          (
            await handle.db
              .select()
              .from(userSettings)
              .where(
                and(
                  eq(userSettings.organizationId, organizationId),
                  eq(userSettings.userId, userId),
                ),
              )
          ).map((row) => [row.key, row]),
        );
      const before = await rowsOf();
      expect(before.length).toBeGreaterThan(0);
      const oldCursor = (await changesSince(handle, home, '0', scopes)).cursor;
      await handle.db.transaction((tx) => moveHomeData(tx, { userId, from: home, to: next }));
      const after = await rowsOf();
      expect(after.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort());
      expect(after.every((row) => row.organizationId === next)).toBe(true);
      const moved = await settingsOf(next);
      expect(moved.get('layout')).toMatchObject({ value: layout, revision: 4 });
      expect(moved.get('appearance')?.value).toEqual({ themeMode: 'light' });
      expect([...(await settingsOf(home)).keys()]).toEqual(['compose']);
      const arrived = (await changesSince(handle, next, '0', scopes)).changes;
      expect(arrived.filter((c) => c.entity === 'view' && c.op === 'upsert')).toHaveLength(
        before.length,
      );
      expect(arrived.filter((c) => c.entity === 'user_setting').map((c) => c.entityId)).toEqual([
        'layout',
      ]);
      const left = (await changesSince(handle, home, oldCursor, scopes)).changes;
      expect(left.filter((c) => c.entity === 'view' && c.op === 'delete')).toHaveLength(
        before.length,
      );
      expect(
        left
          .filter((c) => c.entity === 'user_setting' && c.op === 'delete')
          .map((c) => c.entityId)
          .sort(),
      ).toEqual(['appearance', 'layout']);
    });
  });
}
