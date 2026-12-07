// SPDX-License-Identifier: AGPL-3.0-only

// The hourly cap (`AI_LIMITS.automationActionsPerHour`, a runaway guard, not a setting): an
// automation run reserves its actions before taking any, under the automation's row lock, so
// two drains running the same automation (two mailboxes of its owner) are counted one after the
// other. The count is the actions reserved by the automation's runs in the rolling hour
// (`automation_cap` steps, read through the `(rule_id, started_at)` index). Going over pauses
// the automation (`paused_reason = 'hourly_cap'`, one `automation_paused` notification) until
// the user resumes it (`ai.automation.update` with `enabled: true`).
import { organizationScope } from '@cophrase/db';
import { AI_LIMITS } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { rowsOf } from '../labeling/facts.ts';
import { appendSteps, ownRun } from '../runs/lifecycle.ts';
import { areaStepsOf, type RunRow } from '../runs/steps.ts';
import { aiRuns, rules } from '../schema.ts';
import { stableId } from '../skills/output.ts';
import { appendAutomationChange, type RuleRow } from './repository.ts';

const HOUR_MS = 3_600_000;

export interface CapStep {
  kind: 'automation_cap';
  key: 'cap';
  count: number;
  at: string;
  [field: string]: unknown;
}

export function storedCap(run: Pick<RunRow, 'steps'>): CapStep | undefined {
  return areaStepsOf<CapStep>(run, 'automation_cap')[0];
}

export type CapResult =
  | { ok: true }
  /** The automation is disabled, paused or gone: nothing runs. */
  | { ok: false; reason: 'inactive' }
  /** This run would pass the cap: the automation is now paused. */
  | { ok: false; reason: 'hourly_cap'; seqs: string[] };

/** Actions the automation's runs reserved in the hour before `now`. */
async function actionsInLastHour(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  rule: Pick<RuleRow, 'id' | 'organizationId'>,
  now: Date,
): Promise<number> {
  const since = new Date(now.getTime() - HOUR_MS);
  const result = await tx.execute(sql`
    select coalesce(sum((step ->> 'count')::int), 0)::int as count
    from ${aiRuns} as run, jsonb_array_elements(run.steps) as step
    where run.rule_id = ${rule.id}
      and run.organization_id = ${rule.organizationId}
      and run.started_at > ${new Date(since.getTime() - HOUR_MS).toISOString()}::timestamptz
      and step ->> 'kind' = 'automation_cap'
      and (step ->> 'at')::timestamptz > ${since.toISOString()}::timestamptz`);
  return Number(rowsOf<{ count: number }>(result)[0]?.count ?? 0);
}

/**
 * Reserves `count` actions for the run (once: a resumed run that reserved already passes), or
 * pauses the automation when the hour's total would pass the cap. `manual` runs ignore
 * `enabled` (the user asked for this run) but not a pause.
 */
export async function reserveActions(
  db: Database,
  run: Pick<RunRow, 'id' | 'organizationId' | 'userId'>,
  rule: Pick<RuleRow, 'id' | 'organizationId' | 'ownerId'>,
  count: number,
  options: { now: Date; manual: boolean },
): Promise<CapResult> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(rules)
      .where(organizationScope(rule.organizationId).where(rules, eq(rules.id, rule.id)))
      .for('update');
    if (!current || current.pausedReason !== null || (!current.enabled && !options.manual)) {
      return { ok: false, reason: 'inactive' } as const;
    }
    const [self] = await tx.select({ steps: aiRuns.steps }).from(aiRuns).where(ownRun(run, run.id));
    if (self && storedCap(self)) return { ok: true } as const;
    const used = await actionsInLastHour(tx, current, options.now);
    if (used + count > AI_LIMITS.automationActionsPerHour) {
      const [paused] = await tx
        .update(rules)
        .set({
          pausedReason: 'hourly_cap',
          revision: sql`${rules.revision} + 1`,
          updatedAt: options.now,
        })
        .where(eq(rules.id, current.id))
        .returning();
      const seq = await appendAutomationChange(tx, paused!, `automation:${current.id}`);
      const notice = await createNotificationIn(tx, {
        // One notice per pause (the revision that paused it).
        id: stableId('ntf', `automation_paused:${current.id}:${paused!.revision}`),
        organizationId: current.organizationId,
        userId: current.ownerId as Id<'usr'>,
        data: { kind: 'automation_paused', ruleId: current.id, reason: 'hourly_cap' },
      });
      return {
        ok: false,
        reason: 'hourly_cap',
        seqs: [...(seq ? [seq] : []), ...(notice.seq ? [notice.seq] : [])],
      } as const;
    }
    const step: CapStep = {
      kind: 'automation_cap',
      key: 'cap',
      count,
      at: options.now.toISOString(),
    };
    await tx
      .update(aiRuns)
      .set({ steps: appendSteps([step]), updatedAt: options.now })
      .where(ownRun(run, run.id));
    return { ok: true } as const;
  });
}
