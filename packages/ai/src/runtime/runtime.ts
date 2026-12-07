// SPDX-License-Identifier: AGPL-3.0-only

// The model call runtime: `structured`, `text`, `agent` and `classify`. Every call, in order:
//
// 1. Size: the request's estimated input tokens against its cap (classify 8,000, after shrinking;
//    skill, chat and each agent step 32,000). Over the cap: refused, no call made.
// 2. Gate: AI configured (adapters, a `fast` tier, data sharing acknowledged); not paused (an
//    expired ceiling pause clears itself, see paused.ts); for `live` and `preview` calls the
//    user's local-day `ai_usage` sums plus this request stay within the daily token ceiling and,
//    for classify, the daily labeling-call ceiling, checked and reserved atomically per user
//    (usage.ts). Passing a ceiling pauses AI until local midnight.
// 3. Models: the tier's model, then the fallback order, moving on only after `unreachable`,
//    5xx or 429; a 400 stops, an auth failure stops and pauses AI (`provider_auth`); when every
//    model tried was unreachable AI pauses (`provider_unreachable`); a mix of unreachable and
//    rate-limited or failing models does not pause. The SDK's own retries are off.
// 4. Usage: every vendor call (each attempt, each agent step) writes one `ai_usage` row with the
//    requested tier and the call's kind, success or failure.
// 5. Provider sources (provider-sources.ts): a source's row runs on its model for the tier and
//    its adapter, and before every vendor call through it the source may refuse (`admit`). A
//    refused first call moves on to the next model like a skipped one; when nothing else
//    answers, AI pauses for the user with the source's reason until it said it may admit again.
//    A reason outside the built-in ones does not stop calls here: members' own providers keep
//    running and each call through a source is refused at it; it lifts once no available source
//    refuses (paused.ts). Background work that defers on any pause (scheduler/job.ts,
//    scheduler/events.ts, pipeline/drain.ts) waits for it like any other reason. After
//    every vendor call through it the source is told of it (`recordCall`, in the transaction
//    that writes the usage row). The model a caller is told of is the source's `modelLabel`,
//    never the vendor model (kept only in `ai_usage`). A vendor failure on the source's endpoint
//    pauses nobody: the next model is tried, and with none left the call fails
//    `source_unavailable` (the cause goes to the source's `failed`).
//
// `streamAgent` is `agent` with the model's text delivered as it arrives (`onTextDelta`). Same
// tools, policy, trust, step and token caps and usage rows; fallback only while the attempt has
// emitted no text and run no tool (once text reached the caller another model would contradict
// it, so a failure then fails the call like a failure after tools).
//
// Calls run outside any open transaction (PGlite has one connection): they write usage, state
// and provider health in their own short transactions.
import { organizationScope } from '@cophrase/db';
import {
  AI_LIMITS,
  ClassifyRequest,
  isBuiltInAiPauseReason,
  type AiPauseReason,
  type Deployment,
  type ProviderTestResult,
  type ModelRef,
  type ModelTier,
} from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  generateText,
  jsonSchema,
  NoObjectGeneratedError,
  Output,
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { ClassifyAdapter, ResolvedProvider } from '../adapters.ts';
import type { AiDeps } from '../contribution.ts';
import {
  usableProvider,
  usableProviders,
  resolveProvider,
  setProviderStatus,
  type ProviderRow,
} from '../providers/repository.ts';
import { and, inArray } from 'drizzle-orm';
import { aiProviders, type UsageKind, type UsageTier } from '../schema.ts';
import {
  classifyRequestTokens,
  createRunTrust,
  type RunTrust,
  estimateTokens,
  fitClassifyRequest,
} from './budget.ts';
import {
  CLASSIFY_SYSTEM,
  classifyPrompt,
  parseClassifyAnswers,
  type ClassifyLabelResult,
} from './classify.ts';
import {
  AiRuntimeError,
  FALLBACK_KINDS,
  safeCause,
  vendorErrorKind,
  type AgentStep,
  type AgentToolCall,
  type AiErrorCode,
  type VendorErrorKind,
} from './errors.ts';
import { strictOutput } from './strict-schema.ts';
import { effectiveAiState } from './paused.ts';
import { localDay, loadAiSettings, tierCandidates, type UserAiSettings } from './settings.ts';
import { pauseAi } from './state.ts';
import { fillReservation, recordUsage, releaseReservation, reserveUsage } from './usage.ts';
import {
  admitThrough,
  sourceProviderId,
  type ProviderSource,
  type SourceCall,
} from '../provider-sources.ts';
import { noteRunModelCall } from '../runs/call-log.ts';

export type { AgentPartial, AgentStep, AgentToolCall } from './errors.ts';

export interface AiCallContext {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  /** Requests carry it; jobs fall back to the module option (default `remote`). */
  deployment?: Deployment;
  /** The run the call belongs to (recorded on `ai_usage`). */
  runId?: Id<'run'> | null;
  /** Default `live`. `backfill` is exempt from the daily ceilings (not from the request caps). */
  kind?: UsageKind;
  signal?: AbortSignal;
  /** Signals clients after the runtime appended changes (pause, provider health). */
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /**
   * An ask across workspaces (cross-workspace/ask.ts): the only providers the call may use,
   * never a workspace's own provider.
   * - `source`: the row of provider source `sourceId` in `organizationId`, admitted there and
   *   reported to the source with that workspace (`SourceCall.sourceOrganizationId`); a refusal
   *   pauses nobody.
   * - `own`: the user's own providers among their tier models in the call's workspace.
   */
  provider?: AskProvider;
}

/** The provider of an ask across workspaces (see `AiCallContext.provider`). */
export type AskProvider =
  { kind: 'source'; sourceId: string; organizationId: ScopeOrganizationId } | { kind: 'own' };

/** The workspace whose provider rows serve a call (another one for an ask across workspaces). */
function sourceOrganization(ctx: AiCallContext): ScopeOrganizationId {
  return ctx.provider?.kind === 'source' ? ctx.provider.organizationId : ctx.organizationId;
}

/** A prompt: one user text, or a conversation. Mail content goes in through `wrapUntrusted`. */
export type AiPrompt =
  { system?: string; prompt: string } | { system?: string; messages: ModelMessage[] };

export interface AiCallResult<T> {
  value: T;
  providerId: Id<'aip'>;
  model: string;
}

/**
 * A model-chosen call waiting for the user. It has no tool result: the conversation ends with
 * the AI SDK's `tool-approval-request` part (in `responseMessages`). To resume (T): call `agent`
 * again with `[...messages, ...result.responseMessages, approvalResponse(...)]`, where the last
 * message is `{ role: 'tool', content: [{ type: 'tool-approval-response', approvalId, approved,
 * reason? }] }` (one part per pending call). The SDK then runs the approved calls (or reports
 * them denied to the model) before the next model step. Pass the same `trust`.
 */
export interface AgentPendingCall extends AgentToolCall {
  approvalId: string;
}

/** The tool message that answers pending approvals, to append before resuming. */
export function approvalResponse(
  decisions: readonly { approvalId: string; approved: boolean; reason?: string }[],
): ModelMessage {
  return {
    role: 'tool',
    content: decisions.map((d) => ({
      type: 'tool-approval-response' as const,
      approvalId: d.approvalId,
      approved: d.approved,
      ...(d.reason ? { reason: d.reason } : {}),
    })),
  };
}

export interface AgentPolicy {
  system?: string;
  /**
   * Before each model-chosen tool call: run it, or ask the user (the call is left without a
   * result as an approval request and the loop ends; see `AgentPendingCall`).
   */
  decide?: (
    call: AgentToolCall,
    state: { readUntrusted: boolean },
  ) => Promise<'run' | 'ask'> | 'run' | 'ask';
  /**
   * Tools whose output is mail or external content: running one marks the run untrusted, and a
   * result of one already in `messages` (a resumed conversation) marks it before the first step.
   */
  untrustedTools?: readonly string[];
  /**
   * The run's trust (metadata, sticky): pass the run's own so marks made here persist with it.
   * Context loaders mark it when they add mail (`untrustedContent`). Never derived from text.
   */
  trust?: RunTrust;
  /** The run already read untrusted content (for example restored from the stored run). */
  readUntrusted?: boolean;
  /** Tool steps (model calls); at most `AI_LIMITS.agentToolSteps`. */
  maxSteps?: number;
  /** At most `AI_LIMITS.agentWallClockMs`. */
  wallClockMs?: number;
  /**
   * After each completed step, before the next one starts: persist it (tool effects are real).
   * A later failure also carries the completed steps as `AiRuntimeError.partial`.
   */
  onStepFinish?: (step: AgentStep) => void | Promise<void>;
}

export interface StreamAgentPolicy extends AgentPolicy {
  /**
   * Each piece of the model's text as it arrives, in order, before that step's `onStepFinish`.
   * `step` counts completed steps (0 for the first). Text of a step that then fails was still
   * delivered; the call fails without falling back (see the header).
   */
  onTextDelta: (delta: string, step: number) => void | Promise<void>;
}

export interface AgentResult {
  text: string;
  steps: AgentStep[];
  /** The response messages, to continue the conversation after an approval. */
  responseMessages: ModelMessage[];
  /** Calls waiting for the user; non-empty when `finish` is `approval`. */
  pending: AgentPendingCall[];
  /** The run's trust at the end (sticky: true once anything untrusted was read). */
  readUntrusted: boolean;
  finish: 'done' | 'approval' | 'step_limit';
  providerId: Id<'aip'>;
  model: string;
}

export interface ClassifyOutcome {
  /** One per question, in the order asked. A failed label is never a "no". */
  results: ClassifyLabelResult[];
  /** The request as sent (after the size cap: examples dropped, body shortened). */
  request: ClassifyRequest;
  providerId: Id<'aip'>;
  model: string;
  /** Classify calls made: 1, or 2 when failed labels were asked again. */
  calls: number;
  /** Why the retry of failed labels did not happen (a ceiling, a pause, a provider failure). */
  retryError?: AiErrorCode;
}

export interface StructuredOptions {
  /**
   * The shape asked of the model when it is more precise than the schema that parses the
   * answer (a compile answer is parsed loosely, then checked against the contracts).
   */
  shape?: z.ZodType;
  /** Narrows the JSON schema of `shape` for this call (an `enum` of the ids the model may use). */
  narrow?: (schema: Record<string, unknown>) => Record<string, unknown>;
}

export interface AiRuntime {
  /**
   * A JSON answer parsed with `schema`. The model is asked the strict form of `options.shape`
   * (default: `schema`; see `strict-schema.ts`), so providers with strict structured outputs
   * accept it; the answer is restored to the original shape before `schema` parses it.
   */
  structured<T>(
    ctx: AiCallContext,
    tier: ModelTier,
    schema: z.ZodType<T>,
    prompt: AiPrompt,
    options?: StructuredOptions,
  ): Promise<AiCallResult<T>>;
  text(
    ctx: AiCallContext,
    tier: ModelTier,
    prompt: AiPrompt,
    options?: { maxOutputTokens?: number },
  ): Promise<AiCallResult<string>>;
  agent(
    ctx: AiCallContext,
    tier: ModelTier,
    tools: ToolSet,
    messages: ModelMessage[],
    policy?: AgentPolicy,
  ): Promise<AgentResult>;
  /** `agent`, streaming the model's text through `policy.onTextDelta`. */
  streamAgent(
    ctx: AiCallContext,
    tier: ModelTier,
    tools: ToolSet,
    messages: ModelMessage[],
    policy: StreamAgentPolicy,
  ): Promise<AgentResult>;
  classify(ctx: AiCallContext, request: ClassifyRequest): Promise<ClassifyOutcome>;
  /**
   * One minimal call to a provider and model (the provider test endpoint, Resume). Not gated by
   * the paused state or the ceilings; recorded in `ai_usage` and in the provider's status.
   */
  testProvider(
    ctx: AiCallContext,
    providerId: Id<'aip'>,
    model: string,
  ): Promise<ProviderTestResult>;
  /**
   * Whether the providers marked failing (`auth_failed`, `unreachable`) answer again, each with
   * a model the settings map to it (the `fast` tier when none is marked); a rate limit or 5xx
   * counts as reachable. For Resume.
   */
  probe(ctx: AiCallContext): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Size estimates

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out: string[] = [];
  for (const part of content as readonly Record<string, unknown>[]) {
    if (typeof part.text === 'string') out.push(part.text);
    else if (part.type === 'tool-call')
      out.push(`${String(part.toolName)}${JSON.stringify(part.input ?? null)}`);
    else if (part.type === 'tool-result') out.push(JSON.stringify(part.output ?? null));
  }
  return out.join('\n');
}

function messagesText(messages: readonly { content: unknown }[]): string {
  return messages.map((m) => contentText(m.content)).join('\n');
}

export function promptTokens(prompt: AiPrompt): number {
  const body = 'prompt' in prompt ? prompt.prompt : messagesText(prompt.messages);
  return estimateTokens(prompt.system ?? '') + estimateTokens(body);
}

function toolsTokens(tools: ToolSet): number {
  let text = '';
  for (const [name, tool] of Object.entries(tools)) {
    text += `${name} ${(tool as { description?: string }).description ?? ''}`;
  }
  // Input schemas add roughly as much again.
  return estimateTokens(text) * 2;
}

/** The language model call options' prompt, flattened (system, messages, tool definitions). */
function callTokens(options: { prompt?: unknown; tools?: unknown }): number {
  const prompt = Array.isArray(options.prompt) ? (options.prompt as { content: unknown }[]) : [];
  const tools = Array.isArray(options.tools) ? JSON.stringify(options.tools) : '';
  return estimateTokens(messagesText(prompt)) + estimateTokens(tools);
}

function usageNumber(value: unknown, missing = 0): number {
  if (typeof value === 'number') return value;
  const total = (value as { total?: unknown } | null | undefined)?.total;
  return typeof total === 'number' ? total : missing;
}

// ---------------------------------------------------------------------------------------------

/**
 * A failure of the caller's own callback (`onStepFinish`, `onTextDelta`) as a runtime error, so
 * the fallback loop passes it through untouched: never sorted as a vendor error, never a
 * fallback, a health mark or a pause. A runtime error it threw (a cancelled run) is kept.
 */
function callbackError(error: unknown): AiRuntimeError {
  return error instanceof AiRuntimeError ? error : new AiRuntimeError('internal');
}

/** Ends the fallback loop with this error (a failure after an agent ran tools). */
class NoFallback extends Error {
  readonly inner: unknown;

  constructor(inner: unknown) {
    super('no fallback');
    this.inner = inner;
  }
}

interface Target {
  ref: ModelRef;
  provider: ResolvedProvider;
  row: ProviderRow;
  /** The provider source of the row (its adapter, model and admission), or null for own rows. */
  source: ProviderSource | null;
}

/** A call through a provider source that the source refused (`reason` is the source's). */
class SourceRefused extends AiRuntimeError {
  readonly until: Date | null;

  constructor(reason: string, until: Date | null) {
    super('paused', reason);
    this.until = until;
  }
}

/** One logical call's reservation of the day's budget (usage.ts); the first attempt fills it. */
interface Ticket {
  reservation: Id<'aiu'> | null;
  /**
   * Usage records of streams still open or being written: a stream stopped by an abort is
   * cancelled by the SDK without waiting, so the call settles them before it returns.
   */
  settles?: Set<() => Promise<void>>;
}

/**
 * The classify answer shape asked of a model, strict-mode compatible (every node typed, every
 * property required, no extra properties): providers with strict structured outputs refuse a
 * schema with untyped nodes. Validation is loose on purpose: each answer is then checked on its
 * own (`parseClassifyAnswers`), so one bad answer fails one label, not the call.
 */
export const CLASSIFY_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, p: { type: 'number' } },
        required: ['id', 'p'],
        additionalProperties: false,
      },
    },
  },
  required: ['answers'],
  additionalProperties: false,
} as const;

const classifyOutput = jsonSchema<{ answers: unknown[] }>(
  CLASSIFY_OUTPUT_SCHEMA as unknown as Parameters<typeof jsonSchema>[0],
  {
    validate: (value) =>
      typeof value === 'object' &&
      value !== null &&
      Array.isArray((value as { answers?: unknown }).answers)
        ? { success: true, value: value as { answers: unknown[] } }
        : { success: false, error: new Error('Expected { answers: [...] }') },
  },
);

interface Recorder {
  (
    outcome: 'ok' | 'error',
    usage: { input: number; output: number; cachedInput?: number },
    requestId: string | null,
  ): Promise<void>;
}

/** Cached input tokens of a model call's usage, across model spec versions (0 when absent). */
function cachedTokens(usage: unknown): number {
  const u = usage as { inputTokens?: unknown; cachedInputTokens?: unknown } | null | undefined;
  const read = (u?.inputTokens as { cacheRead?: unknown } | null | undefined)?.cacheRead;
  if (typeof read === 'number') return read;
  return typeof u?.cachedInputTokens === 'number' ? u.cachedInputTokens : 0;
}

const TEST_TIMEOUT_MS = 15_000;
/** Output-token cap of a provider test (OpenAI refuses fewer than 16). */
const TEST_OUTPUT_TOKENS = 16;

/**
 * Whether the user approved exactly this call: an approval request for its tool call id, a
 * response to that request with `approved: true`, and the tool call the request was for has the
 * same tool name and a deep-equal input. A denial, a response to another call's request, or an
 * approved request whose call differs never counts; such calls go to `decide`.
 */
export function isApprovedCall(
  messages: readonly ModelMessage[] | undefined,
  call: AgentToolCall,
): boolean {
  if (!messages) return false;
  const requested = new Map<string, string>(); // approvalId -> toolCallId
  const calls = new Map<string, { toolName: unknown; input: unknown }>();
  const approved = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as readonly Record<string, unknown>[]) {
      if (part.type === 'tool-call' && typeof part.toolCallId === 'string') {
        calls.set(part.toolCallId, { toolName: part.toolName, input: part.input });
      } else if (
        part.type === 'tool-approval-request' &&
        typeof part.approvalId === 'string' &&
        typeof part.toolCallId === 'string'
      ) {
        requested.set(part.approvalId, part.toolCallId);
      } else if (
        part.type === 'tool-approval-response' &&
        typeof part.approvalId === 'string' &&
        part.approved === true
      ) {
        approved.add(part.approvalId);
      }
    }
  }
  for (const approvalId of approved) {
    if (requested.get(approvalId) !== call.toolCallId) continue;
    const original = calls.get(call.toolCallId);
    if (
      original &&
      original.toolName === call.toolName &&
      isDeepStrictEqual(original.input, call.input)
    ) {
      return true;
    }
  }
  return false;
}

function toAgentStep(step: {
  text: string;
  toolCalls: readonly { toolCallId: string; toolName: string; input: unknown }[];
  toolResults: readonly { toolCallId: string; toolName: string; output: unknown }[];
}): AgentStep {
  return {
    text: step.text,
    toolCalls: step.toolCalls.map((c) => ({
      toolCallId: c.toolCallId,
      toolName: c.toolName,
      input: c.input,
    })),
    toolResults: step.toolResults.map((r) => ({
      toolCallId: r.toolCallId,
      toolName: r.toolName,
      output: r.output,
    })),
  };
}

const runtimes = new WeakMap<AiDeps, AiRuntime>();

/** The module's runtime (one per `createAiModule`). */
export function aiRuntime(deps: AiDeps): AiRuntime {
  let runtime = runtimes.get(deps);
  if (!runtime) {
    runtime = createAiRuntime(deps);
    runtimes.set(deps, runtime);
  }
  return runtime;
}

export function createAiRuntime(deps: AiDeps): AiRuntime {
  const db = (): Database => deps.database();
  const nowDate = () => new Date(deps.now());

  function notify(ctx: AiCallContext, seqs: readonly string[]): void {
    const last = seqs.at(-1);
    if (last) ctx.notifyChanges?.(ctx.organizationId, last);
  }

  async function pause(
    ctx: AiCallContext,
    reason: AiPauseReason,
    until: Date | null,
  ): Promise<void> {
    const change = await db().transaction((tx) => pauseAi(tx, ctx, reason, until, nowDate()));
    notify(ctx, change.seqs);
  }

  async function providerHealth(
    ctx: AiCallContext,
    row: ProviderRow,
    status: 'ok' | 'auth_failed' | 'unreachable',
    code: string | null,
  ): Promise<void> {
    const seq = await db().transaction((tx) => setProviderStatus(tx, row, status, code));
    // The provider's own workspace (another one's source row for an ask across them).
    if (seq) ctx.notifyChanges?.(row.organizationId, seq);
  }

  /** Paused and ceiling checks before a call (see the header, step 2); reserves its budget. */
  async function gate(
    ctx: AiCallContext,
    settings: UserAiSettings,
    tier: ModelTier,
    estimate: number,
    labeling: boolean,
    ticket: Ticket,
  ): Promise<void> {
    const kind = ctx.kind ?? 'live';
    const now = deps.now();
    const state = await effectiveAiState(deps, ctx, {
      db: db(),
      ...(ctx.notifyChanges ? { notifyChanges: ctx.notifyChanges } : {}),
    });
    // A source's refusal does not stop the call here: each source refuses on its own (see
    // withFallback) and people's own providers keep running. Background work that defers on any
    // pause reason (automations, the event drain) does not reach this gate.
    if (
      state?.pausedReason &&
      isBuiltInAiPauseReason(state.pausedReason) &&
      !(kind === 'backfill' && state.pausedReason === 'daily_ceiling')
    ) {
      throw new AiRuntimeError('paused', state.pausedReason);
    }
    if (kind === 'backfill') return;
    const day = localDay(now, settings.timeZone);
    const reserved = await reserveUsage(
      db(),
      {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        runId: ctx.runId ?? null,
        tier,
        kind,
        estimate,
        at: new Date(now),
      },
      new Date(day.start),
      (used) =>
        used.tokens + estimate <= AI_LIMITS.dailyTokens &&
        !(labeling && used.labelingCalls >= AI_LIMITS.dailyLabelingCalls),
    );
    if (!reserved.ok) {
      await pause(ctx, 'daily_ceiling', new Date(day.end));
      throw new AiRuntimeError('daily_ceiling', 'daily_ceiling');
    }
    await release(ticket);
    ticket.reservation = reserved.reservation;
  }

  /**
   * Records every attempt still unrecorded, then drops an unused reservation (the call ended
   * before any vendor attempt). The call returns only after its usage rows are written.
   */
  async function release(ticket: Ticket): Promise<void> {
    if (ticket.settles?.size)
      await Promise.allSettled([...ticket.settles].map((settle) => settle()));
    if (!ticket.reservation) return;
    const id = ticket.reservation;
    ticket.reservation = null;
    await releaseReservation(db(), id);
  }

  async function prepare(
    ctx: AiCallContext,
    tier: ModelTier,
    estimate: number,
    labeling: boolean,
    ticket: Ticket,
  ): Promise<{ settings: UserAiSettings; candidates: ModelRef[] }> {
    if (!deps.adapters) throw new AiRuntimeError('not_configured');
    const settings = await loadAiSettings(db(), ctx);
    if (ctx.provider?.kind === 'source') {
      // Another workspace's source row: the source's model for the tier, whatever the user's
      // tiers.
      const { sourceId } = ctx.provider;
      const source = sources().find((candidate) => candidate.id === sourceId);
      if (!source) throw new AiRuntimeError('not_configured');
      const served = ctx.provider.organizationId;
      const acknowledged =
        settings.ai.dataSharingAcknowledgedAt ??
        (served === ctx.organizationId
          ? null
          : (await loadAiSettings(db(), { organizationId: served, userId: ctx.userId })).ai
              .dataSharingAcknowledgedAt);
      if (!acknowledged) throw new AiRuntimeError('consent_required');
      await gate(ctx, settings, tier, estimate, labeling, ticket);
      return {
        settings,
        candidates: [
          { providerId: sourceProviderId(source.id, served), model: source.model(tier) },
        ],
      };
    }
    // Set up first (a model to run on), then the consent: agreeing can't make AI run without one.
    const candidates = tierCandidates(settings.ai, tier);
    // No models chosen: the sources available to the workspace, in order (as the consent names).
    if (candidates.length === 0) {
      for (const source of sources()) {
        if (!(await source.available(db(), ctx.organizationId))) continue;
        candidates.push({
          providerId: sourceProviderId(source.id, ctx.organizationId),
          model: source.model(tier),
        });
      }
    }
    if (candidates.length === 0) throw new AiRuntimeError('not_configured');
    if (!settings.ai.dataSharingAcknowledgedAt) throw new AiRuntimeError('consent_required');
    await gate(ctx, settings, tier, estimate, labeling, ticket);
    return { settings, candidates };
  }

  function recorder(ctx: AiCallContext, tier: ModelTier, target: Target, ticket: Ticket): Recorder {
    return async (outcome, usage, requestId) => {
      const fields = {
        providerId: target.provider.id,
        model: target.ref.model,
        inputTokens: usage.input,
        outputTokens: usage.output,
        requestId,
        outcome,
        at: nowDate(),
      };
      const reservation = ticket.reservation;
      ticket.reservation = null;
      const write = async (tx: Executor): Promise<Id<'aiu'>> => {
        if (reservation) {
          await fillReservation(tx, reservation, fields);
          return reservation;
        }
        return recordUsage(tx, {
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          runId: ctx.runId ?? null,
          tier,
          kind: ctx.kind ?? 'live',
          ...fields,
        });
      };
      const source = target.source;
      if (!source?.recordCall) {
        await write(db());
        return;
      }
      await db().transaction(async (tx) => {
        const usageId = await write(tx);
        const call: SourceCall = {
          usageId,
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          runId: ctx.runId ?? null,
          sourceOrganizationId: target.row.organizationId,
          tier,
          kind: ctx.kind ?? 'live',
          model: target.ref.model,
          outcome,
          inputTokens: Math.max(0, Math.round(usage.input)),
          cachedInputTokens: Math.max(0, Math.round(Math.min(usage.cachedInput ?? 0, usage.input))),
          outputTokens: Math.max(0, Math.round(usage.output)),
          at: fields.at,
        };
        await source.recordCall!(tx, call);
      });
    };
  }

  /**
   * The language model for a target, wrapped so every vendor call is size-checked against
   * `cap`, optionally gated (`beforeCall`, agent steps after the first) and recorded.
   */
  function recordedModel(
    ctx: AiCallContext,
    tier: ModelTier,
    target: Target,
    cap: number,
    ticket: Ticket,
    beforeCall?: (estimate: number, index: number) => Promise<void>,
  ): LanguageModel {
    const adapter = target.source ? target.source.adapter : deps.adapters!.model;
    const model = adapter.languageModel(target.provider, target.ref.model, { tier });
    if (typeof model === 'string') throw new Error('Model adapters must return model instances');
    const recordUsageRow = recorder(ctx, tier, target, ticket);
    // Calls of one model run one after another (agent steps), so one start time serves.
    let callStartedAt = Date.now();
    const record: Recorder = (outcome, usage, requestId) => {
      noteRunModelCall(ctx.runId, {
        model: target.ref.model,
        ms: Date.now() - callStartedAt,
        outcome,
        inputTokens: usage.input,
        outputTokens: usage.output,
      });
      return recordUsageRow(outcome, usage, requestId);
    };
    let calls = 0;
    const check = async (options: { prompt?: unknown; tools?: unknown }): Promise<number> => {
      callStartedAt = Date.now();
      const estimate = callTokens(options);
      if (estimate > cap) throw new AiRuntimeError('request_too_large');
      if (beforeCall) await beforeCall(estimate, calls);
      // The first call was admitted before the attempt (withFallback); later agent steps here.
      if (target.source && calls > 0) await admitSource(ctx, target.source, tier);
      calls += 1;
      return estimate;
    };
    return new Proxy(model, {
      get(object, property, receiver) {
        const value = Reflect.get(object, property, receiver) as unknown;
        if (property === 'doGenerate' && typeof value === 'function') {
          return async (options: { prompt?: unknown; tools?: unknown }) => {
            const estimate = await check(options);
            let result: {
              usage?: { inputTokens?: unknown; outputTokens?: unknown };
              response?: { id?: string };
            };
            try {
              result = await (value as (o: unknown) => Promise<typeof result>).call(
                object,
                options,
              );
            } catch (error) {
              // A call stopped mid-way (Stop, a timeout) was sent: count its estimated input,
              // since the provider reports no usage. A refused request counts nothing.
              const sent = vendorErrorKind(error) === 'aborted' ? estimate : 0;
              await record('error', { input: sent, output: 0 }, null);
              throw error;
            }
            await record(
              'ok',
              {
                input: usageNumber(result.usage?.inputTokens),
                output: usageNumber(result.usage?.outputTokens),
                cachedInput: cachedTokens(result.usage),
              },
              result.response?.id ?? null,
            );
            return result;
          };
        }
        if (property === 'doStream' && typeof value === 'function') {
          return async (options: { prompt?: unknown; tools?: unknown }) => {
            const estimate = await check(options);
            let result: { stream: ReadableStream<Record<string, unknown>> };
            try {
              result = await (value as (o: unknown) => Promise<typeof result>).call(
                object,
                options,
              );
            } catch (error) {
              await record('error', { input: 0, output: 0 }, null);
              throw error;
            }
            // One usage row per attempt, however the stream ends: finished, with an error part,
            // failing, or cancelled (an abort, or the consumer stopping after an error). The
            // request was sent once the stream opened: without the provider's usage (a stopped
            // stream ends before its `finish`), its estimated input is counted, so a stopped
            // call still counts toward the daily ceiling.
            let usage = { input: estimate, output: 0, cachedInput: 0 };
            let requestId: string | null = null;
            let failed = false;
            let finished = false;
            let recording: Promise<void> | null = null;
            const recordOnce = (outcome: 'ok' | 'error'): Promise<void> => {
              recording ??= record(outcome, usage, requestId).finally(() =>
                ticket.settles?.delete(settle),
              );
              return recording;
            };
            // Ending the call while the stream is open (an abort, a callback failure) records
            // it as the cancel would; the cancel then finds it recorded.
            const settle = () => recordOnce(finished && !failed ? 'ok' : 'error');
            (ticket.settles ??= new Set()).add(settle);
            const reader = result.stream.getReader();
            return {
              ...result,
              stream: new ReadableStream<Record<string, unknown>>({
                async pull(controller) {
                  let next: Awaited<ReturnType<typeof reader.read>>;
                  try {
                    next = await reader.read();
                  } catch (error) {
                    await recordOnce('error');
                    controller.error(error);
                    return;
                  }
                  if (next.done) {
                    await recordOnce(failed ? 'error' : 'ok');
                    controller.close();
                    return;
                  }
                  const part = next.value;
                  if (part.type === 'response-metadata' && typeof part.id === 'string') {
                    requestId = part.id;
                  } else if (part.type === 'finish') {
                    finished = true;
                    const u = part.usage as { inputTokens?: unknown; outputTokens?: unknown };
                    usage = {
                      input: usageNumber(u?.inputTokens, estimate),
                      output: usageNumber(u?.outputTokens),
                      cachedInput: cachedTokens(u),
                    };
                  } else if (part.type === 'error') {
                    failed = true;
                  }
                  controller.enqueue(part);
                },
                async cancel(reason) {
                  try {
                    await recordOnce(finished && !failed ? 'ok' : 'error');
                  } finally {
                    await reader.cancel(reason);
                  }
                },
              }),
            };
          };
        }
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(object)
          : value;
      },
    });
  }

  /** A native classify adapter, recorded. */
  function recordedClassifier(
    ctx: AiCallContext,
    target: Target,
    adapter: ClassifyAdapter,
    ticket: Ticket,
  ): ClassifyAdapter {
    const record = recorder(ctx, 'classify', target, ticket);
    return {
      async classify(request, options) {
        try {
          const result = await adapter.classify(request, options);
          await record(
            'ok',
            { input: result.usage.inputTokens, output: result.usage.outputTokens },
            result.requestId ?? null,
          );
          return result;
        } catch (error) {
          await record('error', { input: 0, output: 0 }, null);
          throw error;
        }
      },
    };
  }

  /** Tries the candidates in order (see the header, step 3). */
  async function withFallback<T>(
    ctx: AiCallContext,
    tier: ModelTier,
    candidates: readonly ModelRef[],
    run: (target: Target) => Promise<T>,
  ): Promise<AiCallResult<T>> {
    // How each model tried failed (models skipped as deleted are not counted).
    const failures: VendorErrorKind[] = [];
    // A source row its source refused (skipped like a deleted one).
    let refused: SourceRefused | null = null;
    // A provider source failed on its side.
    let sourceDown = false;
    // An ask across workspaces resolves the source row in the workspace that serves it.
    const resolveIn =
      ctx.provider?.kind === 'source'
        ? { ...ctx, organizationId: ctx.provider.organizationId }
        : ctx;
    for (const candidate of candidates) {
      let ref = candidate;
      if (ctx.provider?.kind === 'own') {
        // Only the user's own providers (never the workspace's, never a source's): others are
        // skipped as if deleted.
        const row = await resolveRow(ctx, ref.providerId);
        if (!row || row.ownerType !== 'user') continue;
      }
      const resolved = await resolveProvider(deps, db(), resolveIn, ref.providerId);
      if (!resolved.ok) {
        if (resolved.code === 'provider_missing') continue;
        const row = await resolveRow(resolveIn, ref.providerId);
        if (resolved.code === 'blocked_base_url') {
          if (row) await providerHealth(ctx, row, 'unreachable', 'blocked_base_url');
          failures.push('unreachable');
          continue;
        }
        // No key, or a key that cannot be read: the user must enter it again.
        if (row) await providerHealth(ctx, row, 'auth_failed', resolved.code);
        await pause(ctx, 'provider_auth', null);
        throw new AiRuntimeError('provider_auth', 'provider_auth');
      }
      const { source } = resolved;
      if (source) {
        ref = { providerId: ref.providerId, model: source.model(tier) };
        const admission = await admitThrough(source, db(), {
          organizationId: sourceOrganization(ctx),
          userId: ctx.userId,
          tier,
          now: nowDate(),
        });
        if (!admission.ok) {
          refused = new SourceRefused(admission.reason, admission.until);
          continue;
        }
      }
      const target: Target = { ref, provider: resolved.provider, row: resolved.row, source };
      let kind: VendorErrorKind;
      let fallback = true;
      try {
        const value = await run(target);
        await providerHealth(ctx, target.row, 'ok', null);
        return {
          value,
          providerId: ref.providerId,
          model: source ? source.modelLabel(tier) : ref.model,
        };
      } catch (thrown) {
        let error = thrown;
        if (error instanceof NoFallback) {
          fallback = false;
          error = error.inner;
        }
        if (error instanceof AiRuntimeError) throw error;
        kind = vendorErrorKind(error);
        if (kind === 'aborted') throw new AiRuntimeError('aborted');
        if (target.source && (kind === 'auth' || FALLBACK_KINDS.has(kind))) {
          // The source's key or its vendor: nothing for the member to fix, nobody paused.
          await sourceFailed(ctx, target, tier, kind, error);
          sourceDown = true;
          kind = 'server_error';
        }
        if (kind === 'auth') {
          await providerHealth(ctx, target.row, 'auth_failed', 'auth');
          await pause(ctx, 'provider_auth', null);
          throw new AiRuntimeError('provider_auth', 'provider_auth');
        }
        if (kind === 'bad_request') {
          throw new AiRuntimeError('bad_request', undefined, safeCause(error));
        }
        // Anything else may carry prompt text or a vendor body: only a code leaves here.
        if (!FALLBACK_KINDS.has(kind)) {
          throw new AiRuntimeError('provider_error', undefined, safeCause(error));
        }
        if (kind === 'unreachable')
          await providerHealth(ctx, target.row, 'unreachable', 'unreachable');
      }
      failures.push(kind);
      if (!fallback) break;
    }
    if (failures.length === 0) {
      if (refused) {
        // A refusal in another workspace pauses nothing for the user.
        if (ctx.provider?.kind !== 'source') await pauseForRefusal(ctx, refused);
        throw refused;
      }
      throw new AiRuntimeError('not_configured');
    }
    // Paused only when every model tried was unreachable; a rate limit or 5xx anywhere means
    // the provider side is up, so the call fails without pausing.
    if (failures.every((kind) => kind === 'unreachable')) {
      await pause(ctx, 'provider_unreachable', null);
      throw new AiRuntimeError('provider_unreachable', 'provider_unreachable');
    }
    throw new AiRuntimeError(sourceDown ? 'source_unavailable' : 'provider_unavailable');
  }

  /**
   * A call through a source that failed on the source's side: the cause (kind, status, error
   * name; never a vendor message) to the source for the server log, and the provider marked
   * unreachable when the key was refused or the vendor could not be reached (healthy again on
   * the next success).
   */
  async function sourceFailed(
    ctx: AiCallContext,
    target: Target,
    tier: UsageTier,
    kind: VendorErrorKind,
    error: unknown,
  ): Promise<void> {
    target.source?.failed?.({
      organizationId: sourceOrganization(ctx),
      tier,
      model: target.ref.model,
      kind,
      cause: safeCause(error),
    });
    if (kind === 'auth' || kind === 'unreachable') {
      await providerHealth(ctx, target.row, 'unreachable', 'source_unavailable');
    }
  }

  /** The module's provider sources, in the order calls prefer them. */
  function sources(): readonly ProviderSource[] {
    return deps.options.providerSources ?? [];
  }

  /** Throws (and pauses) when the source refuses a later call (an agent step). */
  async function admitSource(
    ctx: AiCallContext,
    source: ProviderSource,
    tier: ModelTier,
  ): Promise<void> {
    const admission = await admitThrough(source, db(), {
      organizationId: sourceOrganization(ctx),
      userId: ctx.userId,
      tier,
      now: nowDate(),
    });
    if (admission.ok) return;
    const refused = new SourceRefused(admission.reason, admission.until);
    if (ctx.provider?.kind !== 'source') await pauseForRefusal(ctx, refused);
    throw refused;
  }

  async function pauseForRefusal(ctx: AiCallContext, refused: SourceRefused): Promise<void> {
    await pause(ctx, refused.reason!, refused.until);
  }

  function resolveRow(
    ctx: Pick<AiCallContext, 'organizationId' | 'userId'>,
    id: Id<'aip'>,
  ): Promise<ProviderRow | undefined> {
    return usableProvider(db(), ctx, id);
  }

  function promptArgs(prompt: AiPrompt) {
    return 'prompt' in prompt
      ? { ...(prompt.system ? { system: prompt.system } : {}), prompt: prompt.prompt }
      : { ...(prompt.system ? { system: prompt.system } : {}), messages: prompt.messages };
  }

  function checkSkillSize(estimate: number): void {
    if (estimate > AI_LIMITS.skillRequestTokens) throw new AiRuntimeError('request_too_large');
  }

  async function classifyOnce(
    ctx: AiCallContext,
    candidates: readonly ModelRef[],
    request: ClassifyRequest,
    ticket: Ticket,
  ): Promise<AiCallResult<readonly unknown[] | null>> {
    return withFallback(ctx, 'classify', candidates, async (target) => {
      const native = target.source
        ? null
        : deps.adapters!.classify?.(target.provider, target.ref.model);
      if (native) {
        const result = await recordedClassifier(ctx, target, native, ticket).classify(request, {
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        return result.answers;
      }
      try {
        const result = await generateText({
          model: recordedModel(ctx, 'classify', target, AI_LIMITS.classifyRequestTokens, ticket),
          system: CLASSIFY_SYSTEM,
          prompt: classifyPrompt(request),
          output: Output.object({ schema: classifyOutput }),
          maxRetries: 0,
          ...(ctx.signal ? { abortSignal: ctx.signal } : {}),
        });
        return result.output.answers;
      } catch (error) {
        // Not JSON, or not `{ answers: [...] }`: every label of this call failed.
        if (NoObjectGeneratedError.isInstance(error)) return null;
        throw error;
      }
    });
  }

  async function testProvider(
    ctx: AiCallContext,
    providerId: Id<'aip'>,
    model: string,
  ): Promise<ProviderTestResult> {
    if (!deps.adapters) return { status: 'unreachable', code: 'not_configured', latencyMs: null };
    const resolved = await resolveProvider(deps, db(), ctx, providerId);
    if (!resolved.ok) {
      const row = await resolveRow(ctx, providerId);
      if (resolved.code === 'provider_missing' || !row) {
        return { status: 'unreachable', code: 'provider_missing', latencyMs: null };
      }
      const status = resolved.code === 'blocked_base_url' ? 'unreachable' : 'auth_failed';
      await providerHealth(ctx, row, status, resolved.code);
      return { status, code: resolved.code, latencyMs: null };
    }
    const { source } = resolved;
    if (source) {
      // A test through a source is a call like any other: admitted first.
      const admission = await admitThrough(source, db(), {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        tier: 'fast',
        now: nowDate(),
      });
      if (!admission.ok) return { status: 'failed', code: admission.reason, latencyMs: null };
    }
    const target: Target = {
      ref: { providerId, model: source ? source.model('fast') : model },
      provider: resolved.provider,
      row: resolved.row,
      source,
    };
    const started = Date.now();
    try {
      await generateText({
        model: recordedModel(ctx, 'fast', target, AI_LIMITS.skillRequestTokens, {
          reservation: null,
        }),
        prompt: 'Reply with the word OK.',
        // Some vendors refuse caps below 16 output tokens (a 400 for every test).
        maxOutputTokens: TEST_OUTPUT_TOKENS,
        maxRetries: 0,
        abortSignal: ctx.signal
          ? AbortSignal.any([ctx.signal, AbortSignal.timeout(TEST_TIMEOUT_MS)])
          : AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      await providerHealth(ctx, target.row, 'ok', null);
      return { status: 'ok', code: null, latencyMs: Date.now() - started };
    } catch (error) {
      const kind = vendorErrorKind(error);
      const latencyMs = Date.now() - started;
      if (source && (kind === 'auth' || kind === 'unreachable')) {
        await sourceFailed(ctx, target, 'fast', kind, error);
        return { status: 'unreachable', code: 'source_unavailable', latencyMs: null };
      }
      if (kind === 'auth') {
        await providerHealth(ctx, target.row, 'auth_failed', 'auth');
        return { status: 'auth_failed', code: 'auth', latencyMs };
      }
      if (kind === 'unreachable' || kind === 'aborted') {
        await providerHealth(ctx, target.row, 'unreachable', 'unreachable');
        return { status: 'unreachable', code: 'unreachable', latencyMs: null };
      }
      // Reached and authenticated. A refused request (unknown model, bad request) fails the test;
      // a rate limit or a 5xx says the key and model work but the vendor is busy.
      await providerHealth(ctx, target.row, 'ok', kind);
      if (kind === 'rate_limited' || kind === 'server_error') {
        return { status: 'ok', code: kind, latencyMs };
      }
      return { status: 'failed', code: kind, latencyMs };
    }
  }

  /** The agent loop behind `agent` and `streamAgent` (streaming when `onTextDelta` is set). */
  async function runAgent(
    ctx: AiCallContext,
    tier: ModelTier,
    tools: ToolSet,
    messages: ModelMessage[],
    policy: AgentPolicy,
    onTextDelta?: StreamAgentPolicy['onTextDelta'],
  ): Promise<AgentResult> {
    const estimate =
      promptTokens({ ...(policy.system ? { system: policy.system } : {}), messages }) +
      toolsTokens(tools);
    checkSkillSize(estimate);
    const ticket: Ticket = { reservation: null };
    const untrusted = new Set(policy.untrustedTools ?? []);
    const trust = policy.trust ?? createRunTrust();
    if (policy.readUntrusted) trust.markUntrusted();
    // A resumed conversation: results of untrusted tools already in the context (by the
    // message structure, never by scanning their text).
    const priorUntrusted = messages.some(
      (message) =>
        message.role === 'tool' &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === 'tool-result' && untrusted.has(part.toolName)),
    );
    if (priorUntrusted) trust.markUntrusted();
    const completed: AgentStep[] = [];
    let executed = 0;
    const timeout = AbortSignal.timeout(
      Math.min(policy.wallClockMs ?? AI_LIMITS.agentWallClockMs, AI_LIMITS.agentWallClockMs),
    );
    const fail = (error: AiRuntimeError): AiRuntimeError => {
      error.partial = { steps: [...completed], readUntrusted: trust.untrusted };
      return error;
    };
    try {
      const { settings, candidates } = await prepare(ctx, tier, estimate, false, ticket);
      const maxSteps = Math.min(
        policy.maxSteps ?? AI_LIMITS.agentToolSteps,
        AI_LIMITS.agentToolSteps,
      );
      const wrapped: ToolSet = {};
      for (const [name, definition] of Object.entries(tools)) {
        const original = definition as {
          execute?: (input: unknown, options: unknown) => unknown;
          needsApproval?: unknown;
        };
        if (!original.execute) {
          wrapped[name] = definition;
          continue;
        }
        const execute = original.execute;
        const ownApproval = original.needsApproval;
        wrapped[name] = {
          ...definition,
          // The SDK's own approval mechanism: an asked call gets no result, only an approval
          // request, and the loop ends (see `AgentPendingCall` for resuming).
          needsApproval: async (
            input: unknown,
            options: { toolCallId: string; messages: ModelMessage[] },
          ) => {
            if (ownApproval === true) return true;
            if (typeof ownApproval === 'function') {
              const own = (await (ownApproval as (i: unknown, o: unknown) => unknown)(
                input,
                options,
              )) as boolean;
              if (own) return true;
            }
            if (!policy.decide) return false;
            const call = { toolCallId: options.toolCallId, toolName: name, input };
            // Resuming: only a call the user approved exactly as it stands skips `decide`.
            if (isApprovedCall(options.messages, call)) return false;
            const decision = await policy.decide(call, { readUntrusted: trust.untrusted });
            return decision === 'ask';
          },
          execute: async (input: unknown, options: unknown) => {
            executed += 1;
            const output = await execute(input, options);
            if (untrusted.has(name)) trust.markUntrusted();
            return output;
          },
        };
      }

      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      // Each step after the first is gated again (the day's usage grew with earlier steps).
      const stepGate = async (stepEstimate: number, index: number) => {
        if (index > 0) await gate(ctx, settings, tier, stepEstimate, false, ticket);
      };
      const awaitingApproval = ({
        steps,
      }: {
        steps: readonly { content: readonly { type: string }[] }[];
      }) => steps.at(-1)?.content.some((part) => part.type === 'tool-approval-request') ?? false;
      const result = await withFallback(ctx, tier, candidates, async (target) => {
        const model = recordedModel(
          ctx,
          tier,
          target,
          AI_LIMITS.skillRequestTokens,
          ticket,
          stepGate,
        );
        const call = {
          model,
          ...(policy.system ? { system: policy.system } : {}),
          messages,
          tools: wrapped,
          stopWhen: [stepCountIs(maxSteps), awaitingApproval],
          toolCallConcurrency: 1,
          maxRetries: 0,
        };
        if (onTextDelta) {
          // `streamText` reports a vendor failure as an `error` part (and then still finishes
          // the step) and swallows what its callbacks throw, so both are kept here and thrown
          // once the stream ended. The SDK runs `onChunk` and `onStepFinish` in stream order
          // and awaits them, so deltas arrive before their step's `onStepFinish`, which ends
          // before the next step starts.
          const state = {
            emitted: 0,
            stepFailed: false,
            failed: null as { error: unknown } | null,
            fault: null as { error: unknown } | null,
          };
          const stop = new AbortController();
          const guard = async (work: () => unknown): Promise<void> => {
            if (state.fault) return;
            try {
              await work();
            } catch (error) {
              state.fault = { error };
              stop.abort();
            }
          };
          const stream = streamText({
            ...call,
            abortSignal: AbortSignal.any([signal, stop.signal]),
            onError: () => undefined,
            // (An `error` reaches `onChunk` ahead of the deltas before it; errors are read from
            // the stream below instead.)
            onChunk: ({ chunk }) =>
              guard(async () => {
                if (chunk.type !== 'text-delta' || !chunk.text) return;
                state.emitted += chunk.text.length;
                await onTextDelta(chunk.text, completed.length);
              }),
            onStepFinish: (event) =>
              guard(async () => {
                // A step that failed is not completed: its error fails the attempt below.
                if (event.finishReason === 'error') {
                  state.stepFailed = true;
                  return;
                }
                const step = toAgentStep(event);
                completed.push(step);
                await policy.onStepFinish?.(step);
              }),
          });
          try {
            for await (const part of stream.fullStream) {
              if (part.type === 'error') state.failed ??= { error: part.error };
            }
          } catch (error) {
            state.failed ??= { error };
          }
          if (state.fault) throw callbackError(state.fault.error);
          if (timeout.aborted) throw new AiRuntimeError('timeout');
          if (signal.aborted) throw new AiRuntimeError('aborted');
          // A step the provider finished as `error` without an error part.
          if (state.stepFailed) state.failed ??= { error: new Error('The model step failed') };
          if (state.failed) {
            // Text already reached the caller: no other model, and the provider is not judged
            // by a dropped stream (no health mark, no pause). The code only, never the error.
            if (state.emitted > 0) throw new AiRuntimeError('stream_interrupted');
            // Tools already ran: another model would run them again.
            throw executed > 0 ? new NoFallback(state.failed.error) : state.failed.error;
          }
          const [steps, responseMessages, text] = await Promise.all([
            stream.steps,
            stream.responseMessages,
            stream.text,
          ]);
          return { steps, responseMessages, text };
        }
        // `generateText` also swallows what `onStepFinish` throws: keep it, stop the loop, and
        // throw it once the call returned.
        const stop = new AbortController();
        let fault: { error: unknown } | null = null;
        try {
          const value = await generateText({
            ...call,
            abortSignal: AbortSignal.any([signal, stop.signal]),
            onStepFinish: async (event) => {
              if (fault) return;
              const step = toAgentStep(event);
              completed.push(step);
              try {
                await policy.onStepFinish?.(step);
              } catch (error) {
                fault = { error };
                stop.abort();
              }
            },
          });
          if (fault) throw callbackError((fault as { error: unknown }).error);
          return value;
        } catch (error) {
          if (fault) throw callbackError((fault as { error: unknown }).error);
          if (timeout.aborted) throw new AiRuntimeError('timeout');
          // Tools already ran: another model would run them again.
          throw executed > 0 ? new NoFallback(error) : error;
        }
      });
      const { value } = result;
      const steps = value.steps.map(toAgentStep);
      const last = value.steps.at(-1);
      const pending: AgentPendingCall[] = (last?.content ?? []).flatMap((part) =>
        part.type === 'tool-approval-request'
          ? [
              {
                approvalId: part.approvalId,
                toolCallId: part.toolCall.toolCallId,
                toolName: part.toolCall.toolName,
                input: part.toolCall.input as unknown,
              },
            ]
          : [],
      );
      const finish: AgentResult['finish'] =
        pending.length > 0
          ? 'approval'
          : steps.length >= maxSteps && (steps.at(-1)?.toolCalls.length ?? 0) > 0
            ? 'step_limit'
            : 'done';
      return {
        text: value.text,
        steps,
        // Every step's messages, and on a resume the results of the approved calls run before
        // the first step (`response.messages` holds only the last step's).
        responseMessages: value.responseMessages,
        pending,
        readUntrusted: trust.untrusted,
        finish,
        providerId: result.providerId,
        model: result.model,
      };
    } catch (error) {
      if (timeout.aborted && !(error instanceof AiRuntimeError && error.code !== 'aborted')) {
        throw fail(new AiRuntimeError('timeout'));
      }
      throw fail(
        error instanceof AiRuntimeError
          ? error
          : new AiRuntimeError('provider_error', undefined, safeCause(error)),
      );
    } finally {
      await release(ticket);
    }
  }

  return {
    testProvider,

    async probe(ctx) {
      const settings = await loadAiSettings(db(), ctx);
      const refs = [
        ...(['fast', 'classify', 'standard', 'strong'] as const).flatMap((tier) => {
          const ref = settings.ai.tiers[tier];
          return ref ? [ref] : [];
        }),
        ...settings.ai.fallback,
      ];
      const failing = refs.length
        ? await db()
            .select({ id: aiProviders.id })
            .from(aiProviders)
            .where(
              organizationScope(ctx).where(
                aiProviders,
                and(
                  usableProviders(ctx),
                  inArray(aiProviders.id, [...new Set(refs.map((r) => r.providerId))]),
                  inArray(aiProviders.status, ['auth_failed', 'unreachable']),
                ),
              ),
            )
        : [];
      // Reached with the key accepted: a refused test call (`failed`, e.g. a model the vendor
      // no longer lists) still clears an auth or reachability pause.
      const reachable = (result: ProviderTestResult) =>
        result.status === 'ok' || result.status === 'failed';
      if (failing.length === 0) {
        // Nothing marked: the fast tier answering is enough.
        for (const ref of tierCandidates(settings.ai, 'fast')) {
          if (reachable(await testProvider(ctx, ref.providerId, ref.model))) return true;
        }
        return false;
      }
      // Every provider marked failing must answer again, each with a model mapped to it.
      for (const { id } of failing) {
        const ref = refs.find((r) => r.providerId === id)!;
        if (!reachable(await testProvider(ctx, id, ref.model))) return false;
      }
      return true;
    },

    async text(ctx, tier, prompt, options = {}) {
      const estimate = promptTokens(prompt);
      checkSkillSize(estimate);
      const ticket: Ticket = { reservation: null };
      try {
        const { candidates } = await prepare(ctx, tier, estimate, false, ticket);
        return await withFallback(ctx, tier, candidates, async (target) => {
          const result = await generateText({
            model: recordedModel(ctx, tier, target, AI_LIMITS.skillRequestTokens, ticket),
            ...promptArgs(prompt),
            maxRetries: 0,
            ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
            ...(ctx.signal ? { abortSignal: ctx.signal } : {}),
          });
          return result.text;
        });
      } finally {
        await release(ticket);
      }
    },

    async structured<T>(
      ctx: AiCallContext,
      tier: ModelTier,
      schema: z.ZodType<T>,
      prompt: AiPrompt,
      options: StructuredOptions = {},
    ) {
      const estimate = promptTokens(prompt);
      checkSkillSize(estimate);
      const output = strictOutput(schema, options.shape, options.narrow);
      const ticket: Ticket = { reservation: null };
      try {
        const { candidates } = await prepare(ctx, tier, estimate, false, ticket);
        return await withFallback(ctx, tier, candidates, async (target) => {
          try {
            const result = await generateText({
              model: recordedModel(ctx, tier, target, AI_LIMITS.skillRequestTokens, ticket),
              ...promptArgs(prompt),
              output: Output.object({ schema: output }),
              maxRetries: 0,
              ...(ctx.signal ? { abortSignal: ctx.signal } : {}),
            });
            return result.output;
          } catch (error) {
            if (NoObjectGeneratedError.isInstance(error)) {
              throw new AiRuntimeError('invalid_output');
            }
            throw error;
          }
        });
      } finally {
        await release(ticket);
      }
    },

    agent(ctx, tier, tools, messages, policy = {}) {
      return runAgent(ctx, tier, tools, messages, policy);
    },

    streamAgent(ctx, tier, tools, messages, policy) {
      return runAgent(ctx, tier, tools, messages, policy, policy.onTextDelta);
    },

    async classify(ctx, input) {
      const request = ClassifyRequest.parse(input);
      const fitted = fitClassifyRequest(request);
      if (!fitted) throw new AiRuntimeError('request_too_large');
      const ticket: Ticket = { reservation: null };
      try {
        const { settings, candidates } = await prepare(
          ctx,
          'classify',
          fitted.tokens,
          true,
          ticket,
        );
        const ids = fitted.request.questions.map((q) => q.id);
        const first = await classifyOnce(ctx, candidates, fitted.request, ticket);
        let results = parseClassifyAnswers(first.value, ids);
        let calls = 1;
        let retryError: AiErrorCode | undefined;
        const failed = new Set(results.filter((r) => r.status === 'failed').map((r) => r.id));
        if (failed.size > 0) {
          // Asked once more, in one call with only the failed questions.
          const retry: ClassifyRequest = {
            ...fitted.request,
            questions: fitted.request.questions.filter((q) => failed.has(q.id)),
          };
          try {
            await gate(ctx, settings, 'classify', classifyRequestTokens(retry), true, ticket);
            const second = await classifyOnce(ctx, candidates, retry, ticket);
            calls = 2;
            const again = new Map(
              parseClassifyAnswers(second.value, [...failed]).map((r) => [r.id, r]),
            );
            results = results.map((r) => again.get(r.id) ?? r);
          } catch (error) {
            // Code only: the underlying error may carry prompt text.
            retryError = error instanceof AiRuntimeError ? error.code : 'provider_error';
          }
        }
        return {
          results,
          request: fitted.request,
          providerId: first.providerId,
          model: first.model,
          calls,
          ...(retryError ? { retryError } : {}),
        };
      } finally {
        await release(ticket);
      }
    },
  };
}
