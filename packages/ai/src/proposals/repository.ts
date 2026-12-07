// SPDX-License-Identifier: AGPL-3.0-only

// Proposal rows (`ai.ai_proposals`, entity `ai_proposal`, scope `user`): suggest-mode actions
// waiting for the user. Pending ones are in the feed; a decided or expired proposal is deleted
// from it. One pending proposal per automation, thread and action (a partial unique index), and
// for proposals of a skill run outside automations (no rule) one per run, thread and action; a
// proposal's id derives from its run and step, so a resumed run never proposes twice.
import { AI_ENTITIES, AI_LIMITS, AiProposal, type ProposedAction } from '@cophrase/contracts';
import {
  appendChanges,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn, defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, isNull, or } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { aiProposals, type RunInputRef } from '../schema.ts';
import { stableId } from '../skills/output.ts';
import { queueProposalEventsTx } from '../webhooks/events.ts';

export type ProposalRow = typeof aiProposals.$inferSelect;

const DAY_MS = 86_400_000;

export function toAiProposal(row: ProposalRow): AiProposal {
  return {
    id: row.id,
    runId: row.runId,
    ruleId: row.ruleId,
    action: row.action,
    targetThreadId: row.targetThreadId ?? null,
    state: row.state,
    expiresAt: row.expiresAt.toISOString(),
    decidedCommandId: row.decidedCommandId ?? null,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision,
  };
}

export function proposalUpsert(row: ProposalRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.aiProposal,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toAiProposal(row),
  };
}

/** A decided, expired or removed proposal leaves the feed. */
export function proposalDelete(row: Pick<ProposalRow, 'id' | 'userId' | 'revision'>) {
  return {
    scopeType: 'user' as const,
    scopeId: row.userId,
    entity: AI_ENTITIES.aiProposal,
    entityId: row.id,
    op: 'delete' as const,
    revision: row.revision,
  };
}

/** Canonical JSON (sorted keys) of an action, hashed for the no-duplicate-chips index. */
export function actionHash(action: ProposedAction): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(action)))
    .digest('hex');
}

export interface NewProposal {
  /** The run step that proposes it (its id derives from the run and this step). */
  step: string;
  action: ProposedAction;
  targetThreadId: Id<'thr'> | null;
  targetRef: RunInputRef | null;
}

/** The deterministic id of a run's proposal at `step`. */
export function proposalId(runId: Id<'run'>, step: string): Id<'prp'> {
  return stableId('prp', `${runId}:${step}`);
}

/**
 * Inserts a run's proposals (idempotent: a resumed run's inserts are no-ops, and a pending
 * duplicate for the same automation, thread and action is not added) and, when any is new, one
 * `ai_proposals` notification for the run. Returns the change seqs and the ids created.
 */
export async function insertProposals(
  tx: Transaction,
  input: {
    organizationId: ScopeOrganizationId;
    userId: Id<'usr'>;
    runId: Id<'run'>;
    /** The automation; null for a skill run outside automations (an `actions` skill). */
    ruleId: Id<'rul'> | null;
    proposals: readonly NewProposal[];
    now: Date;
    actor: string;
  },
): Promise<{ seqs: string[]; created: Id<'prp'>[] }> {
  const created: ProposalRow[] = [];
  for (const proposal of input.proposals) {
    const [row] = await tx
      .insert(aiProposals)
      .values(
        organizationScope(input.organizationId).values({
          id: proposalId(input.runId, proposal.step),
          runId: input.runId,
          ruleId: input.ruleId,
          userId: input.userId,
          action: proposal.action,
          actionHash: actionHash(proposal.action),
          targetThreadId: proposal.targetThreadId,
          targetRef: proposal.targetRef,
          state: 'pending',
          expiresAt: new Date(input.now.getTime() + AI_LIMITS.proposalTtlDays * DAY_MS),
          revision: 1,
          createdAt: input.now,
          updatedAt: input.now,
        }),
      )
      .onConflictDoNothing()
      .returning();
    if (row) created.push(row);
  }
  if (created.length === 0) return { seqs: [], created: [] };
  const seqs = await appendChanges(
    tx,
    input.organizationId,
    created.map((row) => ({ ...proposalUpsert(row), actor: input.actor })),
  );
  // Webhook subscriptions to `ai.proposal.created`, committed with the proposals.
  await queueProposalEventsTx(tx, created, input.now);
  const notice = await createNotificationIn(tx, {
    id: stableId('ntf', `proposals:${input.runId}`),
    organizationId: input.organizationId,
    userId: input.userId,
    data: { kind: 'ai_proposals', count: created.length },
  });
  return {
    seqs: [...seqs, ...(notice.seq ? [notice.seq] : [])],
    created: created.map((row) => row.id),
  };
}

/**
 * Claims the caller's pending proposal for an accept whose inner command id is `commandId`:
 * unclaimed and not expired, or already claimed by the same id (a retried accept). Returns
 * false when it is decided, expired, gone or claimed otherwise.
 */
export async function claimProposal(
  db: Executor,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  id: Id<'prp'>,
  commandId: Id<'cmd'>,
  now: Date,
): Promise<boolean> {
  const rows = await db
    .update(aiProposals)
    .set({ decidedCommandId: commandId })
    .where(
      organizationScope(owner.organizationId).where(
        aiProposals,
        eq(aiProposals.id, id),
        eq(aiProposals.userId, owner.userId),
        eq(aiProposals.state, 'pending'),
        or(
          and(isNull(aiProposals.decidedCommandId), gt(aiProposals.expiresAt, now)),
          eq(aiProposals.decidedCommandId, commandId),
        ),
      ),
    )
    .returning({ id: aiProposals.id });
  return rows.length > 0;
}

/** The caller's proposal. */
export async function ownProposal(
  db: Executor,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  id: Id<'prp'>,
  lock = false,
): Promise<ProposalRow | undefined> {
  const query = db
    .select()
    .from(aiProposals)
    .where(
      organizationScope(owner.organizationId).where(
        aiProposals,
        eq(aiProposals.id, id),
        eq(aiProposals.userId, owner.userId),
      ),
    );
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/** The `ai_proposal` entity: the caller's pending proposals. */
export const proposalEntity = defineEntity({
  name: AI_ENTITIES.aiProposal,
  schema: AiProposal,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(aiProposals)
      .where(
        organizationScope(ctx.organizationId).where(
          aiProposals,
          eq(aiProposals.userId, ctx.userId),
          eq(aiProposals.state, 'pending'),
          cursor ? gt(aiProposals.id, cursor as Id<'prp'>) : undefined,
        ),
      )
      .orderBy(asc(aiProposals.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toAiProposal(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});
