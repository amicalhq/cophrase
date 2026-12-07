// SPDX-License-Identifier: AGPL-3.0-only

// The AI paused state (`ai.ai_state`, entity `ai_state`, one row per user). A daily ceiling
// pauses until the next local midnight; a provider auth or reachability failure pauses until
// Resume succeeds. Pausing writes one `ai_paused` notification (none while already paused for
// the same reason). While paused, live and preview calls are not made; new mail waits.
import { AI_ENTITIES, AiState, type AiPauseReason } from '@cophrase/contracts';
import {
  appendChanges,
  enqueueJob,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn, defineEntity, type SnapshotPage } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { AI_SYSTEM_ACTOR } from '../providers/repository.ts';
import { aiState } from '../schema.ts';

export type StateRow = typeof aiState.$inferSelect;

/** Job kind that ends a ceiling pause at `paused_until` (see paused.ts). */
export const PAUSE_EXPIRY_JOB = 'ai.pause_expiry';

interface UserRef {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export function toAiState(row: StateRow): AiState {
  return {
    userId: row.userId,
    pausedReason: row.pausedReason ?? null,
    pausedUntil: row.pausedUntil?.toISOString() ?? null,
    pausedSince: row.pausedSince?.toISOString() ?? null,
    pendingSincePause: row.pendingSincePause,
    revision: row.revision,
  };
}

function stateUpsert(row: StateRow, actor: string): NewChange {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.aiState,
    entityId: row.userId,
    op: 'upsert',
    revision: row.revision,
    actor,
    data: toAiState(row),
  };
}

export async function readAiState(db: Executor, ctx: UserRef): Promise<StateRow | undefined> {
  const [row] = await db
    .select()
    .from(aiState)
    .where(organizationScope(ctx.organizationId).where(aiState, eq(aiState.userId, ctx.userId)));
  return row;
}

/** The row, created when missing, locked for the rest of the transaction. */
async function lockedState(tx: Transaction, ctx: UserRef): Promise<StateRow> {
  await tx
    .insert(aiState)
    .values(organizationScope(ctx.organizationId).values({ userId: ctx.userId }))
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(aiState)
    .where(organizationScope(ctx.organizationId).where(aiState, eq(aiState.userId, ctx.userId)))
    .for('update');
  return row!;
}

export interface StateChange {
  /** Change-log seqs to pass to `notifyChanges` after commit. */
  seqs: string[];
  /** Whether this call changed the state. */
  changed: boolean;
}

/**
 * Pauses AI for the user. Already paused for the same reason: nothing changes and no second
 * notification is written. `until` is the next local midnight for ceilings, when the source said
 * it may admit again for a source's refusal, null otherwise.
 */
export async function pauseAi(
  tx: Transaction,
  ctx: UserRef,
  reason: AiPauseReason,
  until: Date | null,
  now: Date,
  actor = AI_SYSTEM_ACTOR,
): Promise<StateChange> {
  const current = await lockedState(tx, ctx);
  if (current.pausedReason === reason) return { seqs: [], changed: false };
  const [row] = await tx
    .update(aiState)
    .set({
      pausedReason: reason,
      pausedUntil: until,
      pausedSince: current.pausedReason ? current.pausedSince : now,
      revision: sql`${aiState.revision} + 1`,
      updatedAt: now,
    })
    .where(organizationScope(ctx.organizationId).where(aiState, eq(aiState.userId, ctx.userId)))
    .returning();
  const [seq] = await appendChanges(tx, ctx.organizationId, [stateUpsert(row!, actor)]);
  // A ceiling pause ends at local midnight even if nothing calls AI again.
  if (until) {
    await enqueueJob(tx, {
      kind: PAUSE_EXPIRY_JOB,
      organizationId: ctx.organizationId,
      payload: { organizationId: ctx.organizationId, userId: ctx.userId },
      runAt: until,
    });
  }
  const notice = await createNotificationIn(tx, {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    data: { kind: 'ai_paused', reason },
  });
  return { seqs: [seq!, ...(notice.seq ? [notice.seq] : [])], changed: true };
}

/**
 * Clears the paused state. `onlyReason`: clear only when paused for that reason (a ceiling
 * expiring must not clear a provider pause set since).
 */
export async function clearAiPause(
  tx: Transaction,
  ctx: UserRef,
  now: Date,
  options: {
    onlyReason?: AiPauseReason;
    /** Inside a command: record the change through the command (its actor and notify). */
    record?: (change: Omit<NewChange, 'actor'>) => void;
  } = {},
): Promise<StateChange> {
  const current = await lockedState(tx, ctx);
  if (!current.pausedReason) return { seqs: [], changed: false };
  if (options.onlyReason && current.pausedReason !== options.onlyReason) {
    return { seqs: [], changed: false };
  }
  const [row] = await tx
    .update(aiState)
    .set({
      pausedReason: null,
      pausedUntil: null,
      pausedSince: null,
      pendingSincePause: 0,
      revision: sql`${aiState.revision} + 1`,
      updatedAt: now,
    })
    .where(organizationScope(ctx.organizationId).where(aiState, eq(aiState.userId, ctx.userId)))
    .returning();
  if (options.record) {
    const { actor: _actor, ...change } = stateUpsert(row!, AI_SYSTEM_ACTOR);
    options.record(change);
    return { seqs: [], changed: true };
  }
  const [seq] = await appendChanges(tx, ctx.organizationId, [stateUpsert(row!, AI_SYSTEM_ACTOR)]);
  return { seqs: [seq!], changed: true };
}

/** The `ai_state` entity: the caller's own row (absent until AI first pauses). */
export const aiStateEntity = defineEntity({
  name: AI_ENTITIES.aiState,
  schema: AiState,
  async read(ctx, scope, cursor, _limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId || cursor) {
      return { rows: [], hasMore: false };
    }
    const row = await readAiState(tx, ctx);
    return {
      rows: row ? [{ entityId: row.userId, revision: row.revision, data: toAiState(row) }] : [],
      hasMore: false,
    };
  },
});
