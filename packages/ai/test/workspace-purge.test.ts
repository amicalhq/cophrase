// SPDX-License-Identifier: AGPL-3.0-only

// Deleting a workspace's rows (`purgeOrganizationRows`, what a workspace deletion runs) over the
// mail and AI schemas: every table with an `organization_id` column is emptied of the workspace
// (children before the tables they reference, so no foreign key stops it), apart from the job
// queue and the deletion's own record, and another workspace's rows stay.
import { AI_COMMANDS } from '@cophrase/contracts';
import {
  type DatabaseHandle,
  enqueueJob,
  members,
  organizationSettings,
  organizations,
  users,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createMailbox, upsertFolders, upsertMessages } from '@cophrase/mail';
import { organizationTables, PURGE_KEPT_TABLES, purgeOrganizationRows } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAiDatabase, createHarness, DRIVERS, rows, type Harness } from './helpers.ts';

async function seedMail(handle: DatabaseHandle, organizationId: Id<'org'>, userId: Id<'usr'>) {
  const mailboxId = await handle.db.transaction((tx) =>
    createMailbox(tx, {
      organizationId,
      ownerUserId: userId,
      provider: 'gmail',
      address: `${newId('usr')}@example.test`,
      status: 'ready',
      capabilities: {
        multiLabel: true,
        categories: false,
        folders: false,
        serverSearch: true,
        write: true,
        send: true,
      },
      authMethod: 'oauth',
    }),
  );
  const mailbox = { id: mailboxId, organizationId };
  await handle.db.transaction((tx) =>
    upsertFolders(tx, mailbox, [
      {
        providerId: 'INBOX',
        name: 'INBOX',
        parentProviderId: null,
        type: 'system',
        systemId: 'inbox',
        isFolder: false,
      },
    ]),
  );
  await handle.db.transaction((tx) =>
    upsertMessages(tx, mailbox, [
      {
        providerMessageId: 'm-1',
        providerThreadId: 't-1',
        rfcMessageId: `<m-1-${organizationId}@example.test>`,
        inReplyTo: null,
        references: [],
        from: { name: 'Grace', email: 'grace@example.test' },
        to: [{ name: 'Ada', email: 'ada@example.test' }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: 'Hello',
        snippet: 'Hello',
        internalDate: new Date(),
        unread: true,
        starred: false,
        draft: false,
        placements: [{ folderProviderId: 'INBOX' }],
        attachments: [],
        sizeEstimate: 100,
        providerVersion: null,
      },
    ]),
  );
}

async function rowsOf(handle: DatabaseHandle, organizationId: Id<'org'>) {
  const counts: Record<string, number> = {};
  for (const table of await organizationTables(handle.db)) {
    const name = sql.raw(`"${table.schema}"."${table.table}"`);
    const [row] = rows<{ n: number }>(
      await handle.db.execute(
        sql`select count(*)::int as n from ${name} where organization_id = ${organizationId}`,
      ),
    );
    if (Number(row?.n ?? 0) > 0) counts[`${table.schema}.${table.table}`] = Number(row!.n);
  }
  return counts;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`purging a workspace on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    const other = { organizationId: newId('org'), userId: newId('usr') };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      await h.addProvider();
      const added = await h.command(AI_COMMANDS.addMemory, { id: newId('amr'), text: 'Short' });
      expect(added.status).toBe('applied');
      await seedMail(handle, h.identity.organizationId, h.identity.userId);
      await handle.db.insert(users).values({
        id: other.userId,
        name: 'Other',
        email: `${other.userId}@example.test`,
        emailVerified: true,
      });
      await handle.db.insert(organizations).values({
        id: other.organizationId,
        name: 'Other',
        slug: other.organizationId,
        createdAt: new Date(),
      });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: other.organizationId,
        userId: other.userId,
        role: 'owner',
        createdAt: new Date(),
      });
      await seedMail(handle, other.organizationId, other.userId);
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });

    it('leaves none of the workspace’s rows but its jobs and the tables the caller keeps, and every other workspace’s', async () => {
      const organizationId = h.identity.organizationId;
      // The job running the purge, and a row of a table the caller keeps.
      await enqueueJob(handle.db, { kind: 'sample.deletion', organizationId });
      await handle.db
        .insert(organizationSettings)
        .values({ organizationId, key: 'sample', value: { kept: true } });
      const before = await rowsOf(handle, organizationId);
      expect(Object.keys(before)).toEqual(
        expect.arrayContaining([
          'mail.mailboxes',
          'mail.messages',
          'ai.ai_memories',
          'public.jobs',
          'public.organization_settings',
        ]),
      );
      const kept = await rowsOf(handle, other.organizationId);
      const signal = new AbortController().signal;
      const keep = ['public.organization_settings'];
      while ((await purgeOrganizationRows(handle.db, organizationId, signal, keep)) > 0) {
        // Again, until a pass deletes nothing.
      }
      const left = await rowsOf(handle, organizationId);
      expect(Object.keys(left).sort()).toEqual([...PURGE_KEPT_TABLES, ...keep].sort());
      expect(left['public.organization_settings']).toBe(1);
      expect(await rowsOf(handle, other.organizationId)).toEqual(kept);
    });
  });
}
