// SPDX-License-Identifier: AGPL-3.0-only

// What Teach needs from a run ("wrong label" / "missed label" from Activity or a label's
// provenance): the label result a run recorded for one message and label, read only from the
// caller's own runs. `ai.label.teach` (labeling) uses it to show or check what the AI decided;
// the teach command itself, and its inner label command, live with labeling.
import { organizationScope } from '@cophrase/db';
import type { LabelResult } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { desc, eq, sql } from 'drizzle-orm';
import type { RunScope } from '../runs/lifecycle.ts';
import { aiRuns } from '../schema.ts';

export interface TeachTarget extends LabelResult {
  runId: Id<'run'>;
  runStartedAt: string;
}

/**
 * The newest label result for `messageId` and `labelId` among the caller's runs (or in `runId`
 * when given, which must be the caller's). Null when the caller has none: another user's run,
 * even one named by an organization label's provenance, reads as nothing.
 */
export async function teachTarget(
  db: Executor,
  scope: RunScope,
  target: { messageId: Id<'msg'>; labelId: Id<'lbl'>; runId?: Id<'run'> },
): Promise<TeachTarget | null> {
  const contains = JSON.stringify([{ messageId: target.messageId, labelId: target.labelId }]);
  const [row] = await db
    .select({ id: aiRuns.id, startedAt: aiRuns.startedAt, labelResults: aiRuns.labelResults })
    .from(aiRuns)
    .where(
      organizationScope(scope.organizationId).where(
        aiRuns,
        eq(aiRuns.userId, scope.userId),
        target.runId ? eq(aiRuns.id, target.runId) : undefined,
        sql`${aiRuns.labelResults} @> ${contains}::jsonb`,
      ),
    )
    .orderBy(desc(aiRuns.startedAt), desc(aiRuns.id))
    .limit(1);
  if (!row) return null;
  const result = row.labelResults.find(
    (entry) => entry.messageId === target.messageId && entry.labelId === target.labelId,
  );
  return result ? { ...result, runId: row.id, runStartedAt: row.startedAt.toISOString() } : null;
}
