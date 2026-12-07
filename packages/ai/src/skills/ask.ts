// SPDX-License-Identifier: AGPL-3.0-only

// Ask AI: the chat agent. It reads the invoked thread (when the dock was opened on one) as
// context and answers the conversation through the runtime's bounded agent loop, citing what it
// used with reference tags. A custom skill with tools runs on the same path as the invoked skill
// (`skill`: its prompt, context, tools and "always allow"); an imported one starts untrusted.
//
// Tools and the approval decision are parameters: chat passes the tools built from the tool
// registry for the skill's `config.tools` and the policy's `decide` and `describeCall` (approval
// policy, untrusted floors, the invoked skill's "always allow"; see ../policy/). Without them
// Ask AI runs with the read-only context and no tools.
//
// The run row holds what a resume needs (the `chat` step): the fitted conversation as the model
// saw it, its response messages, the pending calls with their inputs, the invoked thread and the
// run's trust. A run waiting for approval resumes from that (../policy/resume.ts), never from
// history the client sends again. A retried run that already stored its answer returns it
// without asking the model again.
import { AI_LIMITS, type Citation } from '@cophrase/contracts';
import { waitForApproval, type PendingCall } from '../runs/approvals.ts';
import { agentStepRecorder, loadRun, RunInactiveError } from '../runs/lifecycle.ts';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { ModelMessage, ToolSet } from 'ai';
import type { AiDeps } from '../contribution.ts';
import {
  createRunTrust,
  estimateTokens,
  fitChatHistory,
  UNTRUSTED_NOTICE,
  type RunTrust,
} from '../runtime/budget.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import {
  aiRuntime,
  type AgentPendingCall,
  type AgentPolicy,
  type AgentResult,
  type AgentStep,
  type AiCallContext,
} from '../runtime/runtime.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import {
  CitationRegistry,
  citationsIn,
  loadContext,
  type LoadedContext,
  type SkillInvocation,
} from './context.ts';
import type { ResolvedSkill } from './registry.ts';
import { promptLayerSet } from './layers/index.ts';
import { runnableSkill, trustFor } from './run.ts';
import { skillStepsOf, startSkillRun, updateSkillRun } from './steps.ts';
import { skillServices } from './services.ts';

/** Room kept for the model's tool definitions and the reply framing. */
const HISTORY_MARGIN_TOKENS = 2_000;

export interface AskInput {
  /** The conversation (user and assistant turns), newest last; the last one is the user's. */
  messages: ModelMessage[];
  threadId?: Id<'thr'>;
  /**
   * The invoked skill, already checked runnable for its surface (`assertRunnable`). Default:
   * Ask AI, checked for chat.
   */
  skill?: ResolvedSkill;
  /** What the skill's context loaders read. Default: the thread, when given. */
  invocation?: SkillInvocation;
  /** An automation step: the run's initiator is `automation:<ruleId>`. */
  ruleId?: Id<'rul'>;
  /**
   * The registry's tools for this skill (`agentTools` in ../policy/). A function receives the
   * run's citation registry, so a tool returning mail or events can tag its results
   * (`citations.tag(...)`) and the model's citations of them resolve. Default: none.
   */
  tools?: ToolSet | ((citations: CitationRegistry) => ToolSet);
  /** The approval policy and untrusted floors. Default: the runtime's (run every call). */
  decide?: AgentPolicy['decide'];
  /**
   * The effect and reason of a call `decide` asked about, as the dock shows them. Default
   * `write` and `policy`.
   */
  describeCall?: (
    call: AgentPendingCall,
  ) => Pick<PendingCall, 'effect' | 'reason' | 'preview' | 'toolCallId'>;
  /** Tools whose output is mail or external content (marks the run untrusted when run). */
  untrustedTools?: readonly string[];
  /**
   * Earlier turns came from the model, which may have read mail: treat the run as untrusted
   * from the start (chat does when the history has assistant turns).
   */
  historyUntrusted?: boolean;
  runId?: Id<'run'>;
  trust?: RunTrust;
  signal?: AbortSignal;
  onStepFinish?: (step: AgentStep) => void | Promise<void>;
  /**
   * Streams the answer: each piece of the model's text as it arrives, before its step's
   * `onStepFinish` (`streamAgent`). The run stores the full answer only once the loop ended;
   * text of a step that failed was delivered but is never stored.
   */
  onTextDelta?: (delta: string, step: number) => void | Promise<void>;
  notifyChanges?: AiCallContext['notifyChanges'];
  /** An ask across workspaces: the only provider the answer may use (`AiCallContext.provider`). */
  provider?: AiCallContext['provider'];
}

export interface AskResult {
  runId: Id<'run'>;
  result: AgentResult;
  citations: Citation[];
  context: LoadedContext;
  untrusted: boolean;
  /** Oldest turns dropped to fit the request. */
  droppedTurns: number;
  /** A retried run answered from its stored output (no model call). */
  resumed: boolean;
}

function messageTokens(message: ModelMessage): number {
  const content = message.content;
  if (typeof content === 'string') return estimateTokens(content) + 4;
  return estimateTokens(JSON.stringify(content)) + 4;
}

/**
 * Ask AI's system prompt: the untrusted-data notice, the prompt layers (`layers/`, in their fixed
 * order), the skill prompt.
 */
export function askSystemPrompt(
  layers: readonly string[],
  skill: { prompt: string },
  clock?: { now: number; timeZone: string },
): string {
  // The clock goes last, so the stable part stays a cacheable prefix.
  return [UNTRUSTED_NOTICE, ...layers, skill.prompt, ...(clock ? [clockLine(clock)] : [])].join(
    '\n\n',
  );
}

/**
 * The current time in the user's zone, so answers give times there (tool results carry UTC
 * instants) and "today" or "tomorrow" mean the user's day.
 */
export function clockLine({ now, timeZone }: { now: number; timeZone: string }): string {
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(now);
  const name = zoneName(now, timeZone);
  // An IANA ID names a city ("America/Cambridge_Bay"), which a model repeats as "Cambridge Bay
  // time": it gets the zone's own name to use instead.
  return `It is now ${local} in the user's time zone, ${name} (${timeZone}). Give dates and times in that zone unless the user asks for another. When you name the zone, call it ${name}, not by the city in its ID.`;
}

/** The zone's name at `now` ("Mountain Standard Time"), or its ID when it has none. */
export function zoneName(now: number, timeZone: string): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'long' })
      .formatToParts(now)
      .find((p) => p.type === 'timeZoneName');
    return part?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

export async function askAi(
  deps: AiDeps,
  ctx: RequestContext,
  input: AskInput,
): Promise<AskResult> {
  const db = deps.database();
  const services = skillServices(deps);
  const now = () => new Date(deps.now());
  const skill = input.skill ?? (await runnableSkill(deps, ctx, 'ask', 'chat'));
  const settings = await loadAiSettings(db, ctx);
  const trust = trustFor(skill, input.trust ?? createRunTrust());
  if (input.historyUntrusted) trust.markUntrusted();
  const citations = new CitationRegistry();
  const context = await loadContext({
    db,
    ctx,
    specs: skill.config.context,
    invocation: input.invocation ?? (input.threadId ? { threadId: input.threadId } : {}),
    trust,
    now: deps.now(),
    timeZone: settings.timeZone,
    citations,
    ...(services.calendar ? { calendar: services.calendar } : {}),
  });

  const layerSet = await promptLayerSet({ db, ctx, settings, skill });
  const run = await startSkillRun(
    db,
    ctx,
    {
      initiator: input.ruleId ? `automation:${input.ruleId}` : 'user',
      skill,
      tier: skill.config.tier,
      layers: layerSet.keys,
      ...(input.runId ? { id: input.runId } : {}),
    },
    now(),
  );
  const runId = run.id;
  const storedChat = skillStepsOf(run, 'chat')[0];
  const storedOutput = skillStepsOf(run, 'output')[0];
  if (storedChat && storedOutput) {
    if (storedChat.untrusted) trust.markUntrusted();
    citations.restore((storedOutput.citations ?? []) as { tag: string; citation: Citation }[]);
    const result: AgentResult = {
      text: storedOutput.text,
      steps: [],
      responseMessages: storedChat.responseMessages,
      pending: storedChat.pending.map((p) => ({
        approvalId: p.approvalId,
        toolCallId: p.toolCallId,
        toolName: p.toolName,
        input: p.input,
      })),
      readUntrusted: storedChat.untrusted,
      finish: storedChat.finish,
      providerId: run.providerId!,
      model: run.model ?? '',
    };
    return {
      runId,
      result,
      citations: citationsIn(result.text, citations.citable),
      context,
      untrusted: trust.untrusted,
      droppedTurns: 0,
      resumed: true,
    };
  }

  const system = askSystemPrompt(layerSet.texts, skill, {
    now: deps.now(),
    timeZone: settings.timeZone,
  });
  const contextText = [...context.blocks, ...context.notes.map((n) => `Note: ${n}`)].join('\n\n');
  const contextMessages: ModelMessage[] = contextText
    ? [{ role: 'user', content: `Context for this conversation:\n\n${contextText}` }]
    : [];
  const budget =
    AI_LIMITS.skillRequestTokens -
    estimateTokens(system) -
    estimateTokens(contextText) -
    HISTORY_MARGIN_TOKENS;
  const history = fitChatHistory(input.messages, Math.max(0, budget), messageTokens);
  const turns = [...contextMessages, ...history.turns];

  if (skillStepsOf(run, 'context').length === 0) {
    await updateSkillRun(
      db,
      ctx,
      runId,
      {
        steps: [{ kind: 'context', untrusted: trust.untrusted, notes: context.notes }],
        inputRefs: context.refs,
      },
      now(),
    );
  }

  const tools = typeof input.tools === 'function' ? input.tools(citations) : (input.tools ?? {});
  // Every finished step (its tool calls and results, run or asked) is recorded on the run as it
  // ends, and a failed loop's completed steps after it: the run detail and Activity list every
  // call the model made.
  const recorder = agentStepRecorder(db, ctx, runId, now);
  let result: AgentResult;
  try {
    const runtime = aiRuntime(deps);
    const callCtx: AiCallContext = {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      deployment: ctx.deployment,
      runId,
      kind: 'live',
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
    };
    const policy: AgentPolicy = {
      system,
      trust,
      ...(input.decide ? { decide: input.decide } : {}),
      ...(input.untrustedTools ? { untrustedTools: input.untrustedTools } : {}),
      onStepFinish: async (step) => {
        await recorder.onStepFinish(step);
        await input.onStepFinish?.(step);
      },
    };
    result = input.onTextDelta
      ? await runtime.streamAgent(callCtx, skill.config.tier, tools, turns, {
          ...policy,
          onTextDelta: input.onTextDelta,
        })
      : await runtime.agent(callCtx, skill.config.tier, tools, turns, policy);
  } catch (error) {
    await recorder.recordPartial(error).catch(() => undefined);
    await updateSkillRun(
      db,
      ctx,
      runId,
      { state: 'failed', errorCode: error instanceof AiRuntimeError ? error.code : 'internal' },
      now(),
    );
    throw error;
  }
  const untrusted = trust.untrusted || result.readUntrusted;
  await updateSkillRun(
    db,
    ctx,
    runId,
    {
      steps: [
        {
          kind: 'chat',
          skillKey: skill.key,
          threadId: input.threadId ?? null,
          turns,
          responseMessages: result.responseMessages,
          pending: result.pending.map((p) => ({
            approvalId: p.approvalId,
            toolCallId: p.toolCallId,
            toolName: p.toolName,
            input: p.input,
          })),
          untrusted,
          finish: result.finish,
          ...(input.provider ? { crossWorkspace: { provider: input.provider } } : {}),
        },
        { kind: 'output', output: 'text', text: result.text, citations: citations.entries() },
      ],
      providerId: result.providerId,
      model: result.model,
      ...(result.finish === 'approval' ? {} : { state: 'succeeded' as const }),
    },
    now(),
  );
  if (result.finish === 'approval') {
    // The waiting calls go to the approvals library (the dock lists and decides them there);
    // the `chat` step keeps what resuming the agent needs. The call id is the SDK's approval id.
    const waiting = await waitForApproval(
      db,
      ctx,
      runId,
      result.pending.map((call) => ({
        callId: call.approvalId,
        toolKey: call.toolName,
        input: call.input,
        toolCallId: call.toolCallId,
        ...(input.describeCall?.(call) ?? { effect: 'write' as const, reason: 'policy' as const }),
      })),
      now(),
    );
    if (!waiting) {
      const current = await loadRun(db, ctx, runId);
      throw new RunInactiveError(runId, current?.state ?? null);
    }
  }
  return {
    runId,
    result,
    citations: citationsIn(result.text, citations.citable),
    context,
    untrusted,
    droppedTurns: history.dropped,
    resumed: false,
  };
}
