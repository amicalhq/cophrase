// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_ROLE_MARKER,
  AppRoleError,
  ensureAppRole,
  scramSha256Verifier,
} from '../src/app-role.ts';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestPostgres,
} from '../src/testing.ts';
import { moduleA } from './fixtures/modules.ts';

const PASSWORD = /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/;

describe('scramSha256Verifier', () => {
  it('builds the verifier format Postgres stores', () => {
    expect(scramSha256Verifier('correct horse battery')).toMatch(PASSWORD);
    const salt = Buffer.alloc(16, 7);
    expect(scramSha256Verifier('same-password-1234', salt)).toBe(
      scramSha256Verifier('same-password-1234', salt),
    );
  });
});

describe('ensureAppRole on PGlite', () => {
  it('refuses the embedded database', async () => {
    const handle = await createTestPglite({ migrate: false });
    try {
      await expect(
        ensureAppRole(handle.db, { role: 'app', password: 'a'.repeat(20) }),
      ).rejects.toThrow(AppRoleError);
    } finally {
      await handle.close();
    }
  });
});

const serverUrl = testPostgresUrl();

describe.skipIf(!serverUrl)('ensureAppRole on Postgres', () => {
  const suffix = randomBytes(4).toString('hex');
  const app = `app_test_${suffix}`;
  const other = `other_test_${suffix}`;
  const elevated = `elevated_test_${suffix}`;
  const foreign = `foreign_test_${suffix}`;
  const shared = `shared_test_${suffix}`;
  const owning = `owning_test_${suffix}`;
  const stranger = `stranger_test_${suffix}`;
  const password = `pw-${randomBytes(12).toString('hex')}`;
  let handle: TestPostgres;

  const admin = async <T>(run: (client: pg.Client) => Promise<T>): Promise<T> => {
    const client = new pg.Client({ connectionString: handle.databaseUrl });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };
  const connectAs = async (role: string, secret: string): Promise<pg.Client> => {
    const url = new URL(handle.databaseUrl);
    url.username = role;
    url.password = secret;
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return client;
  };
  const privilege = async (query: string): Promise<boolean> =>
    admin(async (client) => (await client.query<{ ok: boolean }>(query)).rows[0]!.ok);

  beforeAll(async () => {
    handle = await createTestPostgres({ modules: [moduleA] });
    await ensureAppRole(handle.db, { role: app, password });
  });

  afterAll(async () => {
    await handle?.close();
    const cleanup = new pg.Client({ connectionString: serverUrl });
    await cleanup.connect();
    try {
      for (const role of [other, shared, foreign, elevated, owning, stranger, app]) {
        await cleanup.query(`drop role if exists "${role}"`);
      }
    } finally {
      await cleanup.end();
    }
  });

  it('creates a plain login role without elevated attributes', async () => {
    const row = await admin(
      async (client) =>
        (
          await client.query<Record<string, boolean>>(
            `select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
               from pg_roles where rolname = $1`,
            [app],
          )
        ).rows[0],
    );
    expect(row).toEqual({
      rolcanlogin: true,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
    });
  });

  it('grants data access on module and core tables, read-only journals, no DDL', async () => {
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'module_a.items', 'SELECT, INSERT, UPDATE, DELETE') as ok`,
      ),
    ).toBe(true);
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'public.commands', 'SELECT, INSERT, UPDATE, DELETE') as ok`,
      ),
    ).toBe(true);
    expect(
      await privilege(`select has_table_privilege('${app}', 'module_a.items', 'TRUNCATE') as ok`),
    ).toBe(false);
    expect(
      await privilege(`select has_table_privilege('${app}', 'module_a.items', 'REFERENCES') as ok`),
    ).toBe(false);
    expect(
      await privilege(`select has_table_privilege('${app}', 'module_a.items', 'TRIGGER') as ok`),
    ).toBe(false);
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'drizzle.__migrations_core', 'SELECT') as ok`,
      ),
    ).toBe(true);
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'drizzle.__migrations_core', 'INSERT') as ok`,
      ),
    ).toBe(false);
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'drizzle.__migrations_core', 'UPDATE') as ok`,
      ),
    ).toBe(false);
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'drizzle.__migrations_core', 'DELETE') as ok`,
      ),
    ).toBe(false);
    expect(
      await privilege(`select has_schema_privilege('${app}', 'module_a', 'CREATE') as ok`),
    ).toBe(false);
    expect(await privilege(`select has_schema_privilege('${app}', 'public', 'CREATE') as ok`)).toBe(
      false,
    );
    expect(
      await privilege(
        `select has_database_privilege('${app}', current_database(), 'CREATE') as ok`,
      ),
    ).toBe(false);
    expect(
      await privilege(
        `select has_database_privilege('${app}', current_database(), 'CONNECT') as ok`,
      ),
    ).toBe(true);
  });

  it('lets the app role read, lock and listen, and refuses schema and journal changes', async () => {
    const client = await connectAs(app, password);
    try {
      await client.query('select count(*) from module_a.items');
      await client.query('select count(*) from drizzle.__migrations_core');
      await client.query('begin');
      await client.query(`select pg_advisory_xact_lock(hashtextextended('app-role-test', 0))`);
      await client.query('commit');
      await client.query('listen app_role_test');
      await client.query(`notify app_role_test, 'x'`);
      await expect(client.query('create table module_a.intruder (id int)')).rejects.toThrow(
        /permission denied/,
      );
      await expect(client.query('create table public.intruder (id int)')).rejects.toThrow(
        /permission denied/,
      );
      await expect(client.query('create schema intruder')).rejects.toThrow(/permission denied/);
      await expect(client.query('delete from drizzle.__migrations_core')).rejects.toThrow(
        /permission denied/,
      );
      await expect(client.query('drop table module_a.items')).rejects.toThrow(/must be owner/);
      await expect(client.query('truncate module_a.items')).rejects.toThrow(/permission denied/);
    } finally {
      await client.end();
    }
  });

  it('covers tables the owner creates later through default privileges', async () => {
    await admin((client) =>
      client.query('create table module_a.later (id bigserial primary key, note text)'),
    );
    const client = await connectAs(app, password);
    try {
      await client.query(`insert into module_a.later (note) values ('a')`);
      await client.query(`update module_a.later set note = 'b'`);
      await client.query('delete from module_a.later');
    } finally {
      await client.end();
    }
  });

  it('takes CONNECT away from PUBLIC', async () => {
    const otherPassword = `pw-${randomBytes(12).toString('hex')}`;
    await admin((client) =>
      client.query(`create role "${other}" login password '${otherPassword}'`),
    );
    await expect(connectAs(other, otherPassword)).rejects.toThrow(/permission denied/);
  });

  it('is idempotent and rotates the password', async () => {
    const next = `pw-${randomBytes(12).toString('hex')}`;
    await ensureAppRole(handle.db, { role: app, password: next });
    await ensureAppRole(handle.db, { role: app, password: next });
    await expect(connectAs(app, password)).rejects.toThrow(/password authentication failed/);
    const client = await connectAs(app, next);
    await client.end();
  });

  it('refuses the owner itself and a role with elevated attributes', async () => {
    const owner = await admin(
      async (client) =>
        (await client.query<{ name: string }>('select current_user as name')).rows[0]!.name,
    );
    await expect(ensureAppRole(handle.db, { role: owner, password })).rejects.toThrow(
      /must differ/,
    );
    await admin(async (client) => {
      await client.query(`create role "${elevated}" login createdb`);
      await client.query(`comment on role "${elevated}" is '${APP_ROLE_MARKER}'`);
    });
    await expect(ensureAppRole(handle.db, { role: elevated, password })).rejects.toThrow(
      /elevated attributes/,
    );
  });

  it('refuses to take over a role it did not create', async () => {
    await admin((client) => client.query(`create role "${foreign}" login`));
    await expect(ensureAppRole(handle.db, { role: foreign, password })).rejects.toThrow(
      /not created as the app role/,
    );
    const marker = await admin(
      async (client) =>
        (
          await client.query<{ d: string | null }>(
            `select shobj_description(oid, 'pg_authid') as d from pg_roles where rolname = $1`,
            [foreign],
          )
        ).rows[0]!.d,
    );
    expect(marker).toBe(null);
  });

  it('refuses a marked role that has members or owns objects', async () => {
    await ensureAppRole(handle.db, { role: shared, password });
    await admin((client) => client.query(`grant "${shared}" to "${other}"`));
    await expect(ensureAppRole(handle.db, { role: shared, password })).rejects.toThrow(
      /members or owned objects/,
    );
    await ensureAppRole(handle.db, { role: owning, password });
    await admin((client) => client.query(`create table public.owned_${suffix} (id int)`));
    await admin((client) =>
      client.query(`alter table public.owned_${suffix} owner to "${owning}"`),
    );
    await expect(ensureAppRole(handle.db, { role: owning, password })).rejects.toThrow(
      /members or owned objects/,
    );
    await admin((client) => client.query(`drop table public.owned_${suffix}`));
  });

  it('revokes hand-made grants on every run and closes CREATE on public', async () => {
    await admin(async (client) => {
      await client.query(`grant truncate, trigger on module_a.items to "${app}"`);
      await client.query(`grant create on schema module_a to "${app}"`);
      await client.query('grant create on schema public to public');
    });
    const current = `pw-${randomBytes(12).toString('hex')}`;
    await ensureAppRole(handle.db, { role: app, password: current });
    expect(
      await privilege(`select has_table_privilege('${app}', 'module_a.items', 'TRUNCATE') as ok`),
    ).toBe(false);
    expect(
      await privilege(`select has_table_privilege('${app}', 'module_a.items', 'TRIGGER') as ok`),
    ).toBe(false);
    expect(
      await privilege(
        `select has_table_privilege('${app}', 'module_a.items', 'SELECT, INSERT, UPDATE, DELETE') as ok`,
      ),
    ).toBe(true);
    expect(
      await privilege(`select has_schema_privilege('${app}', 'module_a', 'CREATE') as ok`),
    ).toBe(false);
    expect(
      await privilege(`select has_schema_privilege('${other}', 'public', 'CREATE') as ok`),
    ).toBe(false);
  });

  it('fails when the role could create in a schema it does not manage', async () => {
    await admin(async (client) => {
      await client.query(`create role "${stranger}"`);
      await client.query(`create schema stranger_${suffix} authorization "${stranger}"`);
      await client.query(`grant create on schema stranger_${suffix} to "${app}"`);
    });
    try {
      await expect(
        ensureAppRole(handle.db, { role: app, password: `pw-${randomBytes(12).toString('hex')}` }),
      ).rejects.toThrow(new RegExp(`can create objects in schema\\(s\\) stranger_${suffix}`));
    } finally {
      await admin((client) => client.query(`drop schema stranger_${suffix} cascade`));
    }
  });

  it('refuses invalid names and passwords before touching the database', async () => {
    await expect(ensureAppRole(handle.db, { role: 'Bad-Name', password })).rejects.toThrow(
      AppRoleError,
    );
    await expect(ensureAppRole(handle.db, { role: app, password: 'short' })).rejects.toThrow(
      AppRoleError,
    );
    await expect(
      ensureAppRole(handle.db, { role: app, password: `${'a'.repeat(20)} spaced` }),
    ).rejects.toThrow(AppRoleError);
  });
});
