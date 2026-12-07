// SPDX-License-Identifier: AGPL-3.0-only

// Expiring approvals (a scheduled job): every waiting run whose open calls have all expired is
// cancelled, across workspaces. Each run is then changed in its own workspace (its row's).
import { trustedScope, type Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { JobDefinition } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { aiRuns } from '../schema.ts';
import { APPROVALS_EXPIRE_EVERY_MS, expired } from './approvals.ts';
import { setRunState } from './lifecycle.ts';
import { pendingApprovals } from './steps.ts';

/**
 * Cancels (`approval_expired`) every waiting run whose open calls have all expired, across
 * organizations, in batches. Returns the ids cancelled.
 */
export async function expireApprovals(db: Database, now: Date): Promise<Id<'run'>[]> {
  const cancelled: Id<'run'>[] = [];
  let after = '';
  for (;;) {
    const rows = await db
      .select({
        id: aiRuns.id,
        organizationId: aiRuns.organizationId,
        userId: aiRuns.userId,
        steps: aiRuns.steps,
      })
      .from(aiRuns)
      .where(and(eq(aiRuns.state, 'waiting_for_approval'), sql`${aiRuns.id} > ${after}`))
      .orderBy(aiRuns.id)
      .limit(200);
    if (rows.length === 0) break;
    for (const row of rows) {
      const open = pendingApprovals(row);
      if (!open.every((call) => expired(call, now))) continue;
      const scope = { organizationId: trustedScope(row.organizationId), userId: row.userId };
      const done = await setRunState(db, scope, row.id, 'cancelled', now, {
        errorCode: 'approval_expired',
      });
      if (done) cancelled.push(row.id);
    }
    after = rows[rows.length - 1]!.id;
  }
  return cancelled;
}

export function approvalsExpireJob(deps: AiDeps): JobDefinition {
  return {
    schedule: { everyMs: APPROVALS_EXPIRE_EVERY_MS },
    async handle(job) {
      await expireApprovals(job.db, new Date(deps.now()));
    },
  };
}
