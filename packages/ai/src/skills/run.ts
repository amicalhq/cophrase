// SPDX-License-Identifier: AGPL-3.0-only

// Runs a skill once (a built-in or one of the user's custom skills): resolve it, load its context
// (marking the run untrusted when mail enters it, and from the start for an imported skill, whose
// prompt is untrusted), create the run, ask the model, commit the answer to the run, then hand the
// output to its handler. Call outside any open transaction.
//
// Outputs: `text` is the answer as written and `draft` becomes a reply draft; `json` is a
// structured call against the skill's `outputSchema` (an answer that does not match fails the run,
// `output_invalid`, and nothing is derived from it); `actions` is a structured call returning
// `SkillActions`, applied on the invoked thread under the approval policy
// (automations/steps/actions.ts). A skill with tools runs on the agent path (`askAi` with the
// skill's tools and policy) and answers `text`.
//
// Prompt layout: the untrusted-data notice, the prompt layers (`layers/`: organization slot, the
// user's standing instruction, memories, writing style), the skill's own prompt (and a rewrite
// instruction) in the system prompt; the loaded context and notes in the user prompt. The runtime refuses a request over `AI_LIMITS.skillRequestTokens` (32,000).
import {
  SkillActions,
  type AutomationMode,
  type Citation,
  type ModelTier,
  type SkillAction,
  type SkillSurface,
} from '@cophrase/contracts';
import type { ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ServerError, type RequestContext } from '@cophrase/server';
import { createHash } from 'node:crypto';
import type { AiDeps } from '../contribution.ts';
import { createRunTrust, UNTRUSTED_NOTICE, type RunTrust } from '../runtime/budget.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { aiRuntime, type AiCallContext } from '../runtime/runtime.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { citationsIn, loadContext, type LoadedContext, type SkillInvocation } from './context.ts';
import { promptLayerSet } from './layers/index.ts';
import { assertRunnableOutput, createAiDraft, type CreatedDraft } from './output.ts';
import { loadSkill } from './overrides.ts';
import {
  REWRITE_PRESETS,
  skillTrustOf,
  type RewritePreset,
  type ResolvedSkill,
} from './registry.ts';
import { jsonOutputTooLarge, zodOfOutputSchema } from './json-schema.ts';
import {
  applySkillActions,
  ownAppLabels,
  SkillActionsRequest,
  type SkillActionResult,
} from '../automations/steps/actions.ts';
import type { z } from 'zod';
import type { RunRow } from '../runs/steps.ts';
import {
  reusableOutput,
  skillStepsOf,
  startSkillRun,
  updateSkillRun,
  type SkillRunStep,
} from './steps.ts';
import { skillServices } from './services.ts';

export interface SkillSettings {
  /** `rewrite`: an instruction preset. */
  preset?: RewritePreset;
  /** `rewrite` with `custom`: the user's instruction. */
  instruction?: string;
}

export interface RunSkillInput {
  skillKey: string;
  surface: SkillSurface;
  invocation?: SkillInvocation;
  settings?: SkillSettings;
  /** An automation step: the run's initiator is `automation:<ruleId>`. */
  ruleId?: Id<'rul'> | null;
  /** An automation step's mode (`actions` output: `suggest` proposes every action). */
  automationMode?: AutomationMode;
  /**
   * Picked by a model (`run_skill`): refused unless the skill has no tools and is not imported
   * (a custom one must also answer text), checked on the skill as resolved for this run.
   */
  modelPicked?: boolean;
  /**
   * `draft` output: `create` (default) makes the draft now; `text` only returns the text, for a
   * suggest-mode proposal that creates the draft on accept.
   */
  draftDelivery?: 'create' | 'text';
  /** The run's id (chat passes the id it already returned). */
  runId?: Id<'run'>;
  /** The run's trust, when the caller already holds one. */
  trust?: RunTrust;
  /**
   * Leave the run `running` after the output handler (the caller delivers the output, then
   * finishes the run with `updateRun`), as `runBrief` does.
   */
  keepOpen?: boolean;
  signal?: AbortSignal;
  notifyChanges?: AiCallContext['notifyChanges'];
}

export interface SkillResult {
  runId: Id<'run'>;
  skillKey: string;
  output: 'text' | 'draft' | 'json' | 'actions';
  /** Model output (Markdown for text skills; the reply body for drafts). */
  text: string;
  citations: Citation[];
  draft: CreatedDraft | null;
  /** `json` output: the parsed answer (matches the skill's schema). */
  json?: unknown;
  /** `actions` output: what became of each action. */
  actions?: SkillActionResult[];
  /** A skill with tools stopped for the user's approval (the run waits; the dock decides). */
  waitingForApproval?: boolean;
  /** Summarize answered from the last run of the unchanged thread (no model call). */
  reused: boolean;
  /** A retried run answered from its stored output (no model call). */
  resumed: boolean;
  /** The run read mail or other untrusted content. */
  untrusted: boolean;
  context: LoadedContext;
  providerId: Id<'aip'> | null;
  model: string | null;
}

function systemPrompt(
  skill: ResolvedSkill,
  layers: readonly string[],
  settings: SkillSettings | undefined,
): string {
  const parts = [UNTRUSTED_NOTICE, ...layers];
  parts.push(skill.prompt);
  if (skill.key === 'rewrite') {
    const preset = settings?.preset ?? 'clearer';
    const how = preset === 'custom' ? settings?.instruction?.trim() : REWRITE_PRESETS[preset];
    if (!how) throw new ServerError('bad_request', 'A custom rewrite needs an instruction');
    parts.push(`Instruction: ${how}`);
  }
  return parts.join('\n\n');
}

/** What an `actions` skill may answer, with the user's own app labels it may add. */
export function actionsInstruction(labels: readonly { id: string; name: string }[]): string {
  const list =
    labels.length > 0
      ? labels.map((l) => `- ${l.id}: ${l.name.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n')
      : '(none)';
  return [
    'Answer with at most 10 actions on this thread, each with a short reason, chosen from:',
    'label (labelId from the list below), archive, snooze (forMinutes, or untilTime HH:MM),',
    'markRead, setReminder (afterDays 1 to 60), notify (a short plain-text note).',
    'Answer with no actions when none fits. Actions apply only to this thread.',
    `Labels you may add:\n${list}`,
  ].join('\n');
}

/** Built-ins whose answer is kept per thread fingerprint and reused while the thread is unchanged. */
const REUSABLE_SKILLS: ReadonlySet<string> = new Set(['summarize', 'extract_actions']);

/** The user's local date, so a model can turn "Friday" into a date (`json` skills). */
function todayLine(now: number, timeZone: string): string {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(now);
  return `Today is ${date} (${weekday}) in the user's time zone ${timeZone}.`;
}

/** Citations of an answer: reference tags in text, or `"m2"`-style string values in `json`. */
function citationsOfAnswer(
  text: string,
  output: SkillResult['output'],
  citable: ReadonlyMap<string, Citation>,
): Citation[] {
  return citationsIn(output === 'json' ? text.replace(/"([mte]\d{1,4})"/g, '[$1]') : text, citable);
}

/** A reused answer as a skill result (a `json` answer parsed again). */
function reusedAnswer(
  reused: { runId: Id<'run'>; text: string },
  output: SkillResult['output'],
  context: LoadedContext,
): Pick<SkillResult, 'output' | 'text' | 'citations' | 'json'> {
  return {
    output,
    text: reused.text,
    citations: citationsOfAnswer(reused.text, output, context.citable),
    ...(output === 'json' ? { json: JSON.parse(reused.text) as unknown } : {}),
  };
}

function userPrompt(
  context: LoadedContext,
  skill: ResolvedSkill,
  extra?: string,
  today?: string,
): string {
  const parts = [...context.blocks];
  if (context.notes.length > 0)
    parts.push(`Notes:\n${context.notes.map((n) => `- ${n}`).join('\n')}`);
  if (parts.length === 0) parts.push('(No context was loaded.)');
  if (extra) parts.push(extra);
  if (today) parts.push(today);
  parts.push(`Task: ${skill.name}.`);
  return parts.join('\n\n');
}

/** What a summary depends on: the thread as it is, the skill revision and the prompt layers. */
function summaryFingerprint(
  context: LoadedContext,
  skill: ResolvedSkill,
  layers: readonly string[],
): string | undefined {
  if (!REUSABLE_SKILLS.has(skill.key) || !context.thread) return undefined;
  return createHash('sha256')
    .update(JSON.stringify([context.thread.fingerprint, skill.revision, skill.config.tier, layers]))
    .digest('hex');
}

/**
 * Checks a resolved skill may run from `surface`: an imported skill only for the revision the
 * user confirmed (`forbidden`, code `skill_not_confirmed`), an enabled one, on one of its
 * surfaces. Every path that runs a skill goes through this.
 */
export function assertRunnable(skill: ResolvedSkill, surface: SkillSurface): void {
  const key = skill.key;
  if (!skill.confirmed) {
    throw new ServerError('forbidden', 'Confirm this skill before it runs', {
      skillKey: key,
      code: 'skill_not_confirmed',
    });
  }
  if (!skill.enabled)
    throw new ServerError('forbidden', 'This skill is turned off', { skillKey: key });
  if (!skill.config.surfaces.includes(surface)) {
    throw new ServerError('bad_request', 'This skill does not run here', {
      skillKey: key,
      surface,
    });
  }
}

/** Resolves the user's skill and checks it may run from `surface` (`assertRunnable`). */
export async function runnableSkill(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  key: string,
  surface: SkillSurface,
): Promise<ResolvedSkill> {
  const skill = await loadSkill(deps.database(), ctx, key);
  if (!skill) throw new ServerError('not_found', 'No such skill', { skillKey: key });
  assertRunnable(skill, surface);
  return skill;
}

/** The run's trust for `skill`: untrusted from the start for an imported (untrusted) skill. */
export function trustFor(skill: Pick<ResolvedSkill, 'trusted'>, trust?: RunTrust): RunTrust {
  const out = trust ?? createRunTrust();
  if (!skill.trusted) out.markUntrusted();
  return out;
}

export async function runSkill(
  deps: AiDeps,
  ctx: RequestContext,
  input: RunSkillInput,
): Promise<SkillResult> {
  const db = deps.database();
  const services = skillServices(deps);
  const skill = await runnableSkill(deps, ctx, input.skillKey, input.surface);
  if (
    input.modelPicked &&
    (skill.config.tools !== 'none' ||
      !skill.trusted ||
      (skill.origin !== 'builtin' && skill.config.output !== 'text'))
  ) {
    throw new ServerError('bad_request', 'This skill cannot be picked', { skillKey: skill.key });
  }
  if (skill.config.tools !== 'none') return runToolSkill(deps, ctx, skill, input);
  assertRunnableOutput(skill.config.output);
  const output = skill.config.output;
  const tier: ModelTier = skill.config.tier;
  const settings = await loadAiSettings(db, ctx);
  const layerSet = await promptLayerSet({ db, ctx, settings, skill });
  const layers = layerSet.texts;
  const system = systemPrompt(skill, layers, input.settings);
  const invocation = input.invocation ?? {};
  if (output === 'draft' && !invocation.threadId) {
    throw new ServerError('bad_request', 'A draft reply needs a thread');
  }
  if (output === 'actions' && !invocation.threadId) {
    throw new ServerError('bad_request', 'This skill acts on a thread');
  }
  if (output === 'json' && !skill.config.outputSchema) {
    throw new ServerError('bad_request', 'This skill has no output schema');
  }
  if (skill.config.context.some((spec) => spec.kind === 'selection') && !invocation.selection) {
    throw new ServerError('bad_request', 'This skill needs selected text');
  }

  const trust = trustFor(skill, input.trust);
  const context = await loadContext({
    db,
    ctx,
    specs: skill.config.context,
    invocation,
    trust,
    now: deps.now(),
    timeZone: settings.timeZone,
    ...(services.calendar ? { calendar: services.calendar } : {}),
  });

  const fingerprint = summaryFingerprint(context, skill, layers);
  const reused = fingerprint ? await reusableOutput(db, ctx, skill.key, fingerprint) : null;
  if (reused && !input.runId) {
    return {
      runId: reused.runId,
      skillKey: skill.key,
      ...reusedAnswer(reused, output, context),
      draft: null,
      reused: true,
      resumed: false,
      untrusted: trust.untrusted,
      context,
      providerId: null,
      model: null,
    };
  }

  const now = () => new Date(deps.now());
  const run: RunRow = await startSkillRun(
    db,
    ctx,
    {
      initiator: input.ruleId ? `automation:${input.ruleId}` : 'user',
      skill,
      tier,
      layers: layerSet.keys,
      ...(input.runId ? { id: input.runId } : {}),
    },
    now(),
  );
  const runId = run.id;
  const storedContext = skillStepsOf(run, 'context')[0];
  const storedOutput = skillStepsOf(run, 'output')[0];
  const storedDraft = skillStepsOf(run, 'draft')[0];
  // A retried run keeps its trust (sticky) and replies to the message it first replied to.
  if (storedContext?.untrusted) trust.markUntrusted();
  const parentMessageId = storedContext?.parentMessageId ?? context.thread?.latestMessageId;

  if (!storedContext) {
    if (reused) {
      // A chat's /summarize of an unchanged thread: the earlier answer, under the chat's run.
      await updateSkillRun(
        db,
        ctx,
        runId,
        {
          steps: [
            {
              kind: 'context',
              untrusted: trust.untrusted,
              notes: context.notes,
              reusedFrom: reused.runId,
            },
            { kind: 'output', output: skill.config.output, text: reused.text },
          ],
          inputRefs: context.refs,
          state: 'succeeded',
        },
        now(),
      );
      return {
        runId,
        skillKey: skill.key,
        ...reusedAnswer(reused, output, context),
        draft: null,
        reused: true,
        resumed: false,
        untrusted: trust.untrusted,
        context,
        providerId: null,
        model: null,
      };
    }
    const contextStep: SkillRunStep = {
      kind: 'context',
      untrusted: trust.untrusted,
      notes: context.notes,
      ...(fingerprint ? { fingerprint } : {}),
      ...(output === 'draft' && parentMessageId ? { parentMessageId } : {}),
    };
    await updateSkillRun(db, ctx, runId, { steps: [contextStep], inputRefs: context.refs }, now());
  }

  let text: string;
  let providerId: Id<'aip'> | null = run.providerId;
  let model: string | null = run.model;
  if (storedOutput) {
    // Resumed: the answer is in the run; the model is not asked again.
    text = storedOutput.text;
  } else {
    let answer: { value: string; providerId: Id<'aip'>; model: string };
    const callCtx = {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      deployment: ctx.deployment,
      runId,
      kind: 'live' as const,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
    };
    try {
      const runtime = aiRuntime(deps);
      if (output === 'json' || output === 'actions') {
        const schema: z.ZodType =
          output === 'json' ? zodOfOutputSchema(skill.config.outputSchema!) : SkillActions;
        const request: z.ZodType = output === 'json' ? schema : SkillActionsRequest;
        const extra =
          output === 'actions' ? actionsInstruction(await ownAppLabels(deps, ctx)) : undefined;
        const result = await runtime.structured(callCtx, tier, request, {
          system,
          prompt: userPrompt(
            context,
            skill,
            extra,
            output === 'json' ? todayLine(deps.now(), settings.timeZone) : undefined,
          ),
        });
        // Checked again here: nothing is derived from an answer that does not match.
        const parsed = schema.safeParse(result.value);
        if (!parsed.success || jsonOutputTooLarge(parsed.data)) {
          throw new AiRuntimeError('invalid_output');
        }
        answer = { ...result, value: JSON.stringify(parsed.data) };
      } else {
        answer = await runtime.text(callCtx, tier, { system, prompt: userPrompt(context, skill) });
      }
    } catch (error) {
      const code = error instanceof AiRuntimeError ? error.code : 'internal';
      await updateSkillRun(
        db,
        ctx,
        runId,
        { state: 'failed', errorCode: code === 'invalid_output' ? 'output_invalid' : code },
        now(),
      );
      throw error;
    }
    text = answer.value.trim();
    providerId = answer.providerId;
    model = answer.model;
    // The answer is committed to the run before anything is derived from it.
    await updateSkillRun(
      db,
      ctx,
      runId,
      { steps: [{ kind: 'output', output, text }], providerId, model },
      now(),
    );
  }

  let draft: CreatedDraft | null = storedDraft
    ? { draftId: storedDraft.draftId, revision: 0, commandIds: storedDraft.commandIds }
    : null;
  if (!draft && output === 'draft' && (input.draftDelivery ?? 'create') === 'create') {
    if (!parentMessageId) {
      await updateSkillRun(db, ctx, runId, { state: 'failed', errorCode: 'no_message' }, now());
      throw new ServerError('bad_request', 'The thread has no message to reply to');
    }
    try {
      // Ids derive from the run: a retry after a failed save replays the create and saves.
      draft = await createAiDraft(
        services,
        db,
        ctx,
        {
          runId,
          ruleId: input.ruleId ?? null,
          parentMessageId,
          threadId: context.thread?.id ?? invocation.threadId ?? null,
          text,
        },
        now,
      );
    } catch (error) {
      await updateSkillRun(
        db,
        ctx,
        runId,
        { state: 'failed', errorCode: error instanceof ServerError ? error.code : 'internal' },
        now(),
      );
      throw error;
    }
    await updateSkillRun(
      db,
      ctx,
      runId,
      {
        steps: [{ kind: 'draft', draftId: draft.draftId, commandIds: draft.commandIds }],
        commandIds: draft.commandIds,
      },
      now(),
    );
  }
  let json: unknown;
  let actions: SkillActionResult[] | undefined;
  if (output === 'json') json = JSON.parse(text) as unknown;
  if (output === 'actions') {
    const stored = skillStepsOf(run, 'actions')[0];
    if (stored) {
      actions = stored.results;
    } else {
      const planned = (JSON.parse(text) as { actions: SkillAction[] }).actions;
      try {
        actions = await applySkillActions({
          deps,
          ctx,
          run,
          threadId: invocation.threadId!,
          actions: planned,
          readUntrusted: trust.untrusted || Boolean(input.ruleId),
          skillTrust: skillTrustOf(skill),
          mode: input.ruleId ? (input.automationMode ?? 'suggest') : null,
          ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
        });
      } catch (error) {
        await updateSkillRun(
          db,
          ctx,
          runId,
          { state: 'failed', errorCode: error instanceof ServerError ? error.code : 'internal' },
          now(),
        ).catch(() => undefined);
        throw error;
      }
      await updateSkillRun(
        db,
        ctx,
        runId,
        { steps: [{ kind: 'actions', results: actions }] },
        now(),
      );
    }
  }
  if (!input.keepOpen) await updateSkillRun(db, ctx, runId, { state: 'succeeded' }, now());

  return {
    runId,
    skillKey: skill.key,
    output,
    text,
    ...(output === 'json' ? { json } : {}),
    ...(actions ? { actions } : {}),
    citations: citationsOfAnswer(text, output, context.citable),
    draft,
    reused: false,
    resumed: storedOutput !== undefined,
    untrusted: trust.untrusted,
    context,
    providerId,
    model,
  };
}

/**
 * A skill with tools from a surface other than chat (chat streams it itself): the agent path with
 * the skill's tools under the approval policy, one user turn asking for the skill's task. Its
 * answer is text; when a call waits for approval the run waits (the dock decides, the resume job
 * continues it) and the result says so.
 */
async function runToolSkill(
  deps: AiDeps,
  ctx: RequestContext,
  skill: ResolvedSkill,
  input: RunSkillInput,
): Promise<SkillResult> {
  if (skill.config.output !== 'text') {
    throw new ServerError('bad_request', 'A skill with tools answers in text');
  }
  const { askAi } = await import('./ask.ts');
  const { agentTools } = await import('../policy/agent.ts');
  const runId = input.runId ?? newId('run');
  const trust = trustFor(skill, input.trust);
  // An automation acts on mail it was triggered by: its runs are untrusted from the start, and in
  // `suggest` mode nothing but reads runs without the user.
  if (input.ruleId) trust.markUntrusted();
  const threadId = input.invocation?.threadId ?? null;
  const agent = await agentTools(deps, {
    ctx,
    runId,
    skill,
    invokedThreadId: threadId,
    trust,
    segment: 0,
    ...(input.ruleId && input.automationMode !== 'auto' ? { suggestOnly: true } : {}),
  });
  const result = await askAi(deps, ctx, {
    skill,
    invocation: input.invocation ?? {},
    messages: [{ role: 'user', content: `Task: ${skill.name}.` }],
    ...(threadId ? { threadId } : {}),
    tools: agent.tools,
    decide: agent.decide,
    describeCall: agent.describeCall,
    untrustedTools: agent.untrustedTools,
    runId,
    trust,
    ...(input.ruleId ? { ruleId: input.ruleId } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  return {
    runId: result.runId,
    skillKey: skill.key,
    output: 'text',
    text: result.result.text,
    citations: result.citations,
    draft: null,
    reused: false,
    resumed: result.resumed,
    untrusted: result.untrusted,
    context: result.context,
    providerId: result.result.providerId,
    model: result.result.model,
    waitingForApproval: result.result.finish === 'approval',
  };
}
