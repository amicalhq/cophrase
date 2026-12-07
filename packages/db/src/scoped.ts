// SPDX-License-Identifier: AGPL-3.0-only

// Workspace scoping (several workspaces per server): reads and
// writes on organization-scoped tables go through a scoped helper that carries the request's
// organization, so a query can't forget its `organization_id` filter. A lint check refuses direct
// queries on those tables outside the helper (with a reviewed allow list for jobs that work across
// workspaces).
//
// The lint check (rule `workspace-scope/scoped-queries`, run by `pnpm lint`) accepts a query on a
// table with an `organization_id` column only when its `where` condition is a `ScopedCondition` and
// its inserted rows are `ScopedRow`s: values only this helper makes, and every table it joins is
// filtered by the scope too. A scope itself must come from a trusted place: the request context
// (`RequestContext.organizationId` is a `ScopeOrganizationId`) or a job's own workspace
// (`jobScope`), never an id read from a row or a payload a client wrote. Jobs that work across
// workspaces are on the check's reviewed allow list (eslint.config.js).
import type { Id } from '@cophrase/ids';
import { and, eq, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { Executor } from './database.ts';

/**
 * An organization id a scope may be made from (type only): the request context's, checked
 * against the caller's membership, or a job's own (`jobScope`, from the job row the server
 * wrote). The lint check refuses `organizationScope(x)` / `scopedQueries(db, x)` unless `x` (or
 * its `organizationId`) has this type, so an id read from a row, a payload or another lookup
 * never names the workspace a query runs in. Any `Id<'org'>` still assigns to it: the mark is
 * for the check, which follows it through variables, parameters and returns.
 */
export type ScopeOrganizationId = Id<'org'> & {
  /** Read by the lint check (by name); never present at runtime. */
  readonly __trustedScope?: true;
};

/**
 * Names a workspace id as trusted for a scope: only where the id is the server's own (a job's
 * workspace from its row, a lifecycle step's scope, a module's setup). Grep-able on purpose:
 * every call is a reviewed decision.
 */
export function trustedScope(organizationId: Id<'org'>): ScopeOrganizationId {
  return organizationId;
}

/** The workspace a job runs in, from its row (the server wrote it; never the payload). */
export function jobScope(job: { organizationId: Id<'org'> | null }): ScopeOrganizationId {
  if (!job.organizationId) throw new ScopeError('This job has no workspace');
  return job.organizationId;
}

/** Whose data a query may touch: one workspace, and one member's own rows where per-user. */
export interface OrganizationScope {
  readonly organizationId: ScopeOrganizationId;
  /** Set for per-user data (a member's mailboxes, drafts, settings). */
  readonly userId?: Id<'usr'>;
}

/** A table with an `organization_id` column (every workspace-scoped table). */
export type OrganizationScopedTable = PgTable & { organizationId: PgColumn };

/** A per-user table: `organization_id` and `user_id`. */
export type UserScopedTable = OrganizationScopedTable & { userId: PgColumn };

/**
 * Marks a condition or row made by a `ScopedQueries` (type only): what the lint check looks for.
 * Nothing else produces it, so a hand-written `eq(table.organizationId, …)` does not count.
 */
declare const SCOPED: unique symbol;
export interface ScopedMark {
  readonly [SCOPED]: true;
  /** Read by the lint check (by name); never present at runtime. */
  readonly __organizationScoped?: true;
}

/** A `where` condition that includes `organization_id = <scope>`. */
export type ScopedCondition = SQL & ScopedMark;

/** Insert values stamped with the scope's organization. */
export type ScopedRow<T> = T & { organizationId: Id<'org'> } & ScopedMark;

/**
 * A scope's conditions and rows, without an executor: `organizationScope(ctx)` where the query
 * runs on an executor at hand, `scopedQueries(db, ctx)` to carry one along.
 */
export interface ScopeFilter {
  readonly scope: OrganizationScope;
  /** `organization_id = <scope>` and the given conditions (undefined ones are skipped). */
  where(table: OrganizationScopedTable, ...conditions: (SQL | undefined)[]): ScopedCondition;
  /** As `where`, plus `user_id = <scope user>`; throws when the scope names no user. */
  whereOwn(table: UserScopedTable, ...conditions: (SQL | undefined)[]): ScopedCondition;
  /** Insert values with `organizationId` set from the scope (a caller's value is overwritten). */
  values<T extends Record<string, unknown>>(row: T): ScopedRow<T>;
  /** `values` for several rows. */
  rows<T extends Record<string, unknown>>(rows: readonly T[]): ScopedRow<T>[];
}

/** Queries bound to one scope. Obtain with `scopedQueries`. */
export interface ScopedQueries extends ScopeFilter {
  /** The executor the queries run on (a database or the request's transaction). */
  readonly db: Executor;
}

/** Thrown when a scope is missing what a query needs (a per-user query without a user). */
export class ScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeError';
  }
}

export function scopedQueries(db: Executor, scope: OrganizationScope): ScopedQueries {
  return { ...organizationScope(scope), db };
}

/**
 * The conditions and rows of one workspace (and, for per-user rows, one member): a request
 * context, a job's `{ organizationId, userId }`, or just an organization id.
 */
export function organizationScope(
  scope: OrganizationScope | ScopeOrganizationId | string,
): ScopeFilter {
  const given: OrganizationScope =
    typeof scope === 'string' ? { organizationId: scope as ScopeOrganizationId } : scope;
  if (!given.organizationId) throw new ScopeError('A scoped query needs an organization');
  // Only the scope itself, so a request context can be passed as it is.
  const frozen: OrganizationScope = Object.freeze({
    organizationId: given.organizationId,
    ...(given.userId !== undefined ? { userId: given.userId } : {}),
  });
  const where = (
    table: OrganizationScopedTable,
    ...conditions: (SQL | undefined)[]
  ): ScopedCondition =>
    and(eq(table.organizationId, frozen.organizationId), ...conditions) as ScopedCondition;
  const values = <T extends Record<string, unknown>>(row: T): ScopedRow<T> =>
    ({ ...row, organizationId: frozen.organizationId }) as ScopedRow<T>;
  return {
    scope: frozen,
    where,
    whereOwn(table, ...conditions) {
      if (!frozen.userId) throw new ScopeError('A per-user query needs the scope of a user');
      return where(table, eq(table.userId, frozen.userId), ...conditions);
    },
    values,
    rows: (rows) => rows.map(values),
  };
}

/** `scope.values(row)` for a row, `scope.rows(rows)` for a list. */
export function scopedValues<T extends Record<string, unknown>>(
  scope: ScopeFilter,
  values: readonly T[],
): ScopedRow<T>[];
export function scopedValues<T extends Record<string, unknown>>(
  scope: ScopeFilter,
  values: T,
): ScopedRow<T>;
export function scopedValues<T extends Record<string, unknown>>(
  scope: ScopeFilter,
  values: T | readonly T[],
): ScopedRow<T> | ScopedRow<T>[] {
  return Array.isArray(values) ? scope.rows(values as readonly T[]) : scope.values(values as T);
}

/** A table keyed by a global `id` (TypeIDs, some made by clients). */
export type IdKeyedTable = PgTable & { id: PgColumn };

/**
 * Whether `id` is taken in `table` in any workspace. Ids are global keys, so a create command with
 * a client-made id checks here (answering the same whoever holds it) instead of within its own
 * workspace, where a collision would surface as a failed insert. Answers only yes or no.
 */
export async function idInUse(db: Executor, table: IdKeyedTable, id: string): Promise<boolean> {
  const rows = await db.select({ id: table.id }).from(table).where(eq(table.id, id)).limit(1);
  return rows.length > 0;
}
