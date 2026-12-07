// SPDX-License-Identifier: AGPL-3.0-only

// The mail schema's AI label columns on PGlite and, when TEST_DATABASE_URL is set, on Postgres:
// label definitions (app labels only), membership provenance, and the local-only
// `app_label_assignments` table.
import { migrationStatus, type DatabaseHandle } from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import { moduleMigrations } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mailModule from '../src/index.ts';

const DRIVERS = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
] satisfies Array<{
  name: string;
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}>;

const modules = moduleMigrations([mailModule]);

function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail AI labels schema (${driver.name})`, () => {
    let handle: DatabaseHandle;
    const org = newId('org');
    const user = newId('usr');
    const mailbox = newId('mbx');
    const thread = newId('thr');
    const message = newId('msg');
    const appLabel = newId('lbl');
    const providerLabel = newId('lbl');
    const definition = JSON.stringify({ kind: 'ai', instruction: 'Receipts', threshold: 0.7 });

    const exec = (query: ReturnType<typeof sql>) => handle.db.execute(query);
    const refused = async (query: ReturnType<typeof sql>) => {
      const outcome = await exec(query).then(
        () => 'applied',
        () => 'refused',
      );
      expect(outcome).toBe('refused');
    };

    beforeAll(async () => {
      handle = await driver.create({ modules });
      await exec(sql`
        insert into mail.mailboxes (id, organization_id, owner_type, provider, address, capabilities, auth_method)
        values (${mailbox}, ${org}, 'organization', 'gmail', 'me@example.com', '{}'::jsonb, 'oauth')`);
      await exec(sql`
        insert into mail.threads (id, organization_id, mailbox_id, provider_thread_id, subject, last_message_at)
        values (${thread}, ${org}, ${mailbox}, 't1', 'Hi', now())`);
      await exec(sql`
        insert into mail.messages (id, organization_id, mailbox_id, thread_id, provider_message_id, provider_thread_id, addresses, internal_date)
        values (${message}, ${org}, ${mailbox}, ${thread}, 'm1', 't1', '{}'::jsonb, now())`);
      await exec(sql`
        insert into mail.labels (id, organization_id, owner_type, owner_id, source, type, name, definition)
        values (${appLabel}, ${org}, 'user', ${user}, 'app', 'user', 'Receipts', ${definition}::jsonb)`);
      await exec(sql`
        insert into mail.labels (id, organization_id, owner_type, owner_id, mailbox_id, source, type, name, provider_id)
        values (${providerLabel}, ${org}, 'mailbox', ${mailbox}, ${mailbox}, 'provider', 'user', 'Work', 'Label_1')`);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('applies the mail migration with label definitions', async () => {
      const status = await migrationStatus(handle.db, modules);
      expect(status.find((s) => s.id === 'mail')).toMatchObject({ pending: [], changed: [] });
      const columns = rows<{ column_name: string }>(
        await exec(sql`
          select column_name from information_schema.columns
          where table_schema = 'mail' and table_name = 'labels'
            and column_name in ('definition', 'sync_to_provider')
          order by column_name`),
      ).map((r) => r.column_name);
      expect(columns).toEqual(['definition', 'sync_to_provider']);
    });

    it('keeps definitions on app labels only', async () => {
      await refused(sql`
        update mail.labels set definition = ${definition}::jsonb where id = ${providerLabel}`);
    });

    it('records AI provenance on memberships', async () => {
      const run = newId('run');
      await exec(sql`
        insert into mail.message_labels (message_id, label_id, mailbox_id, assigned_by, run_id, confidence)
        values (${message}, ${appLabel}, ${mailbox}, 'ai', ${run}, 0.86)`);
      const [row] = rows<{ run_id: string; confidence: number }>(
        await exec(sql`
          select run_id, confidence from mail.message_labels
          where message_id = ${message} and label_id = ${appLabel}`),
      );
      expect(row?.run_id).toBe(run);
      expect(row?.confidence).toBeCloseTo(0.86, 5);
      // AI without a run, a confidence outside 0..1, a malformed run id.
      await refused(sql`
        insert into mail.message_labels (message_id, label_id, mailbox_id, assigned_by)
        values (${message}, ${providerLabel}, ${mailbox}, 'ai')`);
      await refused(sql`
        insert into mail.message_labels (message_id, label_id, mailbox_id, assigned_by, run_id, confidence)
        values (${message}, ${providerLabel}, ${mailbox}, 'ai', ${run}, 1.5)`);
      await refused(sql`
        insert into mail.message_labels (message_id, label_id, mailbox_id, assigned_by, run_id)
        values (${message}, ${providerLabel}, ${mailbox}, 'ai', 'run_bad')`);
    });

    it('stores app label assignments by provider identity, deleted with the label', async () => {
      const label = newId('lbl');
      await exec(sql`
        insert into mail.labels (id, organization_id, owner_type, owner_id, source, type, name)
        values (${label}, ${org}, 'user', ${user}, 'app', 'user', 'Later')`);
      await exec(sql`
        insert into mail.app_label_assignments (label_id, mailbox_id, provider_message_id, organization_id, assigned_by)
        values (${label}, ${mailbox}, 'm1', ${org}, 'rule')`);
      await exec(sql`
        insert into mail.app_label_assignments (label_id, mailbox_id, provider_message_id, organization_id, assigned_by, run_id, confidence)
        values (${appLabel}, ${mailbox}, 'm1', ${org}, 'ai', ${newId('run')}, 0.9)`);
      await refused(sql`
        insert into mail.app_label_assignments (label_id, mailbox_id, provider_message_id, organization_id, assigned_by)
        values (${label}, ${mailbox}, 'm2', ${org}, 'ai')`);
      await refused(sql`
        insert into mail.app_label_assignments (label_id, mailbox_id, provider_message_id, organization_id, assigned_by)
        values (${label}, ${mailbox}, 'm3', ${org}, 'provider')`);
      await exec(sql`delete from mail.labels where id = ${label}`);
      const left = rows<{ n: number }>(
        await exec(sql`
          select count(*)::int as n from mail.app_label_assignments
          where organization_id = ${org} and label_id = ${label}`),
      );
      expect(left[0]?.n).toBe(0);
    });
  });
}
