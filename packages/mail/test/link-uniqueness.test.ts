// SPDX-License-Identifier: AGPL-3.0-only

// The link rules (src/linking/uniqueness.ts): one link per person across their workspaces, one
// per workspace across its members, and other people's links elsewhere never looked at. The
// OAuth callback's use of them is covered in linking.test.ts; these run the rules themselves,
// as the IMAP link command does.
import {
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
  members,
  organizations,
} from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertAccountLinkable } from '../src/linking/uniqueness.ts';
import { mailboxes } from '../src/schema.ts';
import {
  DRIVERS,
  addMailbox,
  colleagueIdentity,
  createMailDatabase,
  otherIdentity,
} from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`link rules on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let me: LocalIdentity;
    let personal: LocalIdentity;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      me = await ensureLocalIdentity(handle.db);
      // A second workspace of mine, named as the home is.
      const organizationId = newId('org');
      await handle.db.insert(organizations).values({
        id: organizationId,
        name: 'Personal',
        slug: organizationId,
        createdAt: new Date(),
      });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId,
        userId: me.userId,
        role: 'owner',
        createdAt: new Date(),
      });
      personal = { userId: me.userId, organizationId };
    });
    beforeEach(() => handle.db.delete(mailboxes));
    afterAll(() => handle?.close());

    const check = (address: string, provider: 'gmail' | 'imap' = 'imap') =>
      assertAccountLinkable(handle.db, {
        organizationId: me.organizationId,
        userId: me.userId,
        provider,
        address,
      });

    it('refuses my own account from another workspace, with its name', async () => {
      await addMailbox(handle, personal, { provider: 'imap', address: 'me@example.test' });
      await expect(check('ME@example.test')).rejects.toMatchObject({
        code: 'conflict',
        details: {
          reason: 'mailbox_linked_elsewhere',
          address: 'ME@example.test',
          organizationId: personal.organizationId,
          workspaceName: 'Personal',
        },
      });
    });

    it("refuses a colleague's account in this workspace and names nobody", async () => {
      const colleague = await colleagueIdentity(handle, me.organizationId);
      await addMailbox(handle, colleague, { provider: 'imap', address: 'support@example.test' });
      const error = await check('support@example.test').catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: 'conflict',
        details: { reason: 'mailbox_linked_by_member', address: 'support@example.test' },
      });
      expect(JSON.stringify(error)).not.toContain(colleague.userId);
    });

    it('allows another person in another workspace, another provider, and removing rows', async () => {
      const stranger = await otherIdentity(handle);
      await addMailbox(handle, stranger, { provider: 'imap', address: 'shared@example.test' });
      await expect(check('shared@example.test')).resolves.toBeUndefined();

      await addMailbox(handle, personal, { provider: 'gmail', address: 'two@example.test' });
      await expect(check('two@example.test', 'imap')).resolves.toBeUndefined();
      await expect(check('two@example.test', 'gmail')).rejects.toMatchObject({
        details: { reason: 'mailbox_linked_elsewhere' },
      });

      const old = await addMailbox(handle, personal, {
        provider: 'imap',
        address: 'old@example.test',
      });
      await handle.db.update(mailboxes).set({ status: 'removing' }).where(eq(mailboxes.id, old.id));
      await expect(check('old@example.test')).resolves.toBeUndefined();
    });

    it('keys the account by provider id when known, else the lower-cased address', async () => {
      const { id } = await addMailbox(handle, me, {
        provider: 'imap',
        address: 'Mixed@Example.test',
      });
      const [row] = await handle.db
        .select({ accountKey: mailboxes.accountKey })
        .from(mailboxes)
        .where(eq(mailboxes.id, id));
      expect(row?.accountKey).toBe('mixed@example.test');
      await handle.db
        .update(mailboxes)
        .set({ providerAccountId: 'account-1' })
        .where(eq(mailboxes.id, id));
      const [keyed] = await handle.db
        .select({ accountKey: mailboxes.accountKey })
        .from(mailboxes)
        .where(eq(mailboxes.id, id));
      expect(keyed?.accountKey).toBe('account-1');
    });
  });
}
