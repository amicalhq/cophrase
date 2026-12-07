// SPDX-License-Identifier: AGPL-3.0-only

// Queues the delivery of a run's webhook step: by the step itself in `auto` mode (while its run
// is running), or by `ai.proposal.accept` in `suggest` mode (after the run finished). The body is
// built here, so content is read when the step runs or when the proposal is accepted, with the
// `includeContent` the step or the proposal carries. A delivery already queued is not built or
// queued again.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { EventInstanceRef } from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId } from '@cophrase/db';
import { eq } from 'drizzle-orm';
import type { Id } from '@cophrase/ids';
import type { AiDeps } from '../contribution.ts';
import { lockActiveRun, type RunRow } from '../runs/index.ts';
import { aiRuns } from '../schema.ts';
import { deliveryQueued, queueDeliveryTx } from './delivery.ts';
import { buildWebhookBody, deliveryIdOf } from './payload.ts';
import { ownEndpoint } from './repository.ts';

export interface RunDelivery {
  run: RunRow;
  automationId: Id<'rul'>;
  /** The run step (`step:<n>`): the delivery id derives from the run and it. */
  step: string;
  endpointId: Id<'awh'>;
  includeContent: boolean;
  messageId: Id<'msg'> | null;
  /**
   * An event-relative run's instance (from its plan); absent: read from the run's stored plan
   * (a proposal accept loads the finished run).
   */
  event?: EventInstanceRef | null;
  /** `auto`: the run must still be running (a cancelled run queues nothing). */
  requireRunning: boolean;
}

export type RunDeliveryOutcome = { ok: true; queued: boolean } | { ok: false; code: string };

/** Why the endpoint cannot take a delivery now, or null. */
export async function endpointProblem(
  db: Database,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  endpointId: Id<'awh'>,
): Promise<string | null> {
  const endpoint = await ownEndpoint(db, owner, endpointId);
  if (!endpoint) return 'endpoint_missing';
  if (endpoint.status === 'disabled') return 'endpoint_disabled';
  return null;
}

/** Locks the run row in any state (a proposal is accepted after its run finished). */
async function lockRun(
  tx: Executor,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  runId: Id<'run'>,
): Promise<boolean> {
  const rows = await tx
    .select({ id: aiRuns.id })
    .from(aiRuns)
    .where(
      organizationScope(owner.organizationId).where(
        aiRuns,
        eq(aiRuns.id, runId),
        eq(aiRuns.userId, owner.userId),
      ),
    )
    .for('update');
  return rows.length > 0;
}

export async function queueRunDelivery(
  deps: AiDeps,
  input: RunDelivery,
): Promise<RunDeliveryOutcome> {
  const db = deps.database();
  const { run } = input;
  const owner = { organizationId: trustedScope(run.organizationId), userId: run.userId };
  if (deliveryQueued(run, input.step)) return { ok: true, queued: false };
  const problem = await endpointProblem(db, owner, input.endpointId);
  if (problem) return { ok: false, code: problem };
  const deliveryId = deliveryIdOf(run.id, input.step);
  const body = await buildWebhookBody(db, {
    deliveryId,
    organizationId: owner.organizationId,
    ownerId: owner.userId,
    automationId: input.automationId,
    run,
    messageId: input.messageId,
    ...(input.event !== undefined ? { event: input.event } : {}),
    includeContent: input.includeContent,
  });
  const queued = await db.transaction(async (tx) => {
    // Lock order, always: the run row, then the organization change-log lock and the delivery's
    // keyed-job lock (in `queueDeliveryTx`), as the delivery job's record takes them.
    if (input.requireRunning) await lockActiveRun(tx, owner, run.id);
    else if (!(await lockRun(tx, owner, run.id))) return false;
    return queueDeliveryTx(tx, {
      deliveryId,
      organizationId: run.organizationId,
      userId: owner.userId,
      endpointId: input.endpointId,
      runId: run.id,
      step: input.step,
      includeContent: input.includeContent,
      body,
      now: deps.now(),
    });
  });
  return { ok: true, queued };
}
