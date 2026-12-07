// SPDX-License-Identifier: AGPL-3.0-only

// `webhook`: POSTs a signed `WebhookPayload` to one of the owner's registered endpoints (an
// `external` effect: it leaves the device and cannot be undone). The destination is the
// endpoint id the user saved in the step, never a URL and never chosen by a model (there is no
// webhook tool). Validation refuses an endpoint the owner does not have.
//
// The plan holds only the endpoint id and `includeContent` (no content in the run's record).
// When the step runs, the endpoint must exist and not be disabled; then
//
// - `auto`: the payload is built now and one delivery is queued (`webhooks/queue.ts`), once per
//   run and step; the delivery job sends it with retries, recording each attempt in the run;
// - `suggest`: a `webhook` proposal records the endpoint and `includeContent` as shown; accepting
//   builds the payload then and queues the delivery (`proposals/commands.ts`).
import { trustedScope } from '@cophrase/db';
import { ServerError } from '@cophrase/server';
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { RunInactiveError } from '../../runs/index.ts';
import { ownEndpoint } from '../../webhooks/repository.ts';
import { endpointProblem, queueRunDelivery } from '../../webhooks/queue.ts';
import { failureCode, foreignKeyViolation, type ActionOutcome } from '../outcome.ts';
import type { PlannedAction } from '../plan.ts';
import type { StepKind, StepRunning } from '../step-kinds.ts';

const PlannedWebhook = z.object({ endpointId: idSchema('awh'), includeContent: z.boolean() });

export const webhookStep: StepKind<'webhook'> = {
  needsThread: () => false,
  async validate(step, { tx, ctx }) {
    const endpoint = await ownEndpoint(tx, ctx, step.endpointId);
    if (!endpoint) {
      throw new ServerError('not_found', 'No such webhook endpoint', {
        endpointId: step.endpointId,
      });
    }
  },
  plan: (step, { index }) => ({
    index,
    kind: 'step',
    step: 'webhook',
    data: { endpointId: step.endpointId, includeContent: step.includeContent },
  }),
  run: runWebhookAction,
};

async function runWebhookAction(action: PlannedAction, input: StepRunning): Promise<ActionOutcome> {
  if (action.kind !== 'step') return { kind: 'failed', code: 'internal' };
  const data = PlannedWebhook.safeParse(action.data);
  if (!data.success) return { kind: 'failed', code: 'internal' };
  const { deps, plan, rule, run, proposals } = input;
  const step = `step:${action.index}`;
  const owner = {
    organizationId: trustedScope(run.organizationId),
    userId: rule.ownerId as typeof run.userId,
  };
  try {
    if (plan.mode === 'suggest') {
      const problem = await endpointProblem(deps.database(), owner, data.data.endpointId);
      if (problem) return { kind: 'failed', code: problem };
      proposals.push({
        step,
        action: {
          kind: 'webhook',
          endpointId: data.data.endpointId,
          includeContent: data.data.includeContent,
        },
        targetThreadId: plan.threadId,
        targetRef: plan.target,
      });
      return { kind: 'ok' };
    }
    const outcome = await queueRunDelivery(deps, {
      run,
      automationId: rule.id,
      step,
      endpointId: data.data.endpointId,
      includeContent: data.data.includeContent,
      messageId: plan.messageId,
      // An event-relative run's instance (taken from the plan, not from the run row in hand).
      event: plan.event ?? null,
      requireRunning: true,
    });
    return outcome.ok ? { kind: 'ok' } : { kind: 'failed', code: outcome.code };
  } catch (error) {
    if (foreignKeyViolation(error)) throw error;
    if (error instanceof RunInactiveError && error.runId === run.id) throw error;
    return { kind: 'failed', code: failureCode(error) };
  }
}
