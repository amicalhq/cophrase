// SPDX-License-Identifier: AGPL-3.0-only

// A separate login role for the running server, set up after the migrations by whoever runs
// them, connected as the role that owns the schema. Idempotent: every run
// creates or updates the role and re-applies the grants, so schemas and tables added by new
// migrations are covered by the same run that adds them.
//
// The role gets only what a running server uses:
//   - CONNECT on this database, which PUBLIC loses (the owner keeps it explicitly);
//   - USAGE on every application schema and SELECT, INSERT, UPDATE, DELETE on its tables;
//   - USAGE and SELECT on its sequences (nextval for serial columns);
//   - the same through default privileges for tables and sequences the owner creates later;
//   - SELECT only on the migration journals (the readiness check reads them), never a write.
// Advisory locks, LISTEN/NOTIFY and SET LOCAL of planner settings need no grant. No CREATE on any
// schema or the database, no TRUNCATE, REFERENCES or TRIGGER, no ownership and no membership in
// another role: the server can neither change the schema nor rewrite the migration history.
//
// The password travels as a SCRAM-SHA-256 verifier computed here, so the plain text never reaches
// the server or its statement log.
//
// Safety: the transaction pins `search_path` to pg_catalog; a role it creates carries a marker
// comment, and an existing role without it (or with elevated attributes, memberships, members or
// owned objects) is refused rather than taken over; every run revokes the role's privileges before
// granting them again; `CREATE` on `public` is revoked from PUBLIC; and the run fails if the role
// could create objects in any schema.
import { sql } from 'drizzle-orm';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type { Database } from './database.ts';
import { embeddedRuntime } from './lanes.ts';
import { MIGRATIONS_SCHEMA } from './migrations.ts';

export interface AppRoleOptions {
  /** Lowercase identifier of the login role. */
  role: string;
  /** 16 to 128 printable ASCII characters. */
  password: string;
}

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;
const PASSWORD = /^[\x21-\x7e]{16,128}$/;
const SCRAM_ITERATIONS = 4096;
const TABLE_PRIVILEGES = 'select, insert, update, delete';
const SEQUENCE_PRIVILEGES = 'usage, select';

export class AppRoleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppRoleError';
  }
}

/** The SCRAM-SHA-256 verifier Postgres stores for `password` (RFC 5802, RFC 7677). */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations = SCRAM_ITERATIONS,
): string {
  const salted = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return (
    `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}` +
    `$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
  );
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Comment marking a role this bootstrap created; any other existing role is refused. */
export const APP_ROLE_MARKER = 'cophrase-app-role';

interface RoleRow {
  rolsuper: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  marker: string | null;
  /** Roles this role is a member of. */
  memberships: number | string;
  /** Members of this role other than the role running the migrations (whose admin grant is implicit). */
  members: number | string;
  /** Objects it owns in any database. */
  owned: number | string;
}

const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result) ? (result as T[]) : ((result as { rows?: T[] }).rows ?? []);

/**
 * Creates or updates the server's login role and its grants. Runs in one transaction as the
 * schema owner with a pinned search path. Refuses PGlite, the owner itself, and an existing role
 * this bootstrap did not create (no marker comment) or that has elevated attributes, role
 * memberships, other members or owned objects. Every run revokes the role's privileges and grants
 * them again, so nothing granted by hand survives, and fails unless the role can create in no
 * schema.
 */
export async function ensureAppRole(db: Database, options: AppRoleOptions): Promise<void> {
  if (embeddedRuntime(db)) throw new AppRoleError('The app role needs Postgres, not PGlite');
  if (!ROLE.test(options.role)) {
    throw new AppRoleError('App role name: expected a lowercase identifier');
  }
  if (!PASSWORD.test(options.password)) {
    throw new AppRoleError('App role password: expected 16 to 128 printable ASCII characters');
  }
  const role = ident(options.role);
  const verifier = literal(scramSha256Verifier(options.password));
  await db.transaction(async (tx) => {
    // Only pg_catalog resolves unqualified names here; nothing another role created can shadow a
    // function or relation this transaction uses.
    await tx.execute(sql`set local search_path = pg_catalog, pg_temp`);
    await tx.execute(
      sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cophrase.app-role', 0))`,
    );
    const run = (statement: string) => tx.execute(sql.raw(statement));
    const [who] = rowsOf<{ owner: string; database: string }>(
      await tx.execute(sql`select current_user as owner, current_database() as database`),
    );
    if (!who) throw new AppRoleError('could not read the current role');
    if (who.owner === options.role) {
      throw new AppRoleError('The app role must differ from the role that runs the migrations');
    }
    const [existing] = rowsOf<RoleRow>(
      await tx.execute(sql`select r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication,
          r.rolbypassrls,
          pg_catalog.shobj_description(r.oid, 'pg_authid') as marker,
          (select count(*) from pg_catalog.pg_auth_members m where m.member = r.oid) as memberships,
          (select count(*) from pg_catalog.pg_auth_members m
             where m.roleid = r.oid and m.member <> (select oid from pg_catalog.pg_roles
                                                      where rolname = current_user)) as members,
          (select count(*) from pg_catalog.pg_shdepend d
             where d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
               and d.refobjid = r.oid and d.deptype = 'o') as owned
        from pg_catalog.pg_roles r where r.rolname = ${options.role}`),
    );
    if (existing) {
      if (existing.marker !== APP_ROLE_MARKER) {
        throw new AppRoleError(
          `role ${options.role} exists but was not created as the app role; refusing to take it over`,
        );
      }
      if (
        existing.rolsuper ||
        existing.rolcreaterole ||
        existing.rolcreatedb ||
        existing.rolreplication ||
        existing.rolbypassrls ||
        Number(existing.memberships) > 0 ||
        Number(existing.members) > 0 ||
        Number(existing.owned) > 0
      ) {
        throw new AppRoleError(
          `role ${options.role} has elevated attributes, role memberships, members or owned ` +
            'objects; refusing to use it as the app role',
        );
      }
      await run(`alter role ${role} with login password ${verifier}`);
    } else {
      await run(
        `create role ${role} with login nosuperuser nocreatedb nocreaterole noreplication ` +
          `password ${verifier}`,
      );
      await run(`comment on role ${role} is ${literal(APP_ROLE_MARKER)}`);
    }

    const database = ident(who.database);
    // Nobody but the granted roles may connect, and no role may create in `public` through
    // PUBLIC (the default before Postgres 15).
    await run(`revoke connect on database ${database} from public`);
    await run(`revoke create on schema public from public`);
    await run(`revoke all on database ${database} from ${role}`);
    await run(`grant connect on database ${database} to current_user, ${role}`);

    // Application schemas: those the owner created, plus `public` (core tables). The journal
    // schema is read-only for the app.
    const schemas = rowsOf<{ name: string }>(
      await tx.execute(sql`select nspname as name from pg_catalog.pg_namespace
        where (nspowner = (select oid from pg_catalog.pg_roles where rolname = current_user)
               or nspname = 'public')
          and nspname not like 'pg\\_%' and nspname <> 'information_schema'
        order by nspname`),
    ).map((row) => row.name);
    for (const name of schemas) {
      const schema = ident(name);
      const defaults = `alter default privileges for role current_user in schema ${schema}`;
      // Start from nothing on every run.
      await run(`revoke all on schema ${schema} from ${role}`);
      await run(`revoke all on all tables in schema ${schema} from ${role}`);
      await run(`revoke all on all sequences in schema ${schema} from ${role}`);
      await run(`revoke all on all routines in schema ${schema} from ${role}`);
      await run(`${defaults} revoke all on tables from ${role}`);
      await run(`${defaults} revoke all on sequences from ${role}`);
      await run(`grant usage on schema ${schema} to ${role}`);
      if (name === MIGRATIONS_SCHEMA) {
        await run(`grant select on all tables in schema ${schema} to ${role}`);
        await run(`${defaults} grant select on tables to ${role}`);
        continue;
      }
      await run(`grant ${TABLE_PRIVILEGES} on all tables in schema ${schema} to ${role}`);
      await run(`grant ${SEQUENCE_PRIVILEGES} on all sequences in schema ${schema} to ${role}`);
      await run(`${defaults} grant ${TABLE_PRIVILEGES} on tables to ${role}`);
      await run(`${defaults} grant ${SEQUENCE_PRIVILEGES} on sequences to ${role}`);
    }

    // The role must not be able to create in any schema of the database, whoever granted it.
    const creatable = rowsOf<{ name: string }>(
      await tx.execute(sql`select nspname as name from pg_catalog.pg_namespace
        where pg_catalog.has_schema_privilege(${options.role}, oid, 'CREATE')
        order by nspname`),
    ).map((row) => row.name);
    if (creatable.length > 0) {
      throw new AppRoleError(
        `role ${options.role} can create objects in schema(s) ${creatable.join(', ')}; ` +
          'revoke that grant (or the PUBLIC grant) and set up the app role again',
      );
    }
  });
}
