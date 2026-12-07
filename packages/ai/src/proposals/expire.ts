// SPDX-License-Identifier: AGPL-3.0-only

// The proposal sweep (`ai.proposals.expire`, every 15 minutes): pending proposals past their
// `expires_at` (7 days after they were made) become `expired` and leave the feed. Accept refuses
// an expired proposal even before the sweep reaches it.
import { appendChanges, type Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { JobDefinition } from '@cophrase/server';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { aiProposals } from '../schema.ts';
import { proposalDelete } from './repository.ts';

export const PROPOSALS_EXPIRE_JOB = 'ai.proposals.expire';
export const PROPOSALS_EXPIRE_EVERY_MS = 15 * 60_000;
const BATCH = 500;

/** Expires due proposals in batches; returns how many. */
export async function expireProposals(
  db: Database,
  now: Date,
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void,
): Promise<number> {
  let total = 0;
  for (;;) {
    const result = await db.transaction(async (tx) => {
      const due = tx
        .select({ id: aiProposals.id })
        .from(aiProposals)
        .where(
          and(
            eq(aiProposals.state, 'pending'),
            lte(aiProposals.expiresAt, now),
            // A claimed proposal is being accepted: the accept decides it.
            isNull(aiProposals.decidedCommandId),
          ),
        )
        .limit(BATCH)
        .for('update', { skipLocked: true });
      const rows = await tx
        .update(aiProposals)
        .set({ state: 'expired', revision: sql`${aiProposals.revision} + 1`, updatedAt: now })
        .where(inArray(aiProposals.id, due))
        .returning();
      const seqs = new Map<Id<'org'>, string>();
      const byOrganization = Map.groupBy(rows, (row) => row.organizationId);
      for (const [organizationId, expired] of byOrganization) {
        const appended = await appendChanges(
          tx,
          organizationId,
          expired.map((row) => ({ ...proposalDelete(row), actor: 'system:ai' })),
        );
        const last = appended.at(-1);
        if (last) seqs.set(organizationId, last);
      }
      return { count: rows.length, seqs };
    });
    for (const [organizationId, seq] of result.seqs) notifyChanges?.(organizationId, seq);
    total += result.count;
    if (result.count < BATCH) return total;
  }
}

export function proposalsExpireJob(deps: AiDeps): JobDefinition {
  return {
    schedule: { everyMs: PROPOSALS_EXPIRE_EVERY_MS },
    async handle(ctx) {
      await expireProposals(ctx.db, new Date(deps.now()), ctx.notifyChanges);
    },
  };
}
