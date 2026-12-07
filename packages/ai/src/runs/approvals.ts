// SPDX-License-Identifier: AGPL-3.0-only

// `waiting_for_approval` persistence: the calls a run waits on are stored in the run row
// (`approval` steps), so a waiting run survives a restart; the user's answers are `decision`
// steps. Each call expires `approvalTtlHours` after it was asked: an expired call can no longer
// be decided or listed, and the `ai.approvals.expire` sweep cancels a run whose open calls have
// all expired. The tools-and-policy area decides what asks and resumes the agent; this file only
// keeps the record and the state.
import { organizationScope } from '@cophrase/db';
import {
  AI_LIMITS,
  type ApprovalPreview,
  type ApprovalReason,
  type ApprovalRequest,
  type ToolEffect,
} from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { desc, eq, sql } from 'drizzle-orm';
import { aiRuns } from '../schema.ts';
import { appendSteps, loadRun, ownRun, type RunScope } from './lifecycle.ts';
import { pendingApprovals, type ApprovalStep, type DecisionStep, type RunRow } from './steps.ts';

/** The sweep that cancels runs whose open approvals all expired. */
export const APPROVALS_EXPIRE_JOB = 'ai.approvals.expire';
/** How often the sweep runs. */
export const APPROVALS_EXPIRE_EVERY_MS = 15 * 60_000;

export interface PendingCall {
  callId: string;
  toolKey: string;
  input: unknown;
  effect: ToolEffect;
  reason: ApprovalReason;
  /** What the call acts on as read when it asked (a draft's content); the approval holds for it only. */
  preview?: ApprovalPreview;
  /** The model's tool call id (binds the approval to the call the SDK runs). */
  toolCallId?: string;
}

export const expired = (call: Pick<ApprovalStep, 'expiresAt'>, now: Date): boolean =>
  Date.parse(call.expiresAt) <= now.getTime();

/**
 * Stores the pending calls of the caller's `running` run and moves it to `waiting_for_approval`
 * when at least one undecided call remains (a call already stored or decided is not asked
 * again). Each new call expires `approvalTtlHours` after `now`. Returns the row, or null when
 * the run was not running (cancelled meanwhile).
 */
export async function waitForApproval(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  calls: readonly PendingCall[],
  now: Date,
): Promise<RunRow | null> {
  const run = await loadRun(db, scope, runId);
  if (!run || run.state !== 'running') return null;
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + AI_LIMITS.approvalTtlHours * 3_600_000).toISOString();
  const steps: ApprovalStep[] = calls.map((call) => ({
    kind: 'approval',
    key: `approval:${call.callId}`,
    ...call,
    input: JSON.parse(JSON.stringify(call.input ?? null)) as unknown,
    expiresAt,
    at,
  }));
  const known = new Set(
    (run.steps as { kind: string; key?: string }[]).map((step) => `${step.kind}:${step.key}`),
  );
  const added = steps.filter((step) => !known.has(`approval:${step.key}`));
  const open = pendingApprovals({ steps: [...run.steps, ...added] }).filter(
    (call) => !expired(call, now),
  );
  const [row] = await db
    .update(aiRuns)
    .set({
      steps: appendSteps(steps),
      ...(open.length > 0 ? { state: 'waiting_for_approval' as const, finishedAt: null } : {}),
      updatedAt: now,
    })
    .where(ownRun(scope, runId, eq(aiRuns.state, 'running')))
    .returning();
  return row ?? null;
}

/**
 * Records the user's answer to one open call of the caller's waiting run. When no call is left
 * open, the run is `running` again (the caller resumes it). Returns null when the run is not
 * waiting, or the call is unknown, already decided or expired.
 */
export async function decideApproval(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  decision: { callId: string; approve: boolean },
  now: Date,
): Promise<{ run: RunRow; resumed: boolean } | null> {
  const run = await loadRun(db, scope, runId);
  if (!run || run.state !== 'waiting_for_approval') return null;
  const pending = pendingApprovals(run);
  const call = pending.find((entry) => entry.callId === decision.callId);
  if (!call || expired(call, now)) return null;
  const step: DecisionStep = {
    kind: 'decision',
    key: `decision:${decision.callId}`,
    callId: decision.callId,
    approve: decision.approve,
    at: now.toISOString(),
  };
  const last = pending.length === 1;
  const decided = JSON.stringify([{ kind: 'decision', key: step.key }]);
  const [row] = await db
    .update(aiRuns)
    .set({
      steps: sql`${aiRuns.steps} || ${JSON.stringify([step])}::jsonb`,
      ...(last ? { state: 'running' as const } : {}),
      updatedAt: now,
    })
    .where(
      ownRun(
        scope,
        runId,
        eq(aiRuns.state, 'waiting_for_approval'),
        sql`not ${aiRuns.steps} @> ${decided}::jsonb`,
      ),
    )
    .returning();
  if (!row) return null;
  // A concurrent decision may have answered the others: resume when nothing is left.
  if (!last && pendingApprovals(row).length === 0) {
    const [resumed] = await db
      .update(aiRuns)
      .set({ state: 'running', updatedAt: now })
      .where(ownRun(scope, runId, eq(aiRuns.state, 'waiting_for_approval')))
      .returning();
    return resumed ? { run: resumed, resumed: true } : { run: row, resumed: false };
  }
  return { run: row, resumed: last };
}

/** The caller's open (unexpired) calls waiting for approval, newest run first. */
export async function listPendingApprovals(
  db: Executor,
  scope: RunScope,
  now: Date,
): Promise<ApprovalRequest[]> {
  const rows = await db
    .select({ id: aiRuns.id, steps: aiRuns.steps })
    .from(aiRuns)
    .where(
      organizationScope(scope.organizationId).where(
        aiRuns,
        eq(aiRuns.userId, scope.userId),
        eq(aiRuns.state, 'waiting_for_approval'),
      ),
    )
    .orderBy(desc(aiRuns.startedAt), desc(aiRuns.id))
    .limit(100);
  return rows.flatMap((row) =>
    pendingApprovals(row)
      .filter((call) => !expired(call, now))
      .map((call) => ({
        runId: row.id,
        callId: call.callId,
        toolKey: call.toolKey,
        input: call.input,
        effect: call.effect,
        reason: call.reason,
        ...(call.preview ? { preview: call.preview } : {}),
        expiresAt: call.expiresAt,
      })),
  );
}
