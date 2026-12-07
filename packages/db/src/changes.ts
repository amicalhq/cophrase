// SPDX-License-Identifier: AGPL-3.0-only

// Change-log primitives. Pure database layer; the feed
// endpoints are built on top of these.
import type { Id } from '@cophrase/ids';
import { and, asc, eq, gt, inArray, lte, max, sql } from 'drizzle-orm';
import type { Database, Executor, Transaction } from './database.ts';
import { changeLogState, changes, type ChangeOp } from './schema/platform.ts';

type ScopeType = (typeof changes.$inferSelect)['scopeType'];

export interface ChangeScope {
  type: ScopeType;
  id: string;
  /**
   * Only these entities are visible through the scope (a mailbox someone other than its owner may
   * read: its mail, never the owner's calendar). Absent: every entity.
   */
  entities?: readonly string[];
}

export interface NewChange {
  scopeType: ScopeType;
  scopeId: string;
  entity: string;
  entityId: string;
  op: ChangeOp;
  revision: number;
  commandId?: Id<'cmd'> | null;
  actor: string;
  /** The entity's full public row for upserts; omitted for deletes. */
  data?: unknown;
}

export interface ChangeRecord extends Omit<NewChange, 'commandId' | 'data'> {
  /** Server-local sequence as a decimal string. */
  seq: string;
  commandId?: Id<'cmd'>;
  data?: unknown;
  createdAt: Date;
}

/** Takes the per-organization append lock for the rest of the transaction. */
export async function lockOrganizationChangeLog(
  tx: Transaction,
  organizationId: Id<'org'>,
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`);
}

/**
 * Appends changes inside the caller's transaction and returns their seqs in order.
 *
 * It first takes `pg_advisory_xact_lock` on the organization, so an organization's appends
 * commit one at a time in `seq` order: a reader can never see a higher `seq` committed before
 * a lower one, and following the feed by cursor never skips a change. Call it late in the
 * transaction to keep the lock short.
 */
export async function appendChanges(
  tx: Transaction,
  organizationId: Id<'org'>,
  entries: readonly NewChange[],
): Promise<string[]> {
  if (entries.length === 0) return [];
  await lockOrganizationChangeLog(tx, organizationId);
  const rows = await tx
    .insert(changes)
    .values(
      entries.map((entry) => ({
        organizationId,
        scopeType: entry.scopeType,
        scopeId: entry.scopeId,
        entity: entry.entity,
        entityId: entry.entityId,
        op: entry.op,
        revision: entry.revision,
        commandId: entry.commandId ?? null,
        actor: entry.actor,
        data: entry.op === 'delete' ? null : (entry.data ?? null),
        // Taken after the lock, so created_at never decreases along an organization's seqs.
        createdAt: sql`clock_timestamp()`,
      })),
    )
    .returning({ seq: changes.seq });
  return rows.map((row) => row.seq.toString()).sort(compareSeq);
}

function compareSeq(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export type ReadChangesResult =
  | { status: 'ok'; changes: ChangeRecord[]; cursor: string; hasMore: boolean }
  /** The cursor is below `pruned_through_seq`: answer `410 cursor_expired`. */
  | { status: 'expired'; prunedThroughSeq: string };

const MAX_SEQ = 2n ** 63n - 1n;

/** A malformed or out-of-range feed cursor; answer `400 bad_request`. */
export class InvalidCursorError extends RangeError {
  readonly code = 'bad_request' as const;

  constructor(cursor: string | bigint) {
    super(`Invalid change-log cursor "${String(cursor)}"`);
    this.name = 'InvalidCursorError';
  }
}

function toBigInt(cursor: string | bigint | null | undefined): bigint {
  if (cursor === null || cursor === undefined || cursor === '') return 0n;
  if (typeof cursor === 'string' && !/^\d{1,20}$/.test(cursor))
    throw new InvalidCursorError(cursor);
  const value = BigInt(cursor);
  if (value < 0n || value > MAX_SEQ) throw new InvalidCursorError(cursor);
  return value;
}

export interface ReadChangesOptions {
  /** Only changes for these entities; omitted or empty reads every entity. */
  entities?: readonly string[];
}

/** Page size used when `limit` is not a finite number. */
export const DEFAULT_CHANGES_LIMIT = 500;

/** `pruned_through_seq` of an organization (0 when nothing was pruned). */
export async function prunedThroughSeq(db: Executor, organizationId: Id<'org'>): Promise<bigint> {
  const [state] = await db
    .select({ prunedThroughSeq: changeLogState.prunedThroughSeq })
    .from(changeLogState)
    .where(eq(changeLogState.organizationId, organizationId));
  return state?.prunedThroughSeq ?? 0n;
}

/**
 * Reads changes after `cursor` (exclusive) visible through `scopes`, oldest first, optionally
 * only for some entities. With an entity filter the organization's high-water mark is read
 * first and the page is limited to it; when nothing more matches, the cursor advances to that
 * mark, so a filtered follower does not rescan unrelated changes. Appends commit in seq order
 * (the per-organization lock), so every change at or below the mark was already visible.
 *
 * Changes are read before the pruning state, so a prune committing in between can only turn
 * the answer into `expired`, never into a page with silently missing rows.
 */
export async function readChanges(
  db: Executor,
  organizationId: Id<'org'>,
  cursor: string | bigint | null | undefined,
  scopes: readonly ChangeScope[],
  limit: number,
  options: ReadChangesOptions = {},
): Promise<ReadChangesResult> {
  const after = toBigInt(cursor);
  const entities = options.entities ?? [];
  const requested = Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_CHANGES_LIMIT;
  const pageSize = Math.max(1, Math.min(requested, 10_000));
  let rows: (typeof changes.$inferSelect)[] = [];
  let highWater: bigint | undefined;
  if (entities.length > 0) {
    const [mark] = await db
      .select({ seq: max(changes.seq) })
      .from(changes)
      .where(eq(changes.organizationId, organizationId));
    highWater = mark?.seq === null || mark?.seq === undefined ? undefined : BigInt(mark.seq);
  }
  if (scopes.length > 0) {
    const whole = scopes.filter((scope) => scope.entities === undefined);
    const limited = scopes.filter((scope) => scope.entities !== undefined);
    const visible = [
      ...(whole.length > 0
        ? [
            sql`(${changes.scopeType}, ${changes.scopeId}) in (${sql.join(
              whole.map((scope) => sql`(${scope.type}, ${scope.id})`),
              sql`, `,
            )})`,
          ]
        : []),
      ...limited
        .filter((scope) => scope.entities!.length > 0)
        .map(
          (scope) =>
            sql`(${changes.scopeType} = ${scope.type} and ${changes.scopeId} = ${scope.id} and ${inArray(changes.entity, [...scope.entities!])})`,
        ),
    ];
    const scopeList = visible.length > 0 ? sql.join(visible, sql` or `) : sql`false`;
    rows = await db
      .select()
      .from(changes)
      .where(
        and(
          eq(changes.organizationId, organizationId),
          gt(changes.seq, after),
          sql`(${scopeList})`,
          entities.length > 0 ? inArray(changes.entity, [...entities]) : undefined,
          highWater !== undefined ? lte(changes.seq, highWater) : undefined,
        ),
      )
      .orderBy(asc(changes.seq))
      .limit(pageSize + 1);
  }
  const pruned = await prunedThroughSeq(db, organizationId);
  if (after < pruned) return { status: 'expired', prunedThroughSeq: pruned.toString() };
  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const last = page.at(-1);
  return {
    status: 'ok',
    changes: page.map((row) => ({
      seq: row.seq.toString(),
      scopeType: row.scopeType,
      scopeId: row.scopeId,
      entity: row.entity,
      entityId: row.entityId,
      op: row.op,
      revision: row.revision,
      ...(row.commandId ? { commandId: row.commandId } : {}),
      actor: row.actor,
      ...(row.data !== null ? { data: row.data } : {}),
      createdAt: row.createdAt,
    })),
    cursor: (!hasMore && highWater !== undefined && highWater > after
      ? highWater
      : last
        ? last.seq
        : after
    ).toString(),
    hasMore,
  };
}

/** Highest `seq` currently committed for an organization; a snapshot's watermark. */
export async function latestSeq(db: Executor, organizationId: Id<'org'>): Promise<string> {
  const [row] = await db
    .select({ seq: max(changes.seq) })
    .from(changes)
    .where(eq(changes.organizationId, organizationId));
  const seq = row?.seq;
  if (seq !== null && seq !== undefined) return BigInt(seq).toString();
  return (await prunedThroughSeq(db, organizationId)).toString();
}

export interface PruneResult {
  organizationId: Id<'org'>;
  prunedThroughSeq: string;
  deleted: number;
}

export interface PruneOptions {
  /** Rows deleted per statement. Default 5,000. */
  batchSize?: number;
}

function affectedRows(result: unknown): number {
  const r = result as { rowCount?: number | null; affectedRows?: number };
  return r.rowCount ?? r.affectedRows ?? 0;
}

/**
 * Deletes changes older than `olderThan` and records `pruned_through_seq` per organization.
 * Per organization it prunes through the highest seq created before the cutoff, so the
 * retained log is always the contiguous tail above `pruned_through_seq`.
 *
 * `pruned_through_seq` is raised first, in its own short transaction, so readers get
 * `expired` before any row disappears; the rows are then deleted in small batches, each its
 * own statement, so no long transaction holds locks on the log.
 */
export async function pruneChanges(
  db: Database,
  olderThan: Date,
  options: PruneOptions = {},
): Promise<PruneResult[]> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 5000));
  const cutoffs = await db
    .select({ organizationId: changes.organizationId, through: max(changes.seq) })
    .from(changes)
    .where(sql`${changes.createdAt} < ${olderThan.toISOString()}`)
    .groupBy(changes.organizationId);
  const results: PruneResult[] = [];
  for (const { organizationId, through } of cutoffs) {
    if (through === null) continue;
    const throughSeq = BigInt(through);
    await db.transaction(async (tx) => {
      await tx
        .insert(changeLogState)
        .values({ organizationId, prunedThroughSeq: throughSeq })
        .onConflictDoUpdate({
          target: changeLogState.organizationId,
          set: {
            prunedThroughSeq: sql`greatest(${changeLogState.prunedThroughSeq}, excluded.pruned_through_seq)`,
            updatedAt: sql`now()`,
          },
        });
    });
    let deleted = 0;
    for (;;) {
      const result = await db.execute(sql`
        delete from ${changes} where ${changes.seq} in (
          select ${changes.seq} from ${changes}
          where ${changes.organizationId} = ${organizationId} and ${changes.seq} <= ${throughSeq}
          limit ${batchSize}
        )`);
      const count = affectedRows(result);
      deleted += count;
      if (count < batchSize) break;
    }
    results.push({ organizationId, prunedThroughSeq: throughSeq.toString(), deleted });
  }
  return results;
}
