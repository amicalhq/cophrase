// SPDX-License-Identifier: AGPL-3.0-only

// Table-driven `dataLifecycle` export, import and `occupied`.
// A module describes each exported table once (`TableSpec`): which rows are the user's, which
// columns hold the owner, which are left out (credentials, cursors, references to rows that
// don't move) and what changes on arrival; this file does the rest the same way for every table.
//
// - Export pages through the user's rows by primary key and writes one `ArchiveLine` per row:
//   the line id is the row's id (or a digest of a composite key), `data` the columns by their
//   TypeScript names (timestamps as ISO strings).
// - Import treats every line as untrusted. It checks the owner columns are the archive's user and
//   remaps them to the target's, validates JSON columns against their schemas, skips rows that
//   already exist as the target user's own (a resumed job) and calls `clash` for rows that exist
//   for anyone else, then inserts the rest and checks each inserted row is one the user could
//   have exported (`rows` and `references`) and that per-user limits still hold. Columns that
//   refer to rows of the same or a later table (a label's parent, a draft's successor, an alias's
//   default signature) are written in a second pass, as the extra entity `<entity>_link` at the
//   end of the module's list, and only on the user's own rows.
// - In an embedded export (the app's built-in server) the workspace is the single user's own:
//   rows a shared server would leave behind as the workspace's (`excluded`) move too and arrive as the user's own (`adopt`).
import type { ArchiveExclusion, ArchiveLine, ArchiveProviderRef } from '@cophrase/contracts';
import {
  blobs,
  type Executor,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  or,
  sql,
  type Column,
  type SQL,
} from 'drizzle-orm';
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type {
  DataLifecycle,
  ExportContext,
  ImportContext,
  LifecycleEntity,
  LifecycleScope,
} from '../lifecycle.ts';

/** Whose rows: the organization and user, in the source (export) or the target (import). */
export interface Owner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  /**
   * Exporting from the embedded server: the workspace's rows are the user's too. Specs with
   * `adopt` widen `rows` (and the ids they reference) to include them.
   */
  direct?: boolean;
}

type Row = Record<string, unknown>;

export interface TableSpec {
  /** Entity name in the archive (`label`, `ai_skill`). */
  entity: string;
  /** Version of the line's `data` shape. Default 1. */
  version?: number;
  table: PgTable;
  /**
   * The user's rows: a condition on `table`. Export reads exactly these, and every imported row
   * must satisfy it for the target (with `references`) or the import fails: an archive is
   * untrusted input and can't place rows outside the importing user's own data.
   */
  rows: (owner: Owner) => SQL;
  /**
   * Columns referring to other rows, each with the ids the user may point at (a subquery). An
   * imported row (or link) naming anything else fails the import. Null always passes.
   */
  references?: Record<string, (owner: Owner) => SQL>;
  /** Zod schemas for JSON columns (by TypeScript name); a value that fails is an invalid line. */
  schemas?: Record<string, z.ZodType>;
  /** Per-user limits the commands enforce, checked after each batch (`where` narrows `rows`). */
  limits?: readonly { max: number; where?: SQL }[];
  /**
   * Never imported: the spec only counts what stays behind (`excluded`). An archive naming it
   * is refused as an unknown entity.
   */
  exportOnly?: boolean;
  /** Rows of the workspace left behind, counted in the manifest. */
  excluded?: { reason: ArchiveExclusion['reason']; rows: (owner: Owner) => SQL };
  /**
   * From a desktop export only: turns a workspace-owned row into the user's own before the
   * owner checks (organization templates become private, organization labels the user's).
   */
  adopt?: (row: Row, source: { userId: Id<'usr'>; organizationId: Id<'org'> }) => void;
  /** The user having any of these rows makes the target occupied (`target_not_empty`). */
  occupies?: boolean;
  /** Columns holding the user's id (remapped). `organizationId` is always remapped. */
  userColumns?: readonly string[];
  /**
   * A polymorphic owner (`owner_type`/`owner_id`): `user` is remapped; `mailbox` must name the
   * row's own `mailboxId`; anything else is refused.
   */
  owner?: { type: string; id: string };
  /** Columns never exported (credentials, cursors, references to rows that don't move). */
  omit?: readonly string[];
  /** Columns referring to rows imported later or in the same table: set in a second pass. */
  links?: readonly string[];
  /** A message's or thread's identity at its provider. */
  providerRef?: (row: Row) => z.input<typeof ArchiveProviderRef> | undefined;
  /** Owned blobs the row refers to. */
  blobs?: (row: Row) => readonly string[];
  /** Facts for the importer that are not columns (`hasKey`), added to `data`. */
  extra?: (row: Row) => Row;
  /** Adjusts a decoded row before it is inserted (statuses reset on arrival). */
  arrive?: (row: Row, data: Row) => void;
  /** Work outside the batch's transaction; its result reaches `beforeInsert`. */
  prepare?: (ctx: ImportContext, lines: readonly ArchiveLine[]) => Promise<unknown>;
  /** Writes in the batch's transaction before the rows to insert are inserted. */
  beforeInsert?: (
    tx: Transaction,
    ctx: ImportContext,
    rows: Row[],
    prepared: unknown,
  ) => Promise<void>;
  /** Cleans up after rows removed by a rollback (secrets they held). */
  afterRemove?: (tx: Transaction, ctx: ImportContext, removed: Row[]) => Promise<void>;
}

const PAGE = 500;
const LINK_SUFFIX = '_link';

interface Shape {
  spec: TableSpec;
  columns: Record<string, Column>;
  /** Primary key columns' TypeScript names. */
  key: string[];
  /** Exported columns' TypeScript names. */
  exported: string[];
}

function shapeOf(spec: TableSpec): Shape {
  const columns = getTableColumns(spec.table) as Record<string, Column>;
  const config = getTableConfig(spec.table);
  const byName = new Map(Object.entries(columns).map(([key, column]) => [column.name, key]));
  const keyNames =
    config.primaryKeys[0]?.columns.map((column) => column.name) ??
    Object.values(columns)
      .filter((column) => column.primary)
      .map((column) => column.name);
  if (keyNames.length === 0) throw new Error(`Table of entity ${spec.entity} has no primary key`);
  const omit = new Set(spec.omit ?? []);
  const exported = Object.entries(columns)
    .filter(([key, column]) => !omit.has(key) && !(column as { generated?: unknown }).generated)
    .map(([key]) => key);
  return { spec, columns, key: keyNames.map((name) => byName.get(name)!), exported };
}

function encodeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function lineId(shape: Shape, row: Row): string {
  if (shape.key.length === 1) return String(row[shape.key[0]!]);
  return createHash('sha256')
    .update(JSON.stringify(shape.key.map((key) => encodeValue(row[key]))))
    .digest('hex');
}

/** Rows strictly after `last` in primary key order. */
function after(shape: Shape, last: Row | undefined): SQL | undefined {
  if (!last) return undefined;
  const columns = shape.key.map((key) => shape.columns[key]!);
  const values = shape.key.map((key) => last[key]);
  if (columns.length === 1) return sql`${columns[0]} > ${values[0]}`;
  return sql`(${sql.join(columns, sql`, `)}) > (${sql.join(
    values.map((value, index) => sql`${encodeValue(value)}::${sql.raw(sqlType(columns[index]!))}`),
    sql`, `,
  )})`;
}

function sqlType(column: Column): string {
  const type = (column as unknown as { getSQLType: () => string }).getSQLType();
  return type === 'text' ? 'text collate "C"' : type;
}

function toLine(shape: Shape, row: Row): ArchiveLine {
  const data: Row = {};
  for (const key of shape.exported) data[key] = encodeValue(row[key]);
  Object.assign(data, shape.spec.extra?.(row));
  const line: ArchiveLine = { id: lineId(shape, row), data };
  if (typeof row.revision === 'number') line.revision = row.revision;
  const ref = shape.spec.providerRef?.(row);
  if (ref) line.providerRef = ref;
  return line;
}

/** The rows an export reads: the user's, and from a desktop also the workspace's it adopts. */
function exportRows(shape: Shape, owner: Owner): SQL {
  const { spec } = shape;
  if (owner.direct && spec.adopt && spec.excluded) {
    return or(spec.rows(owner), spec.excluded.rows(owner))!;
  }
  return spec.rows(owner);
}

async function exportTable(ctx: ExportContext, shape: Shape): Promise<void> {
  const { spec } = shape;
  const owner: Owner = {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    direct: ctx.deployment === 'embedded',
  };
  const links: ArchiveLine[] = [];
  let last: Row | undefined;
  for (;;) {
    ctx.signal.throwIfAborted();
    const condition = and(exportRows(shape, owner), after(shape, last));
    const page = (await ctx.db
      .select()
      .from(spec.table)
      .where(condition)
      .orderBy(...shape.key.map((key) => asc(shape.columns[key]!)))
      .limit(PAGE)) as Row[];
    for (const row of page) {
      await ctx.write(spec.entity, toLine(shape, row));
      for (const blobId of spec.blobs?.(row) ?? []) await ctx.blob(blobId as Id<'blb'>);
      if (spec.links) {
        const data: Row = {};
        for (const key of spec.links) if (row[key] !== null) data[key] = row[key];
        if (Object.keys(data).length > 0) links.push({ id: lineId(shape, row), data });
      }
    }
    if (page.length < PAGE) break;
    last = page[page.length - 1];
  }
  // Links are written at the end of the module's entities; keep them for then.
  linkBuffers.get(ctx)?.set(spec.entity, links);
  // What stays behind (in an embedded export the workspace's data moves for tables with `adopt`).
  if (spec.excluded && !(owner.direct && spec.adopt)) {
    const [counted] = (await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(spec.table)
      .where(spec.excluded.rows(owner))) as { count: number }[];
    if (counted && counted.count > 0) {
      ctx.exclude({ entity: spec.entity, reason: spec.excluded.reason, count: counted.count });
    }
  }
}

/** Links found during one module export, by entity (set per export call). */
const linkBuffers = new WeakMap<ExportContext, Map<string, ArchiveLine[]>>();

class InvalidLineError extends Error {
  constructor(entity: string, id: string, why: string) {
    super(`Archive line ${entity}/${id} is invalid: ${why}`);
    this.name = 'InvalidLineError';
  }
}

export function isInvalidLine(error: unknown): boolean {
  return error instanceof InvalidLineError;
}

/** A line's `data` as a row of `shape`, checked and with the owner remapped to the target. */
function decode(shape: Shape, ctx: ImportContext, line: ArchiveLine): Row {
  const { spec } = shape;
  const fail = (why: string): never => {
    throw new InvalidLineError(spec.entity, line.id, why);
  };
  const row: Row = {};
  for (const key of shape.exported) {
    if (!(key in line.data)) continue;
    const column = shape.columns[key]!;
    const value = line.data[key] ?? null;
    if (column.dataType === 'date' && value !== null) {
      const date = typeof value === 'string' ? new Date(value) : null;
      if (!date || Number.isNaN(date.getTime())) fail(`${key} is not a timestamp`);
      row[key] = date;
    } else {
      row[key] = value;
    }
  }
  for (const [key, schema] of Object.entries(spec.schemas ?? {})) {
    if (row[key] === null || row[key] === undefined) continue;
    const parsed = schema.safeParse(row[key]);
    if (!parsed.success) fail(`${key} has the wrong shape`);
  }
  if (ctx.source.deployment === 'embedded') spec.adopt?.(row, ctx.source);
  if ('organizationId' in shape.columns) {
    if (row.organizationId !== ctx.source.organizationId) fail('another organization');
    row.organizationId = ctx.organizationId;
  }
  // The archive's user only: never another user, never a missing owner.
  for (const key of spec.userColumns ?? []) {
    if (row[key] !== ctx.source.userId) fail(`not the archive's user in ${key}`);
    row[key] = ctx.userId;
  }
  if (spec.owner) {
    const type = row[spec.owner.type];
    const id = row[spec.owner.id];
    // Workspace-owned rows never move from a server (they are only counted as left behind).
    if (type === 'user') {
      if (id !== ctx.source.userId) fail('another user owns it');
      row[spec.owner.id] = ctx.userId;
    } else if (type === 'mailbox') {
      if (typeof id !== 'string' || id !== row.mailboxId) fail("owner isn't its mailbox");
    } else {
      fail(`owner type ${String(type)} can't be imported`);
    }
  }
  for (const key of spec.links ?? []) row[key] = null;
  spec.arrive?.(row, line.data);
  return row;
}

function keyCondition(shape: Shape, rows: readonly Row[]): SQL {
  if (shape.key.length === 1) {
    const key = shape.key[0]!;
    return inArray(
      shape.columns[key]!,
      rows.map((row) => row[key]),
    );
  }
  const columns = shape.key.map((key) => shape.columns[key]!);
  return sql`(${sql.join(columns, sql`, `)}) in (${sql.join(
    rows.map(
      (row) =>
        sql`(${sql.join(
          shape.key.map(
            (key, index) => sql`${encodeValue(row[key])}::${sql.raw(sqlType(columns[index]!))}`,
          ),
          sql`, `,
        )})`,
    ),
    sql`, `,
  )})`;
}

function keyOf(shape: Shape, row: Row): string {
  return JSON.stringify(shape.key.map((key) => encodeValue(row[key])));
}

/**
 * Rows the target user may hold in this table: the spec's own rows for the target, with every
 * reference pointing at the user's own rows (or null).
 */
function ownedByTarget(shape: Shape, target: Owner): SQL {
  const { spec } = shape;
  return and(
    spec.rows(target),
    ...Object.entries(spec.references ?? {}).map(([key, allowed]) => {
      const column = shape.columns[key];
      if (!column) throw new Error(`Entity ${spec.entity} has no column ${key}`);
      // An array column refers to several rows: every element must be one the user may name.
      if (column.dataType === 'array') {
        return sql`(${column} is null or ${column} <@ array(${allowed(target)}))`;
      }
      return sql`(${column} is null or ${column} in (${allowed(target)}))`;
    }),
  )!;
}

function keyColumns(shape: Shape): Record<string, PgColumn> {
  return Object.fromEntries(shape.key.map((key) => [key, shape.columns[key]! as PgColumn]));
}

/** Keys of `rows` that exist in the table and belong to the target user. */
async function ownedKeys(
  db: Executor,
  shape: Shape,
  target: Owner,
  rows: readonly Row[],
): Promise<Set<string>> {
  const found = (await db
    .select(keyColumns(shape))
    .from(shape.spec.table)
    .where(and(keyCondition(shape, rows), ownedByTarget(shape, target)))) as Row[];
  return new Set(found.map((row) => keyOf(shape, row)));
}

const BLOB_ID = /blb_[0-9a-z]{26}/g;

/**
 * Every owned blob a row names, in a column or inside JSON (attachment lists, documents), must
 * be one this archive brought or one the importing user created: a crafted archive can't attach
 * another member's file to a draft and read it back.
 */
async function checkBlobs(
  shape: Shape,
  ctx: ImportContext,
  decoded: readonly { line: ArchiveLine; row: Row }[],
  db: Executor,
): Promise<void> {
  const named = new Map<string, ArchiveLine>();
  for (const { line, row } of decoded) {
    for (const id of JSON.stringify(row).match(BLOB_ID) ?? []) {
      if (!ctx.blobs.has(id)) named.set(id, line);
    }
  }
  if (named.size === 0) return;
  const own = await db
    .select({ id: blobs.id })
    .from(blobs)
    .where(
      organizationScope(ctx.organizationId).where(
        blobs,
        eq(blobs.createdBy, ctx.userId),
        inArray(blobs.id, [...named.keys()] as Id<'blb'>[]),
      ),
    );
  const allowed = new Set<string>(own.map((blob) => blob.id));
  for (const [id, line] of named) {
    if (!allowed.has(id)) {
      throw new InvalidLineError(shape.spec.entity, line.id, 'names a blob it may not use');
    }
  }
}

const targetOf = (ctx: ImportContext): Owner => ({
  organizationId: ctx.organizationId,
  userId: ctx.userId,
});

/**
 * Decodes a batch and sorts it: rows to insert, and rows already there as the user's own. A key
 * someone else holds is a clash.
 */
async function sortBatch(
  shape: Shape,
  ctx: ImportContext,
  lines: readonly ArchiveLine[],
  db: Executor,
): Promise<{ line: ArchiveLine; row: Row }[]> {
  const decoded = lines.map((line) => ({ line, row: decode(shape, ctx, line) }));
  if (decoded.length === 0) return [];
  const rows = decoded.map((entry) => entry.row);
  const seen = new Set<string>();
  for (const entry of decoded) {
    const key = keyOf(shape, entry.row);
    if (seen.has(key)) {
      throw new InvalidLineError(shape.spec.entity, entry.line.id, 'listed twice');
    }
    seen.add(key);
  }
  await checkBlobs(shape, ctx, decoded, db);
  const existing = (await db
    .select(keyColumns(shape))
    .from(shape.spec.table)
    .where(keyCondition(shape, rows))) as Row[];
  if (existing.length === 0) return decoded;
  const own = await ownedKeys(db, shape, targetOf(ctx), rows);
  const found = new Set(existing.map((row) => keyOf(shape, row)));
  const fresh: { line: ArchiveLine; row: Row }[] = [];
  for (const entry of decoded) {
    const key = keyOf(shape, entry.row);
    if (!found.has(key)) fresh.push(entry);
    else if (!own.has(key)) ctx.clash(shape.spec.entity, entry.line.id);
  }
  return fresh;
}

async function importTable(
  shape: Shape,
  ctx: ImportContext,
  lines: readonly ArchiveLine[],
  tx: Transaction,
  prepared: unknown,
): Promise<void> {
  const { spec } = shape;
  const fresh = await sortBatch(shape, ctx, lines, tx);
  if (fresh.length === 0) return;
  const target = targetOf(ctx);
  const freshRows = fresh.map((entry) => entry.row);
  await spec.beforeInsert?.(tx, ctx, freshRows, prepared);
  for (let start = 0; start < freshRows.length; start += 100) {
    await tx.insert(spec.table).values(freshRows.slice(start, start + 100));
  }
  // What this import inserted, so a rollback deletes exactly these rows.
  await ctx.record(
    spec.entity,
    freshRows.map((row) => keyOf(shape, row)),
    tx,
  );
  // Every inserted row must be one the user could have exported here: the user's own, pointing
  // only at the user's own rows. Otherwise the batch rolls back and the import fails.
  const inserted = await ownedKeys(tx, shape, target, freshRows);
  const stray = fresh.find((entry) => !inserted.has(keyOf(shape, entry.row)));
  if (stray) throw new InvalidLineError(spec.entity, stray.line.id, "not the user's own row");
  for (const limit of spec.limits ?? []) {
    const [counted] = (await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(spec.table)
      .where(and(spec.rows(target), limit.where))) as { count: number }[];
    if ((counted?.count ?? 0) > limit.max) {
      throw new InvalidLineError(spec.entity, fresh[0]!.line.id, `more than ${limit.max}`);
    }
  }
}

function linkSet(shape: Shape, line: ArchiveLine): Row {
  const entity = `${shape.spec.entity}${LINK_SUFFIX}`;
  const links = new Set(shape.spec.links ?? []);
  const set: Row = {};
  for (const [key, value] of Object.entries(line.data)) {
    if (!links.has(key)) throw new InvalidLineError(entity, line.id, key);
    if (value !== null && typeof value !== 'string') {
      throw new InvalidLineError(entity, line.id, `${key} is not an id`);
    }
    set[key] = value;
  }
  return set;
}

async function importLinks(
  shape: Shape,
  ctx: ImportContext,
  lines: readonly ArchiveLine[],
  tx: Transaction,
): Promise<void> {
  const { spec } = shape;
  const id = shape.columns[shape.key[0]!]! as PgColumn;
  const target = targetOf(ctx);
  const entity = `${spec.entity}${LINK_SUFFIX}`;
  for (const line of lines) {
    const set = linkSet(shape, line);
    if (Object.keys(set).length === 0) continue;
    // Only the user's own row, and only to point at the user's own rows.
    const updated = await tx
      .update(spec.table)
      .set(set)
      .where(and(eq(id, line.id), ownedByTarget(shape, target)))
      .returning({ id });
    if (updated.length !== 1) throw new InvalidLineError(entity, line.id, "not the user's row");
    const [still] = await tx
      .select({ id })
      .from(spec.table)
      .where(and(eq(id, line.id), ownedByTarget(shape, target)));
    if (!still) throw new InvalidLineError(entity, line.id, "links outside the user's rows");
  }
}

/** A recorded key (`keyOf`) back as the key columns of a row. */
function rowOfKey(shape: Shape, key: string): Row | null {
  let values: unknown;
  try {
    values = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(values) || values.length !== shape.key.length) return null;
  const row: Row = {};
  shape.key.forEach((name, index) => {
    const value: unknown = values[index];
    row[name] =
      shape.columns[name]!.dataType === 'date' && typeof value === 'string'
        ? new Date(value)
        : value;
  });
  return row;
}

/** Deletes the rows the import recorded as inserted, where they are still the user's own. */
async function rollbackTable(
  shape: Shape,
  ctx: ImportContext,
  keys: readonly string[],
  tx: Transaction,
): Promise<void> {
  const rows = keys.flatMap((key): Row[] => {
    const row = rowOfKey(shape, key);
    return row ? [row] : [];
  });
  if (rows.length === 0) return;
  const removed = (await tx
    .delete(shape.spec.table)
    .where(and(keyCondition(shape, rows), shape.spec.rows(targetOf(ctx))))
    .returning()) as Row[];
  if (removed.length > 0) await shape.spec.afterRemove?.(tx, ctx, removed);
}

export type TableLifecycle = Required<
  Pick<
    DataLifecycle,
    'entities' | 'export' | 'occupied' | 'import' | 'prepareImport' | 'check' | 'rollback'
  >
>;

/** The `dataLifecycle` of tables described by `specs`, in import order. */
export function tableLifecycle(specs: readonly TableSpec[]): TableLifecycle {
  const shapes = specs.map(shapeOf);
  for (const shape of shapes) {
    if (shape.spec.links && shape.key.length !== 1) {
      throw new Error(`Entity ${shape.spec.entity} has links but a composite key`);
    }
    for (const key of shape.spec.links ?? []) {
      if (!shape.spec.references?.[key]) {
        throw new Error(`Entity ${shape.spec.entity} links ${key} without its references`);
      }
    }
  }
  // Export-only specs (what stays behind) are never imported: an archive naming them is refused.
  const importable = shapes.filter((shape) => !shape.spec.exportOnly);
  const byEntity = new Map(importable.map((shape) => [shape.spec.entity, shape]));
  const linked = importable.filter((shape) => shape.spec.links?.length);
  const entities: LifecycleEntity[] = [
    ...importable.map((shape) => ({ entity: shape.spec.entity, version: shape.spec.version ?? 1 })),
    ...linked.map((shape) => ({
      entity: `${shape.spec.entity}${LINK_SUFFIX}`,
      version: shape.spec.version ?? 1,
    })),
  ];
  const resolve = (entity: string) => {
    if (entity.endsWith(LINK_SUFFIX)) {
      const shape = byEntity.get(entity.slice(0, -LINK_SUFFIX.length));
      if (shape?.spec.links) return { shape, link: true } as const;
    }
    const shape = byEntity.get(entity);
    if (!shape) throw new Error(`Unknown entity ${entity}`);
    return { shape, link: false } as const;
  };
  return {
    entities,
    async export(ctx) {
      const buffer = new Map<string, ArchiveLine[]>();
      linkBuffers.set(ctx, buffer);
      try {
        for (const shape of shapes) await exportTable(ctx, shape);
        for (const shape of linked) {
          for (const line of buffer.get(shape.spec.entity) ?? []) {
            await ctx.write(`${shape.spec.entity}${LINK_SUFFIX}`, line);
          }
        }
      } finally {
        linkBuffers.delete(ctx);
      }
    },
    async occupied(scope: Omit<LifecycleScope, 'signal'>, db: Executor) {
      const found: string[] = [];
      for (const shape of importable) {
        if (!shape.spec.occupies) continue;
        const [row] = await db
          .select({ one: sql<number>`1` })
          .from(shape.spec.table)
          .where(shape.spec.rows(scope))
          .limit(1);
        if (row) found.push(shape.spec.entity);
      }
      return found;
    },
    async check(ctx, entity, lines, db) {
      const { shape, link } = resolve(entity.entity);
      if (link) {
        for (const line of lines) linkSet(shape, line);
        return;
      }
      await sortBatch(shape, ctx, lines, db);
    },
    async prepareImport(ctx, entity, lines) {
      const shape = byEntity.get(entity.entity);
      return shape?.spec.prepare ? shape.spec.prepare(ctx, lines) : undefined;
    },
    async import(ctx, entity, lines, tx, prepared) {
      const { shape, link } = resolve(entity.entity);
      if (link) return importLinks(shape, ctx, lines, tx);
      return importTable(shape, ctx, lines, tx, prepared);
    },
    async rollback(ctx, entity, keys, tx) {
      const { shape, link } = resolve(entity.entity);
      // Links live on rows their own entity's rollback deletes.
      if (!link) await rollbackTable(shape, ctx, keys, tx);
    },
  };
}
