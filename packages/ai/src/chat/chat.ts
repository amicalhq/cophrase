// SPDX-License-Identifier: AGPL-3.0-only

// The chat endpoint's server logic (`POST /v1/ai/chat`): validate the request, return a run id
// at once, then answer in the background, publishing the answer as `ai_chat` server events
// addressed to the caller only (`seq` from 0, AI SDK UI message chunks, ending with `finish` or
// `error`). A slash command (`skillKey`) runs that skill: a built-in, or one of the caller's
// custom skills with surface `chat`, or with the request's `surface` when the thread, composer or
// palette runs it (built-ins resolve first); otherwise Ask AI answers. A custom
// skill with tools answers on Ask AI's agent path as the invoked skill (its tools, "always allow"
// and policy); a tool-less one runs through `runSkill`. `json` answers arrive as a code block and
// a `data-json` chunk, `actions` answers as a short summary and a `data-actions` chunk.
//
// The client's conversation is untrusted input: only user and assistant text parts are kept
// (no system turns, tool calls, tool results or approval responses can be injected), and a
// history with assistant turns marks the run untrusted, since those turns may carry mail the
// model read earlier.
//
// The route (`chatRoutes`) publishes through `ModuleApi.publish` with the caller as recipient;
// the server delivers user-addressed events over SSE (remote) and the events port (direct).
// Ask AI streams: the model's text arrives as it is generated (`streamAgent`) and leaves as
// coalesced `text-delta` chunks (stream.ts), one text part per model step. Slash commands answer
// with their whole text in one part.
import type { AiChatResponse } from '@cophrase/contracts';
import {
  AiChatRequest,
  BuiltInSkillKey,
  type Citation,
  type ServerEvent,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import {
  badRequestFromZod,
  ServerError,
  type ModuleApi,
  type RequestContext,
} from '@cophrase/server';
import type { ModelMessage, ToolSet } from 'ai';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { createRunTrust } from '../runtime/budget.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import type { AgentPolicy, AgentStep } from '../runtime/runtime.ts';
import { askAi } from '../skills/ask.ts';
import { runnableSkill, runSkill, type RunSkillInput } from '../skills/run.ts';
import type { ResolvedSkill } from '../skills/registry.ts';
import type { SkillActionResult } from '../automations/steps/actions.ts';
import { assertRunActive, registerRunAbort } from '../runs/abort.ts';
import { recordFailedRun } from '../runs/lifecycle.ts';
import { listPendingApprovals } from '../runs/approvals.ts';
import { agentTools } from '../policy/agent.ts';
import { loadSkill } from '../skills/overrides.ts';
import { recordTimeZone } from '../runtime/settings.ts';
import { SEND_DRAFT_TOOL } from '../tools/mail.ts';
import { ChatTextStream } from './stream.ts';
import { finishRunLog, noteRunFirstChunk, startRunLog, type RunLogLine } from '../runs/call-log.ts';
import { askAcrossWorkspaces, withoutCrossAnswers } from '../cross-workspace/ask.ts';
import { crossAskHome } from '../cross-workspace/retrieval.ts';

export type AiChatEvent = Extract<ServerEvent, { type: 'ai_chat' }>;
export type AiChatChunk = AiChatEvent['chunk'];

/** Delivers server events (`ModuleApi.publish`; `ai_chat` goes to its `userId` only). */
export interface ChatPublisher {
  publish(
    organizationId: Id<'org'>,
    event: AiChatEvent,
    options: { userId: Id<'usr'> },
  ): void | Promise<void>;
}

export interface ChatOptions {
  publisher: ChatPublisher;
  /**
   * Replaces Ask AI's tools and policy (tests). Default: the registry's tools for the skill and
   * the approval policy (`agentTools`).
   */
  tools?: ToolSet;
  /** Replaces the approval decision for model-chosen calls (tests). */
  decide?: AgentPolicy['decide'];
  untrustedTools?: readonly string[];
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /**
   * An ask across the user's mail: Ask AI without a thread reads every workspace the user can
   * reach (cross-workspace/ask.ts; one workspace: an ordinary ask); with no provider for it the
   * turn fails with `no_provider` and reads nothing.
   */
  acrossWorkspaces?: boolean;
  /**
   * Told once per turn when its last chunk was published: how long it took, its model calls
   * (model and ms each) and how it ended. Timings and codes only, never content.
   */
  onRunLog?: (line: ChatRunLogLine) => void;
}

/** One chat turn's log line (`onRunLog`). */
export interface ChatRunLogLine extends RunLogLine {
  skillKey: string;
  scope: 'all_mail' | null;
  /** `finish`, or the `error` chunk's code. */
  outcome: string;
}

export interface ChatStart {
  runId: Id<'run'>;
  /** Settles when the last event was published (never rejects). */
  done: Promise<void>;
}

/** Longest text kept from one message part of the client's conversation. */
export const MAX_CHAT_PART_CHARS = 20_000;

/**
 * The client's UI messages as model messages: user and assistant text only. Throws when no user
 * message ends the conversation.
 */
export function chatModelMessages(messages: readonly unknown[]): {
  messages: ModelMessage[];
  hasAssistantTurns: boolean;
} {
  const out: ModelMessage[] = [];
  let hasAssistantTurns = false;
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const message = raw as { role?: unknown; parts?: unknown; content?: unknown };
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const parts = Array.isArray(message.parts)
      ? message.parts
      : typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : [];
    const text = parts
      .filter(
        (part): part is { type: 'text'; text: string } =>
          !!part &&
          typeof part === 'object' &&
          (part as { type?: unknown }).type === 'text' &&
          typeof (part as { text?: unknown }).text === 'string',
      )
      .map((part) => part.text.slice(0, MAX_CHAT_PART_CHARS))
      .join('\n')
      .trim();
    if (!text) continue;
    if (message.role === 'assistant') hasAssistantTurns = true;
    out.push({ role: message.role, content: text });
  }
  if (out.at(-1)?.role !== 'user') {
    throw new ServerError('bad_request', 'The conversation must end with a user message');
  }
  return { messages: out, hasAssistantTurns };
}

/**
 * Drafts a step tried to send that only the user can send (`send_draft` refused
 * `needs_manual_send`: rich HTML or too long to show), by draft id.
 */
export function manualSends(step: AgentStep): string[] {
  const out: string[] = [];
  for (const result of step.toolResults) {
    if (result.toolName !== SEND_DRAFT_TOOL) continue;
    const output = result.output as { code?: unknown; value?: { code?: unknown } } | null;
    const code = output?.code ?? output?.value?.code;
    if (code !== 'needs_manual_send') continue;
    const call = step.toolCalls.find((c) => c.toolCallId === result.toolCallId);
    const draftId = (call?.input as { draftId?: unknown } | undefined)?.draftId;
    if (typeof draftId === 'string' && /^drf_[0-9a-z]{26}$/.test(draftId)) out.push(draftId);
  }
  return out;
}

class ChatStream {
  private seq = 0;
  private readonly publisher: ChatPublisher;
  private readonly ctx: RequestContext;
  private readonly out: ChatTextStream;
  readonly runId: Id<'run'>;

  constructor(publisher: ChatPublisher, ctx: RequestContext, runId: Id<'run'>) {
    this.publisher = publisher;
    this.ctx = ctx;
    this.runId = runId;
    this.out = new ChatTextStream((chunk) => this.publish(chunk), runId);
  }

  private async publish(chunk: AiChatChunk): Promise<void> {
    noteRunFirstChunk(this.runId, Date.now());
    await this.publisher.publish(
      this.ctx.organizationId,
      { type: 'ai_chat', userId: this.ctx.userId, runId: this.runId, seq: this.seq++, chunk },
      { userId: this.ctx.userId },
    );
  }

  /** Sends a chunk after everything before it (ending the open text part first). */
  send(chunk: AiChatChunk): Promise<void> {
    return this.out.chunk(chunk);
  }

  /** Model text as it arrives (coalesced). */
  delta(text: string): void {
    this.out.delta(text);
  }

  /** Ends the open text part (a model step finished). */
  endText(): Promise<void> {
    this.out.endText();
    return this.out.idle();
  }

  /** A whole answer as one text part. */
  text(text: string): Promise<void> {
    this.out.text(text);
    return this.out.idle();
  }

  async citations(citations: Citation[]): Promise<void> {
    if (citations.length > 0) await this.send({ type: 'data-citations', data: citations });
  }
}

function slashInput(skillKey: string, request: AiChatRequest, lastUserText: string): RunSkillInput {
  const invocation = request.threadId ? { threadId: request.threadId } : {};
  switch (skillKey) {
    case 'rewrite':
      // `/rewrite <text>`: the message is the text to rewrite.
      return {
        skillKey,
        surface: 'chat',
        invocation: { selection: lastUserText },
        settings: request.rewrite ?? { preset: 'clearer' },
      };
    case 'brief':
      // From chat: the last 24 hours and today's calendar, shown in the chat only.
      return { skillKey, surface: 'chat', invocation: { lastSucceededRunStartedAt: null } };
    default:
      return { skillKey, surface: 'chat', invocation };
  }
}

/**
 * A custom skill run through the chat endpoint (a slash command, or the thread, composer or
 * palette surface): the thread, and the message as its selection if it reads one.
 */
function customSlashInput(
  skill: ResolvedSkill,
  request: AiChatRequest,
  lastUserText: string,
): RunSkillInput {
  return {
    skillKey: skill.key,
    surface: request.surface ?? 'chat',
    invocation: {
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(skill.config.context.some((spec) => spec.kind === 'selection')
        ? { selection: lastUserText }
        : {}),
    },
  };
}

/** One line per action of an `actions` answer, for the chat. */
function actionsSummary(results: readonly SkillActionResult[]): string {
  if (results.length === 0) return 'No actions.';
  const what = {
    ran: 'done',
    proposed: 'suggested, waiting for you',
    refused: 'not done',
    failed: 'failed',
  } as const;
  return results.map((r) => `- ${r.kind}: ${what[r.outcome]} (${r.why})`).join('\n');
}

/**
 * The code a failed turn reports: a refusal's reason code when it names one (a `forbidden` with
 * `skill_not_confirmed`, as a resumed turn reports it), else the error's code.
 */
function errorCode(error: unknown): string {
  if (error instanceof AiRuntimeError) return error.code;
  if (error instanceof ServerError) {
    const reason = error.details?.code;
    return typeof reason === 'string' && /^[a-z][a-z_]{0,63}$/.test(reason) ? reason : error.code;
  }
  return 'internal';
}

async function answer(
  deps: AiDeps,
  ctx: RequestContext,
  request: AiChatRequest,
  conversation: { messages: ModelMessage[]; hasAssistantTurns: boolean },
  options: ChatOptions,
  stream: ChatStream,
): Promise<void> {
  const trust = createRunTrust(conversation.hasAssistantTurns);
  const common = {
    runId: stream.runId,
    trust,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.notifyChanges ? { notifyChanges: options.notifyChanges } : {}),
  };
  await stream.send({ type: 'start', messageId: stream.runId });
  const last = conversation.messages.at(-1)!.content as string;
  const builtIn = request.skillKey ? BuiltInSkillKey.safeParse(request.skillKey) : null;
  // A custom skill: the caller's own, confirmed (imported), enabled, listing the surface it was
  // run from (`chat` for a slash command in the dock).
  const custom =
    request.skillKey && !builtIn?.success
      ? await runnableSkill(deps, ctx, request.skillKey, request.surface ?? 'chat')
      : null;
  if (
    request.skillKey &&
    request.skillKey !== 'ask' &&
    (builtIn?.success || custom?.config.tools === 'none')
  ) {
    const result = await runSkill(deps, ctx, {
      ...(custom
        ? customSlashInput(custom, request, last)
        : slashInput(request.skillKey, request, last)),
      ...common,
    });
    if (result.output === 'json') {
      await stream.text(`\`\`\`json\n${JSON.stringify(result.json, null, 2)}\n\`\`\``);
      await stream.send({ type: 'data-json', data: result.json });
    } else if (result.output === 'actions') {
      await stream.text(actionsSummary(result.actions ?? []));
      await stream.send({ type: 'data-actions', data: result.actions ?? [] });
    } else {
      await stream.text(result.text);
    }
    await stream.citations(result.citations);
    if (result.draft)
      await stream.send({ type: 'data-draft', data: { draftId: result.draft.draftId } });
  } else if (
    options.acrossWorkspaces &&
    (!request.skillKey || request.skillKey === 'ask') &&
    !request.threadId
  ) {
    const outcome = await askAcrossWorkspaces(deps, ctx, {
      messages: conversation.messages,
      historyUntrusted: conversation.hasAssistantTurns,
      runId: stream.runId,
      trust,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.notifyChanges ? { notifyChanges: options.notifyChanges } : {}),
      ...(options.decide ? { decide: options.decide } : {}),
      onTextDelta: (delta) => stream.delta(delta),
      onStepFinish: async () => {
        await stream.endText();
        await assertRunActive(deps, ctx, stream.runId);
      },
    });
    if (outcome.status === 'unavailable') {
      throw new ServerError('capability_unavailable', 'AI is not available for this ask', {
        code: outcome.reason,
      });
    }
    if (outcome.ask.resumed) await stream.text(outcome.ask.result.text);
    await stream.citations(outcome.ask.citations);
    if (outcome.ask.result.finish === 'approval') {
      const waiting = await listPendingApprovals(deps.database(), ctx, new Date(deps.now()));
      await stream.send({
        type: 'data-approval',
        data: waiting.filter((approval) => approval.runId === stream.runId),
      });
    }
  } else {
    // The registry's tools for the skill the user invoked (Ask AI, or a custom skill with tools)
    // under the approval policy, unless the caller replaced them.
    const skill =
      options.tools || options.decide
        ? undefined
        : (custom ?? (await loadSkill(deps.database(), ctx, 'ask')));
    const agent = skill
      ? await agentTools(deps, {
          ctx,
          runId: stream.runId,
          skill,
          invokedThreadId: request.threadId ?? null,
          trust,
          segment: 0,
        })
      : null;
    const result = await askAi(deps, ctx, {
      ...(custom ? { skill: custom } : {}),
      // Answers of asks across workspaces never reach a turn that is not one.
      messages: await withoutCrossAnswers(deps, ctx, conversation.messages),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(options.tools ? { tools: options.tools } : agent ? { tools: agent.tools } : {}),
      ...(options.decide ? { decide: options.decide } : agent ? { decide: agent.decide } : {}),
      ...(agent ? { describeCall: agent.describeCall } : {}),
      ...(options.untrustedTools
        ? { untrustedTools: options.untrustedTools }
        : agent
          ? { untrustedTools: agent.untrustedTools }
          : {}),
      historyUntrusted: conversation.hasAssistantTurns,
      ...common,
      // The model's text streams as it arrives; each step's text part ends with the step,
      // followed by any draft only the user can send (the dock points to the composer).
      onTextDelta: (delta) => stream.delta(delta),
      onStepFinish: async (step) => {
        await stream.endText();
        // Cancelled from another process: stop before the next step.
        await assertRunActive(deps, ctx, stream.runId);
        for (const draftId of manualSends(step)) {
          await stream.send({ type: 'data-manual-send', data: { draftId } });
        }
      },
    });
    // A run that already stored its answer streams nothing: send the stored text.
    if (result.resumed) await stream.text(result.result.text);
    await stream.citations(result.citations);
    if (result.result.finish === 'approval') {
      // Approval cards show each waiting call exactly as it would run (the stored request).
      const waiting = await listPendingApprovals(deps.database(), ctx, new Date(deps.now()));
      await stream.send({
        type: 'data-approval',
        data: waiting.filter((approval) => approval.runId === stream.runId),
      });
    }
  }
  await stream.send({ type: 'finish' });
}

/**
 * Starts a chat turn: checks the request, returns its run id at once, and answers in the
 * background through `options.publisher`. Failures after the start arrive as an `error` chunk
 * carrying only a code (never mail or prompt content).
 */
export function startChat(
  deps: AiDeps,
  ctx: RequestContext,
  body: unknown,
  options: ChatOptions,
): ChatStart {
  const parsed = AiChatRequest.safeParse(body);
  if (!parsed.success) throw badRequestFromZod(parsed.error, 'Invalid chat request');
  const request = parsed.data;
  const conversation = chatModelMessages(request.messages);
  const runId = newId('run');
  startRunLog(runId, Date.now());
  let outcome = 'finish';
  const stream = new ChatStream(options.publisher, ctx, runId);
  // `ai.run.cancel` (Stop) aborts the model call through this signal.
  const abort = registerRunAbort(deps, runId, options.signal);
  const turn = { ...options, signal: abort.signal };
  const done = answer(deps, ctx, request, conversation, turn, stream)
    .catch(async (error) => {
      const code = errorCode(error);
      outcome = code;
      try {
        // The returned run id always names a run row, even when the turn failed before the run
        // started (a skill turned off, no thread): a failed row with the code only.
        await recordFailedRun(
          deps.database(),
          ctx,
          {
            id: runId,
            skillKey: request.skillKey ?? 'ask',
            errorCode: code,
          },
          new Date(deps.now()),
        );
      } catch {
        // Recording failed too; the error chunk still reaches the client.
      }
      try {
        await stream.send({ type: 'error', errorText: code });
      } catch {
        // The publisher failed too; nothing else can reach the client.
      }
    })
    .finally(() => {
      abort.release();
      const line = finishRunLog(runId, Date.now());
      if (line && options.onRunLog) {
        try {
          options.onRunLog({
            ...line,
            skillKey: request.skillKey ?? 'ask',
            scope: options.acrossWorkspaces ? 'all_mail' : null,
            outcome,
          });
        } catch {
          // A log line never fails a turn.
        }
      }
    });
  return { runId, done };
}

/** `POST /v1/ai/chat`: answers `AiChatResponse` at once; the turn streams as `ai_chat` events. */
export function chatRoutes(deps: AiDeps) {
  return (api: ModuleApi) => {
    const publisher: ChatPublisher = {
      publish: (organizationId, event, options) =>
        api.publish(organizationId, event, { userId: options.userId }),
    };
    api.fastify.post(
      '/v1/ai/chat',
      { config: { apiScope: 'person' } },
      async (request): Promise<z.infer<typeof AiChatResponse>> => {
        const peek = AiChatRequest.safeParse(request.body).data;
        // "All my mail" runs in the person's home whatever workspace the request names (its run
        // and history live there, and its own key is the home's).
        const ctx =
          peek?.scope === 'all_mail'
            ? await crossAskHome(deps.database(), api.context(request))
            : api.context(request);
        // An unknown slash command answers 404 at once (other refusals arrive as an error chunk).
        const skillKey = peek?.skillKey;
        if (skillKey && !(await loadSkill(deps.database(), ctx, skillKey))) {
          throw new ServerError('not_found', 'No such skill', { skillKey });
        }
        // Rows a turn writes (proposals and notices of an `actions` skill) reach clients at once.
        const events = api.fastify.cophrase.events;
        // The device's zone becomes the person's when they have none, before this turn reads it.
        try {
          const seq = await recordTimeZone(deps.database(), ctx, peek?.timeZone);
          if (seq) events.notifyChanges(ctx.organizationId, seq);
        } catch (error) {
          request.log.warn({ err: error }, 'could not record the device time zone');
        }
        const { runId } = startChat(deps, ctx, request.body, {
          publisher,
          notifyChanges: (organizationId, seq) => events.notifyChanges(organizationId, seq),
          // "All my mail": an ask across every workspace the person can reach.
          acrossWorkspaces: peek?.scope === 'all_mail',
          // One line per turn: how long it took on the server and each model call's time.
          onRunLog: (line) => request.log.info({ aiRun: line }, 'ai run'),
        });
        return { runId };
      },
    );
  };
}
