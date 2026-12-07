// SPDX-License-Identifier: AGPL-3.0-only

// `ai.ai_memories` rows (entity `ai_memory`, scope `user`): mapping, change records, the caller's
// own rows, and what the prompt layers read. Every query is scoped by organization and user.
import { organizationScope } from '@cophrase/db';
import { AI_ENTITIES, AiMemory, MEMORY_LIMITS, type MemoryKind } from '@cophrase/contracts';
import type { Executor, NewChange, Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, count, desc, eq, gt, notInArray, sql, type SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { aiMemories, aiMemoryTombstones } from '../schema.ts';

export type MemoryRow = typeof aiMemories.$inferSelect;

type Owner = { organizationId: ScopeOrganizationId; userId: Id<'usr'> };

/** Proposals waiting for a decision, per user; extraction stops adding past this. */
export const MAX_PROPOSED = 20;

export function toAiMemory(row: MemoryRow): AiMemory {
  return {
    id: row.id,
    kind: row.kind,
    text: row.text,
    state: row.state,
    source: row.source,
    sourceRunId: row.sourceRunId,
    reviewFlags: row.reviewFlags,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision,
  };
}

export function memoryUpsert(row: MemoryRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.aiMemory,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toAiMemory(row),
  };
}

export function memoryDelete(
  row: Pick<MemoryRow, 'id' | 'userId' | 'revision'>,
): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.aiMemory,
    entityId: row.id,
    op: 'delete',
    revision: row.revision + 1,
  };
}

/** The owner's own rows, in their workspace, and `conditions`. */
const mine = (owner: Owner, ...conditions: (SQL | undefined)[]) =>
  organizationScope(owner).whereOwn(aiMemories, ...conditions);

/** The owner's row (another user's id answers null). */
export async function ownMemory(
  db: Executor,
  owner: Owner,
  id: Id<'amr'>,
  forUpdate = false,
): Promise<MemoryRow | null> {
  const query = db
    .select()
    .from(aiMemories)
    .where(mine(owner, eq(aiMemories.id, id)));
  const [row] = await (forUpdate ? query.for('update') : query);
  return row ?? null;
}

export async function countOf(
  db: Executor,
  owner: Owner,
  kind: MemoryKind,
  state: MemoryRow['state'],
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(aiMemories)
    .where(mine(owner, eq(aiMemories.kind, kind), eq(aiMemories.state, state)));
  return Number(row?.n ?? 0);
}

/** The accepted writing style, if any. */
export async function acceptedStyle(db: Executor, owner: Owner): Promise<MemoryRow | null> {
  const [row] = await db
    .select()
    .from(aiMemories)
    .where(mine(owner, eq(aiMemories.kind, 'writing_style'), eq(aiMemories.state, 'accepted')));
  return row ?? null;
}

/** Accepted memories, newest first (what a prompt reads). */
export async function acceptedMemories(
  db: Executor,
  owner: Owner,
  limit: number = MEMORY_LIMITS.acceptedMemories,
): Promise<MemoryRow[]> {
  return db
    .select()
    .from(aiMemories)
    .where(mine(owner, eq(aiMemories.kind, 'memory'), eq(aiMemories.state, 'accepted')))
    .orderBy(desc(aiMemories.updatedAt), desc(aiMemories.id))
    .limit(limit);
}

/** Texts of rows in these states, to keep proposals from repeating what is already there. */
export async function existingTexts(
  db: Executor,
  owner: Owner,
  kind: MemoryKind,
): Promise<string[]> {
  const rows = await db
    .select({ text: aiMemories.text })
    .from(aiMemories)
    .where(mine(owner, eq(aiMemories.kind, kind)));
  return rows.map((row) => row.text);
}

/** The `ai_memory` entity: the caller's own rows (never another user's). */
export const aiMemoryEntity = defineEntity({
  name: AI_ENTITIES.aiMemory,
  schema: AiMemory,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(aiMemories)
      .where(
        organizationScope(ctx).where(
          aiMemories,
          and(
            mine({ organizationId: ctx.organizationId, userId: ctx.userId }),
            cursor ? gt(aiMemories.id, cursor as Id<'amr'>) : undefined,
          ),
        ),
      )
      .orderBy(asc(aiMemories.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toAiMemory(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

/** Rejected proposal hashes kept per user (the newest). */
export const TOMBSTONES_PER_USER = 500;

/** The normalized form two texts are compared in (case, spacing). */
export const flatText = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');

export const textHash = (text: string) => createHash('sha256').update(flatText(text)).digest('hex');

/**
 * Serializes the user's memory writes (add, accept, extraction) for the rest of the transaction,
 * so the accepted and waiting caps cannot be passed by two commands checking at once.
 */
export async function lockOwner(tx: Transaction, owner: Owner): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`ai.memories:${owner.organizationId}:${owner.userId}`}, 0))`,
  );
}

/** Remembers a rejected text (by hash), so it is not proposed again. */
export async function addTombstone(tx: Transaction, owner: Owner, text: string): Promise<void> {
  await tx
    .insert(aiMemoryTombstones)
    .values(organizationScope(owner).values({ userId: owner.userId, textHash: textHash(text) }))
    .onConflictDoNothing();
  const keep = await tx
    .select({ hash: aiMemoryTombstones.textHash })
    .from(aiMemoryTombstones)
    .where(
      organizationScope(owner.organizationId).where(
        aiMemoryTombstones,
        eq(aiMemoryTombstones.userId, owner.userId),
      ),
    )
    .orderBy(desc(aiMemoryTombstones.createdAt), desc(aiMemoryTombstones.textHash))
    .limit(TOMBSTONES_PER_USER);
  if (keep.length < TOMBSTONES_PER_USER) return;
  await tx.delete(aiMemoryTombstones).where(
    organizationScope(owner.organizationId).where(
      aiMemoryTombstones,
      eq(aiMemoryTombstones.userId, owner.userId),
      notInArray(
        aiMemoryTombstones.textHash,
        keep.map((row) => row.hash),
      ),
    ),
  );
}

export async function tombstoneHashes(db: Executor, owner: Owner): Promise<Set<string>> {
  const rows = await db
    .select({ hash: aiMemoryTombstones.textHash })
    .from(aiMemoryTombstones)
    .where(
      organizationScope(owner.organizationId).where(
        aiMemoryTombstones,
        eq(aiMemoryTombstones.userId, owner.userId),
      ),
    );
  return new Set(rows.map((row) => row.hash));
}
