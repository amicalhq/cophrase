// SPDX-License-Identifier: AGPL-3.0-only

// The classify cache: `p` by message content, label definition and model. Every classify answer
// is written (live pass, backfill, preview), but only backfills (including re-asks after a label
// edit) and previews read it: new mail is always asked. Pruned after 30 days.
import { organizationScope } from '@cophrase/db';
import type { Database, Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, inArray, lt, sql } from 'drizzle-orm';
import { classifyCache } from '../schema.ts';

export const CACHE_TTL_DAYS = 30;

export interface CacheKey {
  labelId: Id<'lbl'>;
  definitionHash: string;
}

/** Cached answers for `keys` of one message under `model`: label id → p. */
export async function readCache(
  db: Executor,
  organizationId: Id<'org'>,
  contentHash: string,
  model: string,
  keys: readonly CacheKey[],
): Promise<Map<Id<'lbl'>, number>> {
  if (keys.length === 0) return new Map();
  const rows = await db
    .select({
      labelId: classifyCache.labelId,
      definitionHash: classifyCache.definitionHash,
      p: classifyCache.p,
    })
    .from(classifyCache)
    .where(
      organizationScope(organizationId).where(
        classifyCache,
        eq(classifyCache.contentHash, contentHash),
        eq(classifyCache.model, model),
        inArray(
          classifyCache.labelId,
          keys.map((key) => key.labelId),
        ),
      ),
    );
  const wanted = new Map(keys.map((key) => [key.labelId, key.definitionHash]));
  const out = new Map<Id<'lbl'>, number>();
  for (const row of rows) {
    if (wanted.get(row.labelId) === row.definitionHash) out.set(row.labelId, row.p);
  }
  return out;
}

export async function writeCache(
  db: Executor,
  organizationId: Id<'org'>,
  contentHash: string,
  model: string,
  answers: readonly (CacheKey & { p: number })[],
): Promise<void> {
  if (answers.length === 0) return;
  await db
    .insert(classifyCache)
    .values(
      answers.map((answer) => ({
        organizationId,
        contentHash,
        labelId: answer.labelId,
        definitionHash: answer.definitionHash,
        model,
        p: answer.p,
      })),
    )
    .onConflictDoUpdate({
      target: [
        classifyCache.organizationId,
        classifyCache.contentHash,
        classifyCache.labelId,
        classifyCache.definitionHash,
        classifyCache.model,
      ],
      set: { p: sql`excluded.p`, updatedAt: sql`now()` },
    });
}

/** Removes answers older than the TTL. */
export async function pruneCache(db: Database, now: number): Promise<void> {
  await db
    .delete(classifyCache)
    .where(lt(classifyCache.createdAt, new Date(now - CACHE_TTL_DAYS * 86_400_000)));
}
