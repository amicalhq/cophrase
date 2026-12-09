// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import {
  existsSync,
  fstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CORE_LOCAL_ONLY_TABLES, snapshotLocalData, writeLocalBackup } from '../src/backup.ts';
import type { Database, DatabaseHandle } from '../src/database.ts';
import {
  createDataDirTemplate,
  EmbeddedDatabaseError,
  openEmbeddedDatabase,
  resourceErrorCode,
} from '../src/embedded.ts';
import { createDatabase } from '../src/database.ts';
import { checkIntegrity, recordSchemaHash } from '../src/integrity.ts';
import { MigrationError, migrationsTableFor } from '../src/migrations.ts';
import { userSettings } from '../src/schema/platform.ts';
import { DRIVERS } from './drivers.ts';
import { moduleA, moduleB } from './fixtures/modules.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

const dirs: string[] = [];
const tempDir = (prefix = 'cophrase-integrity-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`checkIntegrity on ${driver.name}`, () => {
    let handle: DatabaseHandle | undefined;
    afterEach(async () => {
      await handle?.close();
      handle = undefined;
    });

    it('passes on a healthy database and detects schema drift and changed migrations', async () => {
      handle = await driver.create({ modules: [moduleA] });
      const { db } = handle;
      await recordSchemaHash(db);
      const healthy = await checkIntegrity(db, [moduleA]);
      expect(healthy.problems).toEqual([]);
      expect(healthy.ok).toBe(true);
      expect(healthy.tables).toBeGreaterThan(10);

      await db.execute(sql`alter table module_a.items add column sneaked text`);
      const drift = await checkIntegrity(db, [moduleA]);
      expect(drift.problems.map((problem) => problem.check)).toEqual(['schema_hash']);

      await db.execute(sql`alter table module_a.items drop column sneaked`);
      expect((await checkIntegrity(db, [moduleA])).ok).toBe(true);
      await db.execute(
        sql.raw(
          `update drizzle.${migrationsTableFor('module-a')} set hash = 'tampered' where id = 1`,
        ),
      );
      const changed = await checkIntegrity(db, [moduleA]);
      expect(changed.problems).toContainEqual(
        expect.objectContaining({ check: 'migrations', subject: 'module-a' }),
      );
    });
  });
}

/** The local identity and two settings rows: what the user must not lose. */
async function seedLocalData(db: Database) {
  const userId = newId('usr');
  const organizationId = newId('org');
  await db.execute(sql`
    insert into users (id, name, email, email_verified) values (${userId}, 'Local', 'local@example.test', true)`);
  await db.execute(sql`
    insert into organizations (id, name, slug, created_at) values (${organizationId}, 'Local', 'local', now())`);
  await db.insert(userSettings).values([
    { organizationId, userId, key: 'appearance', value: { theme: 'dark' } },
    { organizationId, userId, key: 'mailbox_order', value: ['a', 'b'] },
  ]);
  return { userId, organizationId };
}

async function settings(db: Database) {
  return rows<{ user_id: string; key: string; value: unknown }>(
    await db.execute(sql`select user_id, key, value from user_settings order by key`),
  );
}

async function relationPath(db: Database, table: string): Promise<string> {
  const [row] = rows<{ path: string }>(
    await db.execute(sql`select pg_relation_filepath(${table}) as path`),
  );
  return row!.path;
}

describe('openEmbeddedDatabase', () => {
  // `/dev/fd` lists the process's open files on macOS and Linux.
  it.skipIf(process.platform === 'win32')(
    'leaves none of its files open when a damaged data directory fails to start',
    async () => {
      const dataDir = join(tempDir(), 'pglite');
      const opened = await openEmbeddedDatabase({ dataDir, modules: [moduleA] });
      await opened.handle.close();
      const control = join(dataDir, 'global', 'pg_control');
      truncateSync(control, 100);
      await expect(createDatabase({ dataDir })).rejects.toThrow();
      const { dev, ino } = statSync(control);
      const open = readdirSync('/dev/fd').filter((fd) => {
        try {
          const stats = fstatSync(Number(fd));
          return stats.dev === dev && stats.ino === ino;
        } catch {
          return false;
        }
      });
      expect(open).toEqual([]);
    },
  );

  it('creates, migrates and reopens a data directory', async () => {
    const root = tempDir();
    const dataDir = join(root, 'pglite');
    const first = await openEmbeddedDatabase({ dataDir, modules: [moduleA] });
    expect(first.created).toBe(true);
    expect(first.recovery).toBeUndefined();
    await first.handle.close();
    const second = await openEmbeddedDatabase({ dataDir, modules: [moduleA] });
    expect(second.created).toBe(false);
    expect(second.recovery).toBeUndefined();
    await second.handle.close();
  });

  for (const damage of ['pg_control', 'relation file'] as const) {
    it(`detects a truncated ${damage}, rebuilds, and restores the latest backup`, async () => {
      const root = tempDir();
      const dataDir = join(root, 'pglite');
      const backupsDir = join(root, 'backups');
      const opened = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
      const { db } = opened.handle;
      const ids = await seedLocalData(db);
      const before = await settings(db);
      await writeLocalBackup(backupsDir, await snapshotLocalData(db, CORE_LOCAL_ONLY_TABLES));
      const heap = await relationPath(db, 'user_settings');
      await opened.handle.close();

      if (damage === 'pg_control') truncateSync(join(dataDir, 'global', 'pg_control'), 100);
      else truncateSync(join(dataDir, heap), 0);

      const logged: string[] = [];
      const reopened = await openEmbeddedDatabase({
        dataDir,
        modules: [moduleA],
        backupsDir,
        log: {
          info: () => {},
          warn: (_obj, message) => logged.push(message ?? ''),
          error: (_obj, message) => logged.push(message ?? ''),
        },
      });
      try {
        const { recovery } = reopened;
        expect(recovery).toBeDefined();
        expect(recovery!.problems.map((problem) => problem.check)).toContain(
          damage === 'pg_control' ? 'open' : 'table',
        );
        if (damage === 'relation file') {
          expect(recovery!.problems).toContainEqual(
            expect.objectContaining({ check: 'table', subject: 'public.user_settings' }),
          );
        }
        // The damaged directory is kept, never deleted.
        expect(existsSync(recovery!.corruptDataDir)).toBe(true);
        expect(recovery!.corruptDataDir).toMatch(/data-corrupt-\d{8}T\d{9}Z$/);
        expect(recovery!.resumed).toBe(false);
        expect(readdirSync(root).sort()).toEqual(
          [
            'backups',
            'pglite',
            'pglite.recovery-pending.json',
            basename(recovery!.corruptDataDir),
          ].sort(),
        );
        expect(recovery!.backup?.skipped).toEqual([]);
        expect(logged).toContain('embedded database rebuilt');

        // Settings and the local identity survive; the rebuilt database is healthy.
        expect(await settings(reopened.handle.db)).toEqual(before);
        const [user] = rows<{ id: string }>(
          await reopened.handle.db.execute(sql`select id from users`),
        );
        expect(user?.id).toBe(ids.userId);
        expect((await checkIntegrity(reopened.handle.db, [moduleA])).ok).toBe(true);
      } finally {
        await reopened.handle.close();
      }
      // Until it is completed, every start reports the recovery again (hooks re-run).
      const resumed = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
      expect(resumed.recovery?.resumed).toBe(true);
      await resumed.completeRecovery();
      await resumed.handle.close();
      // And it opens normally afterwards.
      const again = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
      expect(again.recovery).toBeUndefined();
      await again.handle.close();
    }, 120_000);
  }

  /** A healthy database with local data and a backup of it. */
  async function prepared(root: string) {
    const dataDir = join(root, 'pglite');
    const backupsDir = join(root, 'backups');
    const opened = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
    const ids = await seedLocalData(opened.handle.db);
    const before = await settings(opened.handle.db);
    await writeLocalBackup(
      backupsDir,
      await snapshotLocalData(opened.handle.db, CORE_LOCAL_ONLY_TABLES),
    );
    await opened.handle.close();
    return { dataDir, backupsDir, ids, before };
  }

  it('leaves the original untouched when a rebuild fails, and a later start restores it', async () => {
    const root = tempDir();
    const { dataDir, backupsDir, ids, before } = await prepared(root);
    truncateSync(join(dataDir, 'global', 'pg_control'), 100);
    const broken = { id: 'broken', migrationsFolder: join(root, 'missing-migrations') };
    const failed = await openEmbeddedDatabase({
      dataDir,
      modules: [moduleA, broken],
      backupsDir,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(EmbeddedDatabaseError);
    expect((failed as EmbeddedDatabaseError).kind).toBe('rebuild');
    // No rebuild directory, no pending record, the damaged original still in place.
    expect(readdirSync(root).sort()).toEqual(['backups', 'pglite']);
    expect(statSync(join(dataDir, 'global', 'pg_control')).size).toBe(100);

    const reopened = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
    try {
      expect(reopened.recovery?.backup).not.toBeNull();
      expect(await settings(reopened.handle.db)).toEqual(before);
      const [user] = rows<{ id: string }>(
        await reopened.handle.db.execute(sql`select id from users`),
      );
      expect(user?.id).toBe(ids.userId);
    } finally {
      await reopened.handle.close();
    }
  }, 120_000);

  it('finishes a swap that a crash interrupted between its renames', async () => {
    const root = tempDir();
    const { dataDir, backupsDir, before } = await prepared(root);
    truncateSync(join(dataDir, 'global', 'pg_control'), 100);
    const rebuilt = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
    await rebuilt.handle.close();
    // Undo the second rename, as if the process died right after the first one.
    const pending = JSON.parse(
      readFileSync(join(root, 'pglite.recovery-pending.json'), 'utf8'),
    ) as { rebuildDir: string };
    renameSync(dataDir, pending.rebuildDir);

    const resumed = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir });
    try {
      expect(resumed.recovery).toMatchObject({ resumed: true });
      expect(await settings(resumed.handle.db)).toEqual(before);
      await resumed.completeRecovery();
      expect(existsSync(pending.rebuildDir)).toBe(false);
      expect(existsSync(join(root, 'pglite.recovery-pending.json'))).toBe(false);
    } finally {
      await resumed.handle.close();
    }
  }, 120_000);

  it('never rebuilds a healthy directory for pending migrations or an extra runtime index', async () => {
    const root = tempDir();
    const { dataDir, backupsDir } = await prepared(root);
    // Pending migrations (an app upgrade) start normally and migrate.
    const upgraded = await openEmbeddedDatabase({
      dataDir,
      modules: [moduleA, moduleB],
      backupsDir,
    });
    expect(upgraded.recovery).toBeUndefined();
    expect(upgraded.created).toBe(false);
    await upgraded.handle.close();
    // An index created outside migrations, with more migrations pending: a fatal schema
    // error for the user to see, not damage. Nothing is moved or rebuilt.
    const raw = await createDatabase({ dataDir });
    await raw.db.execute(sql`create index runtime_extra_idx on user_settings (key)`);
    await raw.close();
    const pendingFolder = { id: 'module-c', migrationsFolder: moduleB.migrationsFolder };
    const failed = await openEmbeddedDatabase({
      dataDir,
      modules: [moduleA, moduleB, pendingFolder],
      backupsDir,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toMatchObject({ name: 'EmbeddedDatabaseError', kind: 'schema' });
    expect(readdirSync(root).sort()).toEqual(['backups', 'pglite']);
  }, 120_000);

  it('refuses to start, without rebuilding, when the schema drifted from the recorded hash', async () => {
    const root = tempDir();
    const { dataDir, backupsDir } = await prepared(root);
    const raw = await createDatabase({ dataDir });
    await raw.db.execute(sql`create index runtime_extra_idx on user_settings (key)`);
    await raw.close();
    const failed = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toMatchObject({ name: 'EmbeddedDatabaseError', kind: 'schema' });
    expect(readdirSync(root).sort()).toEqual(['backups', 'pglite']);
  }, 120_000);

  it('refuses, without rebuilding or migrating, a data directory another version of the app migrated', async () => {
    const root = tempDir();
    const { dataDir, backupsDir, before } = await prepared(root);
    // Core's journal as another version's migrations left it: tags this code does not know.
    const other = await createDatabase({ dataDir });
    await other.db.execute(
      sql.raw(`update drizzle.${migrationsTableFor('core')} set tag = 'other_' || tag`),
    );
    await recordSchemaHash(other.db);
    const journal = async (db: Database) =>
      rows<{ tag: string; hash: string }>(
        await db.execute(
          sql.raw(`select tag, hash from drizzle.${migrationsTableFor('core')} order by id`),
        ),
      );
    const journalBefore = await journal(other.db);
    await other.close();

    const failed = await openEmbeddedDatabase({ dataDir, modules: [moduleA], backupsDir }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(MigrationError);
    expect((failed as Error).message).toBe(
      'module "core": this database was migrated by a different version of the app and cannot be opened by this one',
    );
    // Not damage: nothing moved, rebuilt or restored, and the data and journal as they were.
    expect(readdirSync(root).sort()).toEqual(['backups', 'pglite']);
    const after = await createDatabase({ dataDir });
    try {
      expect(await settings(after.db)).toEqual(before);
      expect(await journal(after.db)).toEqual(journalBefore);
    } finally {
      await after.close();
    }
  }, 120_000);

  it('treats ENOSPC and permission errors at open as fatal, never as damage', async () => {
    const root = tempDir();
    const { dataDir, backupsDir } = await prepared(root);
    const enospc = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    const failed = await openEmbeddedDatabase({
      dataDir,
      modules: [moduleA],
      backupsDir,
      openDatabase: () => Promise.reject(new Error('could not open', { cause: enospc })),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toMatchObject({ name: 'EmbeddedDatabaseError', kind: 'resource' });
    expect(readdirSync(root).sort()).toEqual(['backups', 'pglite']);
    expect(resourceErrorCode(new Error('could not write: No space left on device'))).toBe('ENOSPC');
    expect(resourceErrorCode(new Error('invalid page in block 0'))).toBeUndefined();
  }, 120_000);

  it('rebuilds an empty database when no backup exists', async () => {
    const root = tempDir();
    const dataDir = join(root, 'pglite');
    const opened = await openEmbeddedDatabase({ dataDir, modules: [] });
    await opened.handle.close();
    truncateSync(join(dataDir, 'global', 'pg_control'), 0);
    const reopened = await openEmbeddedDatabase({
      dataDir,
      modules: [],
      backupsDir: join(root, 'backups'),
    });
    expect(reopened.recovery?.backup).toBeNull();
    expect(await settings(reopened.handle.db)).toEqual([]);
    await reopened.handle.close();
  }, 120_000);

  it('initialises a first run from a data directory template', async () => {
    const root = tempDir();
    const template = join(root, 'template.tar.gz');
    const bytes = await createDataDirTemplate(template);
    expect(bytes).toBeGreaterThan(1024 * 1024);
    expect(readdirSync(root)).toEqual(['template.tar.gz']);
    const opened = await openEmbeddedDatabase({
      dataDir: join(root, 'pglite'),
      modules: [moduleA],
      template: new Uint8Array(readFileSync(template)),
    });
    expect(opened.created).toBe(true);
    expect((await checkIntegrity(opened.handle.db, [moduleA])).ok).toBe(true);
    await opened.handle.close();
  }, 120_000);
});
