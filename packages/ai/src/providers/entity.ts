// SPDX-License-Identifier: AGPL-3.0-only

// The `ai_provider` feed entity: the caller's own provider rows (scope `user`) and their
// organization's (scope `organization`, every member: its own providers and, while the workspace
// may use one, the provider sources' rows), never the key.
import { organizationScope } from '@cophrase/db';
import { AI_ENTITIES, AiProvider } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { aiProviders } from '../schema.ts';
import { toAiProvider } from './repository.ts';

export const providerEntity = defineEntity({
  name: AI_ENTITIES.aiProvider,
  schema: AiProvider,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    const owner =
      scope.type === 'user' && scope.id === ctx.userId
        ? and(eq(aiProviders.ownerType, 'user'), eq(aiProviders.ownerId, ctx.userId))
        : scope.type === 'organization' && scope.id === ctx.organizationId
          ? and(
              inArray(aiProviders.ownerType, ['organization', 'source']),
              eq(aiProviders.ownerId, ctx.organizationId),
            )
          : undefined;
    if (!owner) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(aiProviders)
      .where(
        organizationScope(ctx.organizationId).where(
          aiProviders,
          owner,
          cursor ? gt(aiProviders.id, cursor as Id<'aip'>) : undefined,
        ),
      )
      .orderBy(asc(aiProviders.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toAiProvider(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});
