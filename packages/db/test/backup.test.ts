// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackupDeadlineError,
  CORE_LOCAL_ONLY_TABLES,
  listLocalBackups,
  localTables,
  readLocalBackup,
  restoreLocalBackup,
  snapshotLocalData,
  startLocalBackups,
  writeLocalBackup,
} from '../src/backup.ts';
import type { Database, DatabaseHandle } from '../src/database.ts';
import { userSettings } from '../src/schema/platform.ts';
import { DRIVERS } from './drivers.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

const TABLES = [...CORE_LOCAL_ONLY_TABLES, 'local_test.parents', 'local_test.children'];

async function createLocalTables(db: Database, variant: 'current' | 'newer' = 'current') {
  await db.execute(sql`create schema if not exists local_test`);
  await db.execute(sql`
    create table local_test.parents (
      id bigserial primary key,
      big bigint,
      data bytea,
      meta jsonb,
      at timestamptz,
      doubled bigint generated always as (id * 2) stored
      ${variant === 'newer' ? sql`, added text not null default 'new column'` : sql``}
    )`);
  await db.execute(sql`
    create table local_test.children (
      id text primary key,
      parent_id bigint not null references local_test.parents (id),
      note text
    )`);
}

/** Every row of the backed-up tables, as exact JSON text. */
async function dump(db: Database): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const table of [
    'local_test.parents',
    'local_test.children',
    'public.user_settings',
    'public.users',
  ]) {
    const [row] = rows<{ rows: string }>(
      await db.execute(
        sql.raw(
          `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]')::text as rows from ${table} t`,
        ),
      ),
    );
    result[table] = row!.rows;
  }
  return result;
}

async function seed(db: Database) {
  const organizationId = newId('org');
  const userId = newId('usr');
  await db.execute(sql`
    insert into users (id, name, email, email_verified) values (${userId}, 'Local', 'local@example.test', true)`);
  await db.insert(userSettings).values([
    { organizationId, userId, key: 'appearance', value: { theme: 'dark', density: 'compact' } },
    { organizationId, userId, key: 'shortcuts', value: { preset: 'default' }, revision: 7 },
  ]);
  await db.execute(sql`
    insert into local_test.parents (big, data, meta, at) values
      (9007199254740993, '\\xdeadbeef', '{"nested": {"n": 12345678901234567890}}', '2026-11-03T10:00:00.123456Z'),
      (null, null, null, null)`);
  await db.execute(sql`
    insert into local_test.children (id, parent_id, note) values ('c1', 1, 'first'), ('c2', 2, null)`);
  return { organizationId, userId };
}

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cophrase-backup-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('local-only tables', () => {
  it('include secrets (ciphertext) but never the denied tables', () => {
    expect(CORE_LOCAL_ONLY_TABLES).toContain('public.secrets');
    expect(localTables(['public.secrets'])).toEqual([{ schema: 'public', name: 'secrets' }]);
    expect(() => localTables(['organization_keys'])).toThrow(/never be backed up/);
    expect(() => localTables(['public.command_id_keys'])).toThrow(/never be backed up/);
    // A host's own denied tables (here one of this test's tables) join the built-in ones.
    expect(() => localTables(['local_test.children'], ['local_test.children'])).toThrow(
      /never be backed up/,
    );
    expect(localTables(['local_test.children'])).toEqual([
      { schema: 'local_test', name: 'children' },
    ]);
    expect(localTables(['user_settings', 'public.user_settings', userSettings])).toEqual([
      { schema: 'public', name: 'user_settings' },
    ]);
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`local-data backup on ${driver.name}`, () => {
    let handles: DatabaseHandle[] = [];
    const create = async (variant?: 'current' | 'newer') => {
      const handle = await driver.create();
      handles.push(handle);
      await createLocalTables(handle.db, variant);
      return handle;
    };
    afterEach(async () => {
      for (const handle of handles) await handle.close();
      handles = [];
    });

    it('round-trips through a file into a fresh database, exactly and idempotently', async () => {
      const source = await create();
      await seed(source.db);
      const backup = await snapshotLocalData(source.db, TABLES);
      expect(backup.tables.map((table) => [table.table, table.rowCount])).toEqual([
        ['public.users', 1],
        ['public.organizations', 0],
        ['public.members', 0],
        ['public.user_settings', 2],
        ['public.organization_settings', 0],
        ['public.secrets', 0],
        ['public.blobs', 0],
        ['local_test.parents', 2],
        ['local_test.children', 2],
      ]);
      // Chunked reads (one row per transaction here) produce the same snapshot.
      const chunked = await snapshotLocalData(source.db, TABLES, undefined, { chunkRows: 1 });
      expect(chunked.contentHash).toBe(backup.contentHash);
      expect(chunked.tables).toEqual(backup.tables);
      // An aborted snapshot (the quit deadline) stops between chunks.
      await expect(
        snapshotLocalData(source.db, TABLES, undefined, { signal: AbortSignal.abort() }),
      ).rejects.toThrow(BackupDeadlineError);
      expect(backup.migrations.core).toMatch(/^\d{4}_/);
      const dir = tempDir();
      const written = await writeLocalBackup(dir, backup);
      expect(written.bytes).toBeGreaterThan(0);
      const read = await readLocalBackup(written.path);
      expect(read).toEqual(backup);

      const target = await create();
      const first = await restoreLocalBackup(target.db, read);
      expect(first.skipped).toEqual([]);
      // Parents before children, whatever the order in the file.
      const order = first.restored.map((entry) => entry.table);
      expect(order.indexOf('local_test.parents')).toBeLessThan(
        order.indexOf('local_test.children'),
      );
      expect(await dump(target.db)).toEqual(await dump(source.db));
      await restoreLocalBackup(target.db, read);
      expect(await dump(target.db)).toEqual(await dump(source.db));
      // The serial sequence continues after the restored ids.
      const [next] = rows<{ id: string | number }>(
        await target.db.execute(sql`insert into local_test.parents (big) values (1) returning id`),
      );
      expect(Number(next!.id)).toBe(3);
    });

    it('backs up only the rows a table filter names, keyed or not', async () => {
      const source = await create();
      await source.db.execute(
        sql`create table local_test.mixed (id text primary key, source text not null)`,
      );
      await source.db.execute(sql`create table local_test.loose (source text not null)`);
      await source.db.execute(
        sql`insert into local_test.mixed values ('a', 'app'), ('b', 'provider'), ('c', 'app')`,
      );
      await source.db.execute(sql`insert into local_test.loose values ('app'), ('provider')`);
      const filtered = [
        { schema: 'local_test', name: 'mixed', where: "source = 'app'" },
        { schema: 'local_test', name: 'loose', where: "source = 'app'" },
      ];
      expect(localTables(filtered)[0]).toEqual(filtered[0]);
      const backup = await snapshotLocalData(source.db, filtered, undefined, { chunkRows: 1 });
      expect(backup.tables.map((table) => [table.table, table.rowCount])).toEqual([
        ['local_test.mixed', 2],
        ['local_test.loose', 1],
      ]);
      expect(JSON.parse(backup.tables[0]!.rows) as unknown).toEqual([
        { id: 'a', source: 'app' },
        { id: 'c', source: 'app' },
      ]);
    });

    it('keeps references into tables outside the backup, including NOT NULL ones, and reports them', async () => {
      const source = await create();
      const target = await create();
      for (const { db } of [source, target]) {
        await db.execute(sql`
          create table local_test.refs (
            id text primary key,
            command_id text references public.commands (id) on delete set null,
            required_command_id text not null references public.commands (id))`);
      }
      const commandId = newId('cmd');
      await source.db.execute(sql`
        insert into commands (id, organization_id, actor, type, payload_hash, status)
        values (${commandId}, ${newId('org')}, 'user:test', 'test.command', 'hash', 'applied')`);
      await source.db.execute(
        sql`insert into local_test.refs values ('r1', ${commandId}, ${commandId})`,
      );
      const backup = await snapshotLocalData(source.db, ['local_test.refs']);
      const restored = await restoreLocalBackup(target.db, backup);
      expect(restored.skipped).toEqual([]);
      expect(restored.restored).toEqual([{ table: 'local_test.refs', rows: 1 }]);
      // The links survive (they resolve once the referenced table re-syncs) and are reported.
      expect(
        rows(
          await target.db.execute(
            sql`select id, command_id, required_command_id from local_test.refs`,
          ),
        ),
      ).toEqual([{ id: 'r1', command_id: commandId, required_command_id: commandId }]);
      expect(restored.dangling).toEqual(
        expect.arrayContaining([
          {
            table: 'local_test.refs',
            column: 'command_id',
            references: 'public.commands',
            rows: 1,
          },
          {
            table: 'local_test.refs',
            column: 'required_command_id',
            references: 'public.commands',
            rows: 1,
          },
        ]),
      );
      // Foreign-key checks are on again for normal writes.
      await expect(
        target.db.execute(sql`insert into local_test.refs values ('r2', null, ${newId('cmd')})`),
      ).rejects.toThrow();
    });

    it('restores into a newer schema by the columns both have', async () => {
      const source = await create();
      await seed(source.db);
      const backup = await snapshotLocalData(source.db, TABLES);
      const target = await create('newer');
      const result = await restoreLocalBackup(target.db, {
        ...backup,
        tables: [
          ...backup.tables,
          { table: 'local_test.gone', columns: ['id'], rowCount: 1, rows: '[{"id":1}]' },
        ],
      });
      expect(result.skipped).toEqual([
        { table: 'local_test.gone', reason: 'table does not exist' },
      ]);
      const restored = rows<{ big: string | number | null; added: string }>(
        await target.db.execute(
          sql`select big::text as big, added from local_test.parents order by id`,
        ),
      );
      expect(restored).toEqual([
        { big: '9007199254740993', added: 'new column' },
        { big: null, added: 'new column' },
      ]);
    });
  });
}

describe('backup files', () => {
  it('rotate to the newest five and ignore other files', async () => {
    const handle = await DRIVERS[0]!.create();
    try {
      await createLocalTables(handle.db);
      const dir = tempDir();
      writeFileSync(join(dir, 'notes.txt'), 'not a backup');
      writeFileSync(join(dir, '.tmp-local-backup-interrupted.json.gz'), 'partial');
      const paths: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const backup = await snapshotLocalData(
          handle.db,
          TABLES,
          () => new Date(Date.UTC(2026, 10, 3, 12, 0, i)),
        );
        paths.push((await writeLocalBackup(dir, backup)).path);
      }
      const kept = await listLocalBackups(dir);
      expect(kept.map((file) => file.path)).toEqual(paths.slice(2).reverse());
      expect(readdirSync(dir).sort()).toEqual(
        [...kept.map((file) => file.name), 'notes.txt'].sort(),
      );
    } finally {
      await handle.close();
    }
  });

  it('are written only when local data changed', async () => {
    const handle = await DRIVERS[0]!.create();
    try {
      await createLocalTables(handle.db);
      const ids = await seed(handle.db);
      const dir = tempDir();
      const backups = startLocalBackups({ db: handle.db, dir, tables: TABLES, everyMs: 3_600_000 });
      expect((await backups.backupNow()).written).toBe(true);
      expect(await backups.backupNow()).toEqual({ written: false, reason: 'unchanged' });

      await handle.db.execute(
        sql`update user_settings set value = '{"theme": "light"}' where user_id = ${ids.userId} and key = 'appearance'`,
      );
      // Table statistics (the dirty flag) are published with a short delay.
      await sleep(1200);
      await handle.db.execute(sql`select 1`);
      expect((await backups.backupNow()).written).toBe(true);
      // A final backup on quit compares content and skips identical data.
      expect(await backups.stop({ final: true })).toEqual({ written: false, reason: 'unchanged' });

      // A new process starts with the newest file's content hash and does not duplicate it.
      const again = startLocalBackups({ db: handle.db, dir, tables: TABLES, everyMs: 3_600_000 });
      expect(await again.backupNow()).toEqual({ written: false, reason: 'unchanged' });
      await again.stop();
      const files = await listLocalBackups(dir);
      expect(files).toHaveLength(2);
      const latest = await readLocalBackup(files[0]!.path);
      expect(latest.tables.find((table) => table.table === 'public.user_settings')?.rows).toContain(
        '"light"',
      );
    } finally {
      await handle.close();
    }
  });
});
