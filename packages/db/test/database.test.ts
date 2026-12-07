// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { typeIdCheckSql } from '../src/columns.ts';
import { createDatabase, insideTransaction, type DatabaseHandle } from '../src/database.ts';
import { runMigrations } from '../src/migrations.ts';
import { commands, secrets } from '../src/schema/platform.ts';
import { createTestPostgres } from '../src/testing.ts';
import { DRIVERS, postgresEnabled } from './drivers.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

describe('typeIdCheckSql', () => {
  it('builds the prefix CHECK', () => {
    expect(typeIdCheckSql({ schema: 'notes_demo', table: 'notes', prefix: 'dmn' })).toBe(
      `ALTER TABLE "notes_demo"."notes" ADD CONSTRAINT "notes_id_typeid_check" CHECK ("id" ~ '^dmn_[0-9a-z]{26}$');`,
    );
  });
});

describe('PGlite in a data directory', () => {
  it('persists across reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cophrase-db-'));
    try {
      const first = await createDatabase({ dataDir: dir });
      expect(first.driver).toBe('pglite');
      await runMigrations(first.db);
      const organizationId = newId('org');
      await first.db.insert(commands).values({
        organizationId,
        actor: 'system:test',
        type: 'test.persist',
        payloadHash: 'h',
        status: 'applied',
      });
      await first.close();
      const second = await createDatabase({ dataDir: dir });
      const found = await second.db
        .select()
        .from(commands)
        .where(eq(commands.organizationId, organizationId));
      expect(found).toHaveLength(1);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`core schema on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await driver.create();
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('reports whether code runs inside a transaction (savepoints included, not after)', async () => {
      expect(insideTransaction()).toBe(false);
      const seen = await handle.db.transaction(async (tx) => {
        const outer = insideTransaction();
        const nested = await tx.transaction(() => Promise.resolve(insideTransaction()));
        await tx.execute(sql`select 1`);
        return { outer, nested, afterAwait: insideTransaction() };
      });
      expect(seen).toEqual({ outer: true, nested: true, afterAwait: true });
      expect(insideTransaction()).toBe(false);
      // A rolled-back transaction leaves the scope too.
      await expect(
        handle.db.transaction(() => Promise.reject(new Error('rolled back'))),
      ).rejects.toThrow('rolled back');
      expect(insideTransaction()).toBe(false);
      // Concurrent work outside the transaction is not inside it.
      let release!: () => void;
      const held = handle.db.transaction(() => new Promise<void>((resolve) => (release = resolve)));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(insideTransaction()).toBe(false);
      release();
      await held;
    });

    it('has pgvector', async () => {
      const result = await handle.db.execute(
        sql`select ('[1,2,3]'::vector <-> '[1,2,5]'::vector)::float8 as distance`,
      );
      expect(rows<{ distance: number }>(result)[0]?.distance).toBe(2);
    });

    it('stores every TypeID column as text COLLATE "C"', async () => {
      const result = await handle.db.execute(sql`
        select table_name, column_name, collation_name from information_schema.columns
        where table_schema = 'public' and (column_name = 'id' or column_name like '%\_id')
          and data_type = 'text'
          and column_name not in ('account_id', 'provider_id', 'config_id', 'scope_id', 'entity_id')
        order by table_name, column_name`);
      const columns = rows<{
        table_name: string;
        column_name: string;
        collation_name: string | null;
      }>(result);
      expect(columns.length).toBeGreaterThan(20);
      expect(columns.filter((column) => column.collation_name !== 'C')).toEqual([]);
    });

    it('has a TypeID prefix CHECK on every id primary key', async () => {
      const result = await handle.db.execute(sql`
        select c.relname as table_name from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid and a.attname = 'id'
        where n.nspname = 'public' and c.relkind = 'r'
          and not exists (
            select 1 from pg_constraint k
            where k.conrelid = c.oid and k.contype = 'c' and k.conname = c.relname || '_id_typeid_check'
          )`);
      expect(rows<{ table_name: string }>(result)).toEqual([]);
      await expect(
        handle.db.insert(commands).values({
          id: 'job_00000000000000000000000000' as never,
          organizationId: newId('org'),
          actor: 'system:test',
          type: 'test.bad',
          payloadHash: 'h',
          status: 'applied',
        }),
      ).rejects.toThrow();
    });

    it('round-trips bytea ciphertext', async () => {
      const ciphertext = new Uint8Array([0, 1, 2, 250, 255]);
      const organizationId = newId('org');
      const [row] = await handle.db
        .insert(secrets)
        .values({ organizationId, owner: organizationId, kind: 'test', ciphertext, keyVersion: 1 })
        .returning();
      expect(row!.id.startsWith('sec_')).toBe(true);
      const [read] = await handle.db.select().from(secrets).where(eq(secrets.id, row!.id));
      expect(read!.ciphertext).toBeInstanceOf(Uint8Array);
      expect([...read!.ciphertext]).toEqual([...ciphertext]);
    });
  });
}

describe.skipIf(!postgresEnabled)('Postgres close', () => {
  it('returns only after every pooled connection has ended', async () => {
    const server = await createTestPostgres({ migrate: false });
    try {
      const handle = await createDatabase({ databaseUrl: server.databaseUrl, poolMax: 8 });
      // Eight connections at once, all idle in the pool afterwards.
      await Promise.all(
        Array.from({ length: 8 }, () => handle.db.execute(sql`select pg_sleep(0.05)`)),
      );
      // An already open connection, so the check runs the moment close returns, as a
      // `drop database ... with (force)` would. (The contract only: the race it guards, a
      // terminated backend's 57P01 reaching the pool as an uncaught error, shows under load.)
      await server.db.execute(sql`select 1`);
      await handle.close();
      const left = rows<{ n: number }>(
        await server.db.execute(
          sql`select count(*)::int as n from pg_stat_activity
            where datname = ${server.databaseName} and pid <> pg_backend_pid()`,
        ),
      );
      expect(left[0]?.n).toBe(0);
    } finally {
      await server.close();
    }
  });
});
