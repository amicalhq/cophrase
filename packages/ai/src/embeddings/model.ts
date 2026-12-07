// SPDX-License-Identifier: AGPL-3.0-only

// The user's `embedding_models` row: the public shape, feed changes and the entity (scope
// `user`, the caller's own row only).
import { AI_ENTITIES, EMBEDDING_DIMENSIONS, EmbeddingModel } from '@cophrase/contracts';
import {
  appendChanges,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { eq, gt } from 'drizzle-orm';
import { AI_SYSTEM_ACTOR } from '../providers/repository.ts';
import { embeddingModels } from '../schema.ts';

export type EmbeddingModelRow = typeof embeddingModels.$inferSelect;

export interface Owner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export function toEmbeddingModel(row: EmbeddingModelRow): EmbeddingModel {
  return {
    id: row.id,
    providerId: row.providerId,
    model: row.model,
    dimensions: EMBEDDING_DIMENSIONS,
    state: row.state,
    windowDays: row.windowDays,
    indexedThrough: row.indexedThrough?.toISOString() ?? null,
    revision: row.revision,
  };
}

export function modelUpsert(row: EmbeddingModelRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.embeddingModel,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toEmbeddingModel(row),
  };
}

export function modelDelete(row: EmbeddingModelRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.embeddingModel,
    entityId: row.id,
    op: 'delete',
    revision: row.revision + 1,
  };
}

/** The user's row (at most one), optionally locked. */
export async function ownModel(
  db: Executor,
  owner: Owner,
  lock = false,
): Promise<EmbeddingModelRow | undefined> {
  const query = db
    .select()
    .from(embeddingModels)
    .where(
      organizationScope(owner.organizationId).where(
        embeddingModels,
        eq(embeddingModels.userId, owner.userId),
      ),
    );
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/** A change made outside a command (the job): appended as the system actor. */
export async function appendModelChange(tx: Transaction, row: EmbeddingModelRow): Promise<string> {
  const [seq] = await appendChanges(tx, row.organizationId, [
    { ...modelUpsert(row), actor: AI_SYSTEM_ACTOR },
  ]);
  return seq!;
}

export const embeddingModelEntity = defineEntity({
  name: AI_ENTITIES.embeddingModel,
  schema: EmbeddingModel,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(embeddingModels)
      .where(
        organizationScope(ctx.organizationId).where(
          embeddingModels,
          eq(embeddingModels.userId, ctx.userId),
          cursor ? gt(embeddingModels.id, cursor as Id<'emd'>) : undefined,
        ),
      )
      .orderBy(embeddingModels.id)
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toEmbeddingModel(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});
