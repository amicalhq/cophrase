// SPDX-License-Identifier: AGPL-3.0-only

// Resuming an Ask AI run once the user answered every call it waits on. Everything comes from
// the run row, never from the client: the conversation as the model last saw it and its
// response messages (the newest `chat` step), the user's answers (`decision` steps, written only
// by `ai.run.decide`), the invoked thread and the run's trust. The answers become the one tool
// message the AI SDK reads approvals from; anything that looks like an approval elsewhere in the
// history (a model turn, mail quoted in a tool result) is just text to it.
//
// The SDK then runs exactly the approved calls as stored (same tool, same input, by tool call
// id) and reports denied ones to the model as denied; the loop goes on under the same policy,
// so a new call (even the same tool with another input) is decided again.
//
// Runs in the `ai.run.resume` job, queued in the decision's transaction, so a decision survives
// a restart and the resume runs once: the job claims the resume segment in the run row (a
// `resume` step keyed by the segment) and only that job (or its own retry) continues it.
import { organizationScope } from '@cophrase/db';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { JobContext, JobDefinition } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { createRunTrust } from '../runtime/budget.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { aiRuntime, approvalResponse, type AgentResult } from '../runtime/runtime.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { waitForApproval } from '../runs/approvals.ts';
import { runRequestContext } from '../runs/commands.ts';
import { assertRunActive, registerRunAbort } from '../runs/abort.ts';
import {
  agentStepRecorder,
  appendSteps,
  loadRun,
  ownRun,
  type RunScope,
} from '../runs/lifecycle.ts';
import { areaStepsOf, stepsOf, type AreaRunStep } from '../runs/steps.ts';
import { aiRuns, rules } from '../schema.ts';
import { askSystemPrompt } from '../skills/ask.ts';
import { promptLayers } from '../skills/layers/index.ts';
import { CitationRegistry, citationsIn } from '../skills/context.ts';
import { loadCustomSkillById } from '../skills/custom.ts';
import { deliverResumedAnswer } from '../skills/delivery.ts';
import { loadSkill } from '../skills/overrides.ts';
import { skillStepsOf, updateSkillRun } from '../skills/steps.ts';
import type { Citation } from '@cophrase/contracts';
import { ChatTextStream } from '../chat/stream.ts';
import { agentTools, toolRegistry } from './agent.ts';
import { reachableWorkspaces } from '../cross-workspace/retrieval.ts';
import { crossWorkspaceTools, crossWorkspaceToolSet } from '../cross-workspace/tools.ts';
import type { AskProvider } from '../runtime/runtime.ts';
import { resumeMcpRun } from '../mcp/runner.ts';

export const RUN_RESUME_JOB = 'ai.run.resume';

/** What the model is told about a call the user denied. */
export const DENIED_REASON = 'The user denied this call. Do not try it again.';

/** A resumed segment's `ai_chat` chunks start at `segment * CHAT_SEQ_PER_SEGMENT`. */
export const CHAT_SEQ_PER_SEGMENT = 1_000_000;

export interface ResumeRef extends RunScope {
  runId: Id<'run'>;
}

/** Publishes one `ai_chat` chunk of the resumed answer to the run's user. */
export type ResumePublish = (chunk: {
  type: string;
  [field: string]: unknown;
}) => void | Promise<void>;

export type ResumeOutcome =
  | { status: 'skipped'; why: string }
  | { status: 'resumed'; finish: AgentResult['finish']; text: string; pending: ApprovalRequest[] };

interface ResumeStep extends AreaRunStep {
  kind: 'resume';
  key: string;
  claimant: string;
  at: string;
}

/** Claims resume segment `segment` for `claimant`; true when it is (now or already) its own. */
async function claimSegment(
  deps: AiDeps,
  ref: ResumeRef,
  segment: number,
  claimant: string,
): Promise<boolean> {
  const db = deps.database();
  const key = `resume:${segment}`;
  const step: ResumeStep = {
    kind: 'resume',
    key,
    claimant,
    at: new Date(deps.now()).toISOString(),
  };
  await db
    .update(aiRuns)
    .set({ steps: appendSteps([step]), updatedAt: new Date(deps.now()) })
    .where(
      ownRun(
        ref,
        ref.runId,
        eq(aiRuns.state, 'running'),
        sql`not ${aiRuns.steps} @> ${JSON.stringify([{ kind: 'resume', key }])}::jsonb`,
      ),
    );
  const run = await loadRun(db, ref, ref.runId);
  const claim = run ? areaStepsOf<ResumeStep>(run, 'resume').find((s) => s.key === key) : undefined;
  return claim?.claimant === claimant;
}

/**
 * Continues the caller's Ask AI run after every waiting call was decided: runs the approved
 * calls, reports the denied ones, and lets the agent go on (it may wait for approval again).
 * Skips (without a model call) a run that is not `running`, is not waiting on decided calls,
 * or whose segment another claimant took.
 */
export async function resumeAskRun(
  deps: AiDeps,
  ref: ResumeRef,
  options: { claimant: string; publish?: ResumePublish; signal?: AbortSignal },
): Promise<ResumeOutcome> {
  const db = deps.database();
  const now = () => new Date(deps.now());
  const run = await loadRun(db, ref, ref.runId);
  if (!run || run.state !== 'running') return { status: 'skipped', why: 'not_running' };
  const chats = skillStepsOf(run, 'chat');
  if (chats.length === 0) return { status: 'skipped', why: 'not_a_chat' };
  const last = chats.at(-1);
  if (!last || last.finish !== 'approval' || last.pending.length === 0) {
    return { status: 'skipped', why: 'not_waiting' };
  }
  const decided = new Map(stepsOf(run, 'decision').map((d) => [d.callId, d.approve] as const));
  if (last.pending.some((call) => !decided.has(call.approvalId))) {
    return { status: 'skipped', why: 'undecided' };
  }
  const segment = chats.length;
  if (!(await claimSegment(deps, ref, segment, options.claimant))) {
    return { status: 'skipped', why: 'claimed' };
  }

  const ctx = runRequestContext(run, deps.options.deployment ?? 'remote');
  // Every chunk goes through one ordered, coalescing stream (text parts `<run>-r<segment>-t<n>`).
  const out = new ChatTextStream((chunk) => options.publish?.(chunk), `${ref.runId}-r${segment}`);
  let started = false;
  // Each attempt's `start` differs (`attempt`): a retried job sends the segment again from the
  // same first seq, and the client restarts the message instead of dropping it as duplicates.
  const startMessage = {
    type: 'start',
    messageId: `${ref.runId}-r${segment}`,
    messageMetadata: { attempt: randomUUID() },
  };
  const publish = (chunk: { type: string; [field: string]: unknown }) => {
    if (chunk.type === 'start') started = true;
    // Events are best effort (the run row holds the answer): a failed publish stops the
    // segment's later chunks but not the resume.
    return out.chunk(chunk).catch(() => undefined);
  };
  const fail = async (code: string) => {
    await updateSkillRun(db, ref, ref.runId, { state: 'failed', errorCode: code }, now()).catch(
      () => undefined,
    );
    // The segment always opens with `start`, so a client waiting for it sees the error at once.
    if (!started) void publish(startMessage);
    await publish({ type: 'error', errorText: code });
    return { status: 'skipped' as const, why: code };
  };

  // The skill the run was invoked as (Ask AI, or a custom skill with tools, found by its row so a
  // renamed slug still resumes), runnable now: enabled and, if imported, still confirmed.
  const skill = run.skillId
    ? await loadCustomSkillById(db, ref, run.skillId)
    : await loadSkill(db, ref, last.skillKey);
  if (!skill?.enabled) return fail('skill_disabled');
  if (!skill.confirmed) return fail('skill_not_confirmed');
  const settings = await loadAiSettings(db, ref);
  const layers = await promptLayers({ db, ctx: ref, settings, skill });
  const trust = createRunTrust(last.untrusted || !skill.trusted);
  const citations = new CitationRegistry();
  for (const output of skillStepsOf(run, 'output')) {
    citations.restore((output.citations ?? []) as { tag: string; citation: Citation }[]);
  }
  // An automation's skill run keeps its mode: in `suggest` (or a deleted automation) every new
  // call but a read asks.
  let suggestOnly = false;
  if (run.ruleId) {
    const [rule] = await db
      .select({ mode: rules.mode })
      .from(rules)
      .where(organizationScope(ref.organizationId).where(rules, eq(rules.id, run.ruleId)));
    suggestOnly = rule?.mode !== 'auto';
  }
  const agent = await agentTools(deps, {
    ctx,
    runId: ref.runId,
    skill,
    invokedThreadId: last.threadId ?? null,
    trust,
    segment,
    ...(suggestOnly ? { suggestOnly: true } : {}),
  });
  // An ask across workspaces resumes as one: the workspaces read again (memberships, not
  // suspended), the same provider (a source row only while its workspace is still reachable),
  // and its tools routed to each mail's workspace. Never the home's tier models or tools.
  let cross: {
    provider: AskProvider;
    tools: (citations: CitationRegistry) => ReturnType<typeof agent.tools>;
    keys: string[];
  } | null = null;
  if (last.crossWorkspace) {
    const contexts = await reachableWorkspaces(db, ctx);
    const stored = last.crossWorkspace.provider;
    let provider: AskProvider;
    if (stored.kind === 'source') {
      const served = contexts.find((c) => c.organizationId === stored.organizationId);
      if (!served) return fail('cross_workspace_unavailable');
      provider = {
        kind: 'source',
        sourceId: stored.sourceId,
        organizationId: served.organizationId,
      };
    } else {
      provider = { kind: 'own' };
    }
    const picked = crossWorkspaceTools(toolRegistry(deps).pick(skill.config.tools));
    cross = {
      provider,
      keys: picked.map((tool) => tool.key),
      tools: (citations) =>
        crossWorkspaceToolSet({
          deps,
          home: ctx,
          contexts,
          runId: ref.runId,
          tools: picked,
          trust,
          citations,
          segment,
          askSource:
            provider.kind === 'source'
              ? { sourceId: provider.sourceId, organizationId: provider.organizationId }
              : null,
        }),
    };
  }
  const keys = cross ? cross.keys : agent.keys;
  // An approved call whose tool the skill no longer has (edited meanwhile) is not run.
  if (
    last.pending.some(
      (call) => decided.get(call.approvalId) === true && !keys.includes(call.toolName),
    )
  ) {
    return fail('tool_removed');
  }
  const messages = [
    ...last.turns,
    ...last.responseMessages,
    approvalResponse(
      last.pending.map((call) => {
        const approved = decided.get(call.approvalId) === true;
        return {
          approvalId: call.approvalId,
          approved,
          ...(approved ? {} : { reason: DENIED_REASON }),
        };
      }),
    ),
  ];

  void publish(startMessage);
  // The segment's steps are recorded like the first turn's, under their own key prefix (a
  // retried job writes the same keys, which are kept once).
  const recorder = agentStepRecorder(db, ref, ref.runId, now, { prefix: `resume:${segment}` });
  // `ai.run.cancel` (Stop) aborts the continuation through this signal.
  const abort = registerRunAbort(deps, ref.runId, options.signal);
  let result: AgentResult;
  try {
    // The continuation streams like a chat turn: text as it arrives, one part per step.
    result = await aiRuntime(deps).streamAgent(
      {
        organizationId: ref.organizationId,
        userId: ref.userId,
        deployment: ctx.deployment,
        runId: ref.runId,
        kind: 'live',
        signal: abort.signal,
        ...(cross ? { provider: cross.provider } : {}),
      },
      skill.config.tier,
      cross ? cross.tools(citations) : agent.tools(citations),
      messages,
      {
        system: askSystemPrompt(layers, skill, { now: deps.now(), timeZone: settings.timeZone }),
        trust,
        decide: agent.decide,
        untrustedTools: agent.untrustedTools,
        onTextDelta: (delta) => out.delta(delta),
        onStepFinish: async (step) => {
          await recorder.onStepFinish(step);
          // Cancelled from another process: stop before the next step.
          await assertRunActive(deps, ref, ref.runId);
          out.endText();
        },
      },
    );
  } catch (error) {
    await recorder.recordPartial(error).catch(() => undefined);
    return fail(error instanceof AiRuntimeError ? error.code : 'internal');
  } finally {
    abort.release();
  }
  const untrusted = trust.untrusted || result.readUntrusted;
  await updateSkillRun(
    db,
    ref,
    ref.runId,
    {
      steps: [
        {
          kind: 'chat',
          skillKey: skill.key,
          threadId: last.threadId ?? null,
          turns: messages,
          responseMessages: result.responseMessages,
          pending: result.pending.map((p) => ({
            approvalId: p.approvalId,
            toolCallId: p.toolCallId,
            toolName: p.toolName,
            input: p.input,
          })),
          untrusted,
          finish: result.finish,
          ...(cross ? { crossWorkspace: { provider: cross.provider } } : {}),
        },
        { kind: 'output', output: 'text', text: result.text, citations: citations.entries() },
      ],
      providerId: result.providerId,
      model: result.model,
      ...(result.finish === 'approval' ? {} : { state: 'succeeded' as const }),
    },
    now(),
  );
  if (result.finish !== 'approval') {
    // An automation step's skill run: its answer goes where the step delivers it.
    await deliverResumedAnswer(db, run, result.text).catch(() => undefined);
  }
  const found = citationsIn(result.text, citations.citable);
  if (found.length > 0) void publish({ type: 'data-citations', data: found });
  let pending: ApprovalRequest[] = [];
  if (result.finish === 'approval') {
    const waiting = await waitForApproval(
      db,
      ref,
      ref.runId,
      result.pending.map((call) => ({
        callId: call.approvalId,
        toolKey: call.toolName,
        input: call.input,
        ...agent.describeCall(call),
      })),
      now(),
    );
    if (waiting) {
      pending = stepsOf(waiting, 'approval')
        .filter((step) => result.pending.some((p) => p.approvalId === step.callId))
        .map((step) => ({
          runId: ref.runId,
          callId: step.callId,
          toolKey: step.toolKey,
          input: step.input,
          effect: step.effect,
          reason: step.reason,
          expiresAt: step.expiresAt,
          ...(step.preview ? { preview: step.preview } : {}),
        }));
      void publish({ type: 'data-approval', data: pending });
    }
  }
  await publish({ type: 'finish' });
  return { status: 'resumed', finish: result.finish, text: result.text, pending };
}

/** `ai.run.resume`: payload `{ runId, organizationId, userId }`, queued by `ai.run.decide`. */
export function runResumeJob(deps: AiDeps): JobDefinition {
  return {
    interactive: true,
    // A failure inside the agent is recorded on the run; a crash is retried by this same job,
    // which still holds the segment's claim.
    maxAttempts: 3,
    async handle(job: JobContext) {
      const payload = job.job.payload as Partial<ResumeRef>;
      if (!payload.runId || !payload.organizationId || !payload.userId) return;
      const ref: ResumeRef = {
        runId: payload.runId,
        organizationId: payload.organizationId,
        userId: payload.userId,
      };
      const run = await loadRun(job.db, ref, ref.runId);
      // An MCP client's call: it runs once approved (no agent to continue).
      if (run?.initiator === 'mcp') {
        await resumeMcpRun(deps, ref, () => claimSegment(deps, ref, 1, `job:${job.job.id}`));
        return;
      }
      const segment = run ? skillStepsOf(run, 'chat').length : 0;
      let seq = segment * CHAT_SEQ_PER_SEGMENT;
      await resumeAskRun(deps, ref, {
        claimant: `job:${job.job.id}`,
        signal: job.signal,
        publish: (chunk) =>
          job.publish(
            ref.organizationId,
            { type: 'ai_chat', userId: ref.userId, runId: ref.runId, seq: seq++, chunk },
            { userId: ref.userId },
          ),
      });
    },
  };
}
