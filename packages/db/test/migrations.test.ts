// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Database, DatabaseHandle } from '../src/database.ts';
import {
  MigrationError,
  assertMigrationsApplied,
  coreMigrations,
  countSqlStatements,
  normalizeMigrationSql,
  migrationStatus,
  orderModules,
  runMigrations,
} from '../src/migrations.ts';
import { commands } from '../src/schema/platform.ts';
import { pendingSchemaChanges } from '../src/testing.ts';
import { DRIVERS } from './drivers.ts';
import { items } from './fixtures/module-a/schema.ts';
import { itemTags } from './fixtures/module-b/schema.ts';
import { moduleA, moduleB } from './fixtures/modules.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

async function tablesIn(db: Database, schema: string): Promise<string[]> {
  const result = await db.execute(
    sql`select table_name from information_schema.tables where table_schema = ${schema} order by table_name`,
  );
  return rows<{ table_name: string }>(result).map((row) => row.table_name);
}

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A writable copy of module A's migrations folder. */
function copyModuleA(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cophrase-migrations-'));
  scratch.push(dir);
  cpSync(moduleA.migrationsFolder, dir, { recursive: true });
  return dir;
}

describe('countSqlStatements', () => {
  it('ignores semicolons in comments, strings, identifiers and dollar quotes', () => {
    expect(countSqlStatements('-- only a comment\n')).toBe(0);
    expect(countSqlStatements('SELECT 1;')).toBe(1);
    expect(countSqlStatements('-- a; b\nSELECT 1; -- trailing; comment')).toBe(1);
    expect(countSqlStatements(`SELECT 'a;b', "c;d", E'it\\'s;' /* x; /* y; */ */;`)).toBe(1);
    expect(
      countSqlStatements(
        'CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; SELECT 2; $body$ LANGUAGE sql;',
      ),
    ).toBe(1);
    expect(countSqlStatements('SELECT 1; SELECT 2')).toBe(2);
    expect(countSqlStatements('SELECT 1;\n;\n')).toBe(1);
  });

  it('normalizes line endings and trailing whitespace', () => {
    expect(normalizeMigrationSql('a  \r\nb\t\r\n\n')).toBe('a\nb');
  });
});

describe('orderModules', () => {
  it('puts core first and dependencies before dependents', () => {
    expect(orderModules([moduleB, moduleA]).map((m) => m.id)).toEqual([
      'core',
      'module-a',
      'module-b',
    ]);
  });

  it('rejects missing dependencies, cycles, duplicates and the reserved id', () => {
    expect(() => orderModules([moduleB])).toThrow(
      /"module-b" requires "module-a", which is not loaded/,
    );
    expect(() =>
      orderModules([
        { ...moduleA, requires: ['module-b'] },
        { ...moduleB, requires: ['module-a'] },
      ]),
    ).toThrow(/cycle: module-a -> module-b -> module-a/);
    expect(() => orderModules([moduleA, moduleA])).toThrow(/listed twice/);
    expect(() => orderModules([{ ...moduleA, id: 'core' }])).toThrow(/reserved/);
  });
});

describe('module migrations never contain core tables', () => {
  for (const module of [moduleA, moduleB]) {
    it(module.id, () => {
      const folder = module.migrationsFolder;
      const text = readdirSync(folder)
        .filter((file) => file.endsWith('.sql'))
        .map((file) => readFileSync(join(folder, file), 'utf8'))
        .join('\n');
      expect(text).not.toMatch(
        /CREATE TABLE "(public"\.")?(commands|changes|jobs|users|organizations)"/,
      );
      expect(text).not.toMatch(/CREATE TABLE "public"/);
    });
  }
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`per-module migrations on ${driver.name}`, () => {
    let handle: DatabaseHandle | undefined;
    afterEach(async () => {
      await handle?.close();
      handle = undefined;
    });

    it('applies core then modules in dependency order, each with its own journal', async () => {
      handle = await driver.create({ migrate: false });
      const { db } = handle;
      await runMigrations(db, [moduleB, moduleA]);

      expect(await tablesIn(db, 'public')).toEqual(
        expect.arrayContaining([
          'changes',
          'commands',
          'jobs',
          'secrets',
          'users',
          'organizations',
          'members',
        ]),
      );
      expect(await tablesIn(db, 'module_a')).toEqual(['items']);
      expect(await tablesIn(db, 'module_b')).toEqual(['item_tags']);
      expect(await tablesIn(db, 'drizzle')).toEqual([
        '__migrations_core',
        '__migrations_module_a',
        '__migrations_module_b',
      ]);
      await expect(assertMigrationsApplied(db, [moduleA, moduleB])).resolves.toBeUndefined();

      // Cross-schema foreign keys hold in both directions of the chain.
      const commandId = newId('cmd');
      const organizationId = newId('org');
      await db.insert(commands).values({
        id: commandId,
        organizationId,
        actor: 'user:test',
        type: 'test.run',
        payloadHash: 'h',
        status: 'applied',
      });
      const [item] = await db
        .insert(items)
        .values({ organizationId, commandId, title: 'first' })
        .returning();
      await db.insert(itemTags).values({ itemId: item!.id, tag: 'a' });
      await expect(
        db.insert(itemTags).values({ itemId: newId('dmn'), tag: 'b' }),
      ).rejects.toThrow();
      await expect(
        db.insert(items).values({ organizationId, commandId: newId('cmd'), title: 'dangling' }),
      ).rejects.toThrow();
      // Module A's hand-written TypeID CHECK.
      await expect(
        db.insert(items).values({ id: 'dmn_bad' as never, organizationId, title: 'bad' }),
      ).rejects.toThrow();
    });

    it('is idempotent and applies only what is pending', async () => {
      handle = await driver.create({ migrate: false });
      const { db } = handle;
      await runMigrations(db, [moduleA]);
      const before = await migrationStatus(db, [moduleA, moduleB]);
      expect(before.map(({ id, applied, total }) => ({ id, applied, total }))).toEqual([
        { id: 'core', applied: 1, total: 1 },
        { id: 'module-a', applied: 2, total: 2 },
        { id: 'module-b', applied: 0, total: 1 },
      ]);
      await runMigrations(db, [moduleA, moduleB]);
      await runMigrations(db, [moduleA, moduleB]);
      await expect(assertMigrationsApplied(db, [moduleA, moduleB])).resolves.toBeUndefined();
    });

    it('refuses to boot when a module journal is not fully applied, naming the module', async () => {
      handle = await driver.create({ migrate: false });
      const { db } = handle;
      await expect(assertMigrationsApplied(db, [])).rejects.toThrow(/module\(s\) "core"/);
      await runMigrations(db, [moduleA]);
      const error = await assertMigrationsApplied(db, [moduleA, moduleB]).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as Error).message).toMatch(/module\(s\) "module-b":/);
      expect((error as Error).message).toMatch(/module-b: 1 pending \(0000_item_tags\)/);
      expect((error as Error).message).not.toMatch(/"module-a"/);
    });

    it('fails clearly when a module has no migrations folder', async () => {
      handle = await driver.create({ migrate: false });
      const missing = { id: 'module-x', migrationsFolder: join(moduleA.migrationsFolder, 'nope') };
      await expect(runMigrations(handle.db, [missing])).rejects.toThrow(/module "module-x"/);
      await expect(assertMigrationsApplied(handle.db, [missing])).rejects.toThrow(
        /module "module-x"/,
      );
    });

    it('matches applied migrations by tag on normalized content', async () => {
      handle = await driver.create({ migrate: false });
      const folder = copyModuleA();
      const copy = { ...moduleA, migrationsFolder: folder };
      await runMigrations(handle.db, [copy]);
      // CRLF line endings and trailing whitespace do not count as a change...
      const file = join(folder, '0000_items.sql');
      writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '  \r\n') + '\n\n');
      await expect(assertMigrationsApplied(handle.db, [copy])).resolves.toBeUndefined();
      await runMigrations(handle.db, [copy]);
      // ...but an edited statement does.
      writeFileSync(file, readFileSync(file, 'utf8').replace('"title" text', '"title" varchar'));
      await expect(assertMigrationsApplied(handle.db, [copy])).rejects.toThrow(
        /module-a: changed after apply \(0000_items\)/,
      );
      await expect(runMigrations(handle.db, [copy])).rejects.toThrow(/0000_items was changed/);
    });

    it('rejects a chunk with more than one statement before running anything', async () => {
      handle = await driver.create({ migrate: false });
      const folder = copyModuleA();
      writeFileSync(
        join(folder, '0001_items_constraints.sql'),
        `ALTER TABLE "module_a"."items" ADD COLUMN "a" text;\nALTER TABLE "module_a"."items" ADD COLUMN "b" text;\n`,
      );
      const copy = { ...moduleA, migrationsFolder: folder };
      await expect(runMigrations(handle.db, [copy])).rejects.toThrow(
        /0001_items_constraints\.sql chunk 1 has more than one SQL statement/,
      );
      expect(await tablesIn(handle.db, 'public')).toEqual([]);
    });

    it('runs beforeMigrate in the transaction, before any journal is read', async () => {
      handle = await driver.create({ migrate: false });
      const seen: string[][] = [];
      const given: string[][] = [];
      await runMigrations(handle.db, [moduleA], {
        beforeMigrate: async (tx, modules) => {
          given.push(modules.map((module) => module.id));
          seen.push(await tablesIn(tx, 'drizzle'));
          // Its writes commit with the migrations.
          await tx.execute(sql`create table if not exists public.marker (id int)`);
        },
      });
      expect(seen).toEqual([[]]);
      // The modules of the run, in its order: core first.
      expect(given).toEqual([['core', moduleA.id]]);
      expect(await tablesIn(handle.db, 'public')).toContain('marker');

      await expect(
        runMigrations(handle.db, [moduleA, moduleB], {
          beforeMigrate: () => Promise.reject(new Error('refused')),
        }),
      ).rejects.toThrow('refused');
      expect(await tablesIn(handle.db, 'module_b')).toEqual([]);
    });

    it('ignores applied tags it does not know, and refuses a journal holding only such tags', async () => {
      handle = await driver.create({ migrate: false });
      const { db } = handle;
      await runMigrations(db, [moduleA]);
      // Rows of migrations another version applied beside this one's: ignored.
      await db.execute(
        sql`insert into drizzle.__migrations_module_a (hash, created_at, tag) values ('other', 1, '9999_other')`,
      );
      await runMigrations(db, [moduleA]);
      await assertMigrationsApplied(db, [moduleA]);

      // Only another version's rows: refused before any statement runs (no "already exists").
      await db.execute(sql`delete from drizzle.__migrations_module_a where tag <> '9999_other'`);
      const failed = await runMigrations(db, [moduleA]).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(MigrationError);
      expect((failed as Error).message).toBe(
        'module "module-a": this database was migrated by a different version of the app and cannot be opened by this one',
      );
      const journal = rows<{ tag: string }>(
        await db.execute(sql`select tag from drizzle.__migrations_module_a`),
      );
      expect(journal).toEqual([{ tag: '9999_other' }]);
    });

    it('rolls back everything when a migration fails', async () => {
      handle = await driver.create({ migrate: false });
      const broken = {
        id: 'module-b',
        migrationsFolder: moduleB.migrationsFolder,
        requires: [],
      };
      // module-b without module-a fails on its foreign key into module_a.
      await expect(runMigrations(handle.db, [broken])).rejects.toThrow();
      expect(await tablesIn(handle.db, 'public')).toEqual([]);
    });
  });
}

describe('core migrations folder', () => {
  it('is one generated migration that starts with the pgvector extension', () => {
    const journal = JSON.parse(
      readFileSync(join(coreMigrations.migrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    expect(journal.entries.map((entry) => entry.tag)).toEqual(['0000_initial']);
    const text = readFileSync(join(coreMigrations.migrationsFolder, '0000_initial.sql'), 'utf8');
    const [first] = text.split('--> statement-breakpoint');
    expect(first).toMatch(/^-- .*\nCREATE EXTENSION IF NOT EXISTS vector;\s*$/);
  });

  it('agrees with the core schema', async () => {
    const schema = await import('../src/schema/index.ts');
    await expect(pendingSchemaChanges(schema, coreMigrations.migrationsFolder)).resolves.toEqual(
      [],
    );
  });
});
