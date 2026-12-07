// SPDX-License-Identifier: AGPL-3.0-only

// `ai.run.decide`: the user's answer to one call a run waits on. Approve or deny, and optionally
// "always allow this tool in this skill" (stored in the run's skill override; never for a `send`
// tool, and it never lifts an untrusted floor, see policy.ts). The answer is recorded through the
// approvals library (refused once the call expired, was decided, or the run stopped waiting).
// When it was the last open call, the resume job is queued in the same transaction: the agent
// continues from the run row (resume.ts), never from anything the client sends.
//
// Only the run's user can decide: another user's run answers `not_found` like a missing one.
// Clients name a call only by the id the server gave it; the call's tool and input come from the
// run row, so a decision can approve nothing but the stored call.
import { AI_COMMANDS, DecideRunPayload, type ToolEffect } from '@cophrase/contracts';
import { enqueueJob } from '@cophrase/db';
import { defineCommand, ServerError } from '@cophrase/server';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { decideApproval } from '../runs/approvals.ts';
import { loadRun } from '../runs/lifecycle.ts';
import { pendingApprovals } from '../runs/steps.ts';
import { allowToolInCustomSkill } from '../skills/custom.ts';
import { allowToolInSkill } from '../skills/overrides.ts';
import { builtInSkill } from '../skills/registry.ts';
import { toolRegistry } from './agent.ts';
import { RUN_RESUME_JOB } from './resume.ts';

export interface DecideRunResult {
  runId: string;
  callId: string;
  approved: boolean;
  /** "Always allow" was stored for the run's skill. */
  alwaysInSkill: boolean;
  /** No call is left open: the run resumes (in the background). */
  resumed: boolean;
}

export function decideRunCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.decideRun,
    apiScope: 'person',
    payload: DecideRunPayload,
    async handle(ctx, payload: z.output<typeof DecideRunPayload>, tx): Promise<DecideRunResult> {
      const now = new Date(deps.now());
      const run = await loadRun(tx, ctx, payload.runId);
      if (!run) throw new ServerError('not_found', 'No such run');
      const call = pendingApprovals(run).find((entry) => entry.callId === payload.callId);
      if (!call) throw new ServerError('conflict', 'This call is not waiting for a decision');
      const always = payload.approve && payload.alwaysInSkill === true;
      if (always) {
        // The tool's effect as registered now, and as stored with the call: either `send` refuses.
        const effect: ToolEffect | undefined = toolRegistry(deps).get(call.toolKey)?.effect;
        if (call.effect === 'send' || effect === 'send' || effect === undefined) {
          throw new ServerError('bad_request', 'This tool always asks');
        }
        if (!run.skillId && (!run.skillKey || !builtInSkill(run.skillKey))) {
          throw new ServerError('bad_request', 'This run has no skill to remember it for');
        }
      }
      const decided = await decideApproval(
        tx,
        ctx,
        payload.runId,
        { callId: payload.callId, approve: payload.approve },
        now,
      );
      if (!decided) {
        throw new ServerError('conflict', 'This approval expired or was already decided');
      }
      if (always) {
        // A custom skill's run stores it in that skill's row (the tool must be one of its own).
        if (run.skillId) await allowToolInCustomSkill(tx, ctx, run.skillId, call.toolKey, now);
        else await allowToolInSkill(tx, ctx, run.skillKey!, call.toolKey, now);
      }
      if (decided.resumed) {
        await enqueueJob(tx, {
          kind: RUN_RESUME_JOB,
          payload: {
            runId: payload.runId,
            organizationId: ctx.organizationId,
            userId: ctx.userId,
          },
          organizationId: ctx.organizationId,
          // Due at once (the database's clock).
          maxAttempts: 3,
        });
      }
      return {
        runId: payload.runId,
        callId: payload.callId,
        approved: payload.approve,
        alwaysInSkill: always,
        resumed: decided.resumed,
      };
    },
  });
}
