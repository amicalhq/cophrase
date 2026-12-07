// SPDX-License-Identifier: AGPL-3.0-only

// The run lifecycle: every execution is an `ai_runs` row created before its first model call; each
// model answer is committed to the run in its own statement before any command derived from it
// runs; a retried or re-claimed run resumes from the stored answer and never asks the model again.
//
// Every read and write is scoped by organization and user: a run id is not a secret (label
// provenance shows it to other readers of an organization label), so knowing one never gives
// access to another user's run.
//
// States: `running` → `waiting_for_approval` ⇄ `running` → `succeeded` | `failed` | `cancelled`.
// A `failed` run may be reopened by a retry (`createRun` with the same id); `succeeded` and
// `cancelled` are final.
//
// All functions write in their own statements: call them outside any open transaction (PGlite
// has one connection, and the answer must be committed before commands run).
import { organizationScope } from '@cophrase/db';
import type {
  ActivityTrigger,
  LabelResult,
  ModelTier,
  RunInitiator,
  RunState,
  RunTask,
} from '@cophrase/contracts';
import type { Executor, ScopedCondition, ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ServerError } from '@cophrase/server';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { AgentStep, AiCallContext } from '../runtime/runtime.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { aiRuns, aiRunThreads, type RunInputRef } from '../schema.ts';
import { isAutomationOwnRun, queueRunEventTx } from '../webhooks/events.ts';
import {
  storedModelOutput,
  type AgentStepEntry,
  type ModelStep,
  type RunRow,
  type RunStep,
} from './steps.ts';

/** Whose run: every run function is scoped by both. */
export interface RunScope {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

/**
 * The run is not in a state that allows the write (cancelled, finished, waiting). A `conflict`
 * (a command or route that meets it answers 409, never 500).
 */
export class RunInactiveError extends ServerError {
  readonly runId: Id<'run'>;
  readonly state: RunState | null;

  constructor(runId: Id<'run'>, state: RunState | null) {
    super(
      'conflict',
      state === 'cancelled'
        ? 'This run was cancelled'
        : state
          ? `This run is ${state}`
          : 'This run was not found',
    );
    this.name = 'RunInactiveError';
    this.runId = runId;
    this.state = state;
  }
}

const AUTOMATION_INITIATOR = /^automation:(rul_[0-9a-z]{26})$/;

/** The automation an initiator names (`automation:<ruleId>`), if any. */
export function ruleOfInitiator(initiator: string): Id<'rul'> | null {
  const match = AUTOMATION_INITIATOR.exec(initiator);
  return match ? (match[1] as Id<'rul'>) : null;
}

/** The caller's own run `runId`, in their workspace, and `conditions`. */
export const ownRun = (
  scope: RunScope,
  runId: Id<'run'>,
  ...conditions: (SQL | undefined)[]
): ScopedCondition =>
  organizationScope(scope).whereOwn(aiRuns, eq(aiRuns.id, runId), ...conditions);

/** The caller's run, or undefined (another user's run reads as missing). */
export async function loadRun(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
): Promise<RunRow | undefined> {
  const [row] = await db.select().from(aiRuns).where(ownRun(scope, runId));
  return row;
}

const THREAD_ID = /^thr_[0-9a-z]{26}$/;

/** Thread ids named by input refs and label results (written to `ai_run_threads`). */
export function threadIdsOf(
  refs: readonly Pick<RunInputRef, 'threadId'>[] = [],
  labelResults: readonly Pick<LabelResult, 'threadId'>[] = [],
): Id<'thr'>[] {
  const ids = new Set<Id<'thr'>>();
  for (const item of [...refs, ...labelResults]) {
    if (item.threadId && THREAD_ID.test(item.threadId)) ids.add(item.threadId as Id<'thr'>);
  }
  return [...ids];
}

/**
 * Records that the caller's run touched `threadIds` (Activity's indexed per-thread list). The
 * lifecycle calls it for input refs, label results with a `threadId` and commands; an area that
 * links a run to a thread otherwise (a proposal's target) calls it too. Idempotent; a run of
 * another user records nothing.
 */
export async function recordRunThreads(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  threadIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(threadIds.filter((id) => THREAD_ID.test(id)))];
  if (ids.length === 0) return;
  await db.execute(sql`
    insert into ${aiRunThreads} (organization_id, run_id, thread_id)
    select ${aiRuns.organizationId}, ${aiRuns.id}, thread.id
    from ${aiRuns}, unnest(array[${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) as thread(id)
    where ${ownRun(scope, runId)}
    on conflict do nothing`);
}

/**
 * Locks the caller's run inside `tx` and refuses (`RunInactiveError`) unless it is `running`:
 * work stored in the same transaction (a brief) then never lands on a cancelled run.
 */
export async function lockActiveRun(
  tx: Executor,
  scope: RunScope,
  runId: Id<'run'>,
): Promise<void> {
  const [row] = await tx
    .select({ state: aiRuns.state })
    .from(aiRuns)
    .where(ownRun(scope, runId))
    .for('update');
  if (row?.state !== 'running') throw new RunInactiveError(runId, row?.state ?? null);
}

/** The caller's run started under `key` (see `CreateRunInput.idempotencyKey`). */
export async function loadRunByKey(
  db: Executor,
  scope: RunScope,
  key: string,
): Promise<RunRow | undefined> {
  const [row] = await db
    .select()
    .from(aiRuns)
    .where(
      organizationScope(scope.organizationId).where(
        aiRuns,
        eq(aiRuns.userId, scope.userId),
        eq(aiRuns.idempotencyKey, key),
      ),
    );
  return row;
}

/**
 * Appends `steps` in one statement. An entry with a `key` is skipped when the run already has
 * an entry of the same kind and key (so resumed work does not duplicate its record).
 */
export function appendSteps(steps: readonly RunStep[]): SQL {
  return sql`${aiRuns.steps} || coalesce((
    select jsonb_agg(entry.value order by entry.ordinality)
    from jsonb_array_elements(${JSON.stringify(steps)}::jsonb) with ordinality as entry
    where not (entry.value ? 'key') or not ${aiRuns.steps} @> jsonb_build_array(
      jsonb_build_object('kind', entry.value -> 'kind', 'key', entry.value -> 'key')
    )
  ), '[]'::jsonb)`;
}

export function appendCommandIds(commandIds: readonly Id<'cmd'>[]): SQL {
  return sql`${aiRuns.commandIds} || coalesce((
    select array_agg(id order by ordinality)
    from unnest(array[${sql.join(
      commandIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) with ordinality as added(id, ordinality)
    where not (id = any(${aiRuns.commandIds}))
  ), '{}'::text[])`;
}

export interface CreateRunInput {
  /** A deterministic id makes the create idempotent (a re-claimed batch, a retried request). */
  id?: Id<'run'>;
  /** `user`, `labeling` or `automation:<ruleId>` (the rule id is taken from it). */
  initiator: RunInitiator;
  /** Activity's trigger when the initiator alone does not say (a schedule, a manual run). */
  trigger?: ActivityTrigger;
  /** `id`: the custom skill's row (`skill_id`), null for a built-in. */
  skill?: {
    key: string;
    id?: Id<'skl'> | null;
    revision?: number | null;
    snapshot?: unknown;
  } | null;
  tier?: ModelTier | null;
  /** What the run reads: message and thread ids with provider identities (Activity filters on them). */
  inputRefs?: RunInputRef[];
  /**
   * One run per user and key (e.g. `labeling:live:<messageId>`, `backfill:<jobId>`,
   * `teach:<commandId>`): a second create with the key, even a concurrent one, gets the same
   * run (the unique index decides the race), under the same reopen and refuse rules.
   */
  idempotencyKey?: string;
  /** Internal task runs (rule compiling, extraction, embedding). */
  task?: RunTask;
}

export interface CreateRunOptions {
  /** A retry reopens a `failed` run (default true). `succeeded` stays as it is. */
  reopenFailed?: boolean;
}

/**
 * Creates the run, or returns the caller's existing run with this id (a retry): insert or
 * nothing, then read back scoped to the organization and user. A run with this id that belongs
 * to someone else, or was started for another initiator or skill, is refused `conflict`
 * without saying which. A cancelled run is refused too (`RunInactiveError`, a `conflict`): a
 * retry never resumes what the user stopped.
 */
export async function createRun(
  db: Executor,
  scope: RunScope,
  input: CreateRunInput,
  now: Date,
  options: CreateRunOptions = {},
): Promise<{ run: RunRow; created: boolean }> {
  const id = input.id ?? newId('run');
  const at = now.toISOString();
  const [inserted] = await db
    .insert(aiRuns)
    .values(
      organizationScope(scope.organizationId).values({
        id,
        userId: scope.userId,
        initiator: input.initiator,
        ruleId: ruleOfInitiator(input.initiator),
        skillKey: input.skill?.key ?? null,
        skillId: input.skill?.id ?? null,
        skillRevision: input.skill?.revision ?? null,
        skillSnapshot: input.skill?.snapshot ?? null,
        tier: input.tier ?? null,
        inputRefs: input.inputRefs ?? [],
        idempotencyKey: input.idempotencyKey ?? null,
        task: input.task ?? null,
        steps: input.trigger ? [{ kind: 'trigger', trigger: input.trigger, at }] : [],
        state: 'running',
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      }),
    )
    .onConflictDoNothing()
    .returning();
  if (inserted) {
    await recordRunThreads(db, scope, id, threadIdsOf(input.inputRefs));
    return { run: inserted, created: true };
  }
  let existing = input.idempotencyKey
    ? await loadRunByKey(db, scope, input.idempotencyKey)
    : await loadRun(db, scope, id);
  if (
    !existing ||
    existing.initiator !== input.initiator ||
    existing.skillKey !== (input.skill?.key ?? null)
  ) {
    throw new ServerError('conflict', 'This run id is taken');
  }
  if (existing.state === 'failed' && (options.reopenFailed ?? true)) {
    const reopened = await setRunState(db, scope, existing.id, 'running', now);
    if (reopened) return { run: reopened, created: false };
    // Lost a race (another retry reopened it, or it was cancelled meanwhile): read it again.
    existing = await loadRun(db, scope, existing.id);
    if (!existing) throw new ServerError('conflict', 'This run id is taken');
  }
  if (existing.state === 'cancelled') throw new RunInactiveError(existing.id, 'cancelled');
  return { run: existing, created: false };
}

/** The states a run may move to `target` from. */
const TRANSITIONS: Record<RunState, readonly RunState[]> = {
  // Resumed after an approval; a failed run retried.
  running: ['waiting_for_approval', 'failed'],
  waiting_for_approval: ['running'],
  succeeded: ['running'],
  failed: ['running', 'waiting_for_approval'],
  cancelled: ['running', 'waiting_for_approval'],
};

const FINAL: ReadonlySet<RunState> = new Set(['succeeded', 'failed', 'cancelled']);

/**
 * Moves the caller's run to `state` when the transition is allowed (see `TRANSITIONS`). Returns
 * the updated row, or null when the run is missing, someone else's, or in a state that does not
 * allow it (a cancelled run is never resurrected by a late finish).
 */
export async function setRunState(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  state: RunState,
  now: Date,
  options: { errorCode?: string | null } = {},
): Promise<RunRow | null> {
  const write = async (on: Executor) => {
    const [row] = await on
      .update(aiRuns)
      .set({
        state,
        finishedAt: FINAL.has(state) ? now : null,
        errorCode: state === 'failed' || state === 'cancelled' ? (options.errorCode ?? null) : null,
        updatedAt: now,
      })
      .where(ownRun(scope, runId, inArray(aiRuns.state, [...TRANSITIONS[state]])))
      .returning();
    return row ?? null;
  };
  if (state !== 'succeeded' && state !== 'failed') return write(db);
  // Only an automation's own run raises a webhook event: every other run writes as is.
  const [kind] = await db
    .select({
      initiator: aiRuns.initiator,
      ruleId: aiRuns.ruleId,
      skillKey: aiRuns.skillKey,
      skillId: aiRuns.skillId,
      task: aiRuns.task,
    })
    .from(aiRuns)
    .where(ownRun(scope, runId));
  if (!kind || !isAutomationOwnRun(kind)) return write(db);
  // An automation run's webhook subscriptions are queued with its transition, once.
  return db.transaction(async (tx) => {
    const row = await write(tx);
    if (row) await queueRunEventTx(tx, row, now);
    return row;
  });
}

export interface RunPatch {
  steps?: readonly RunStep[];
  inputRefs?: RunInputRef[];
  /** Added to the existing refs (deduplicated by message and thread). */
  addInputRefs?: RunInputRef[];
  providerId?: Id<'aip'> | null;
  model?: string | null;
  tier?: ModelTier | null;
  commandIds?: readonly Id<'cmd'>[];
  /** Replaces the label results (a labeling run writes them with its answer). */
  labelResults?: LabelResult[];
  /** Appended to the label results. */
  addLabelResults?: LabelResult[];
}

/**
 * Appends steps and command ids and sets fields of the caller's run in one statement. With
 * `states`, writes only while the run is in one of them. Returns whether the run was written.
 */
export async function updateRun(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  patch: RunPatch,
  now: Date,
  options: { states?: readonly RunState[] } = {},
): Promise<boolean> {
  const refs = patch.inputRefs ?? null;
  const rows = await db
    .update(aiRuns)
    .set({
      ...(patch.steps?.length ? { steps: appendSteps(patch.steps) } : {}),
      ...(refs ? { inputRefs: refs } : {}),
      ...(!refs && patch.addInputRefs?.length
        ? {
            inputRefs: sql`${aiRuns.inputRefs} || coalesce((
              select jsonb_agg(ref.value) from jsonb_array_elements(${JSON.stringify(patch.addInputRefs)}::jsonb) as ref
              where not ${aiRuns.inputRefs} @> jsonb_build_array(ref.value)
            ), '[]'::jsonb)`,
          }
        : {}),
      ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.tier !== undefined ? { tier: patch.tier } : {}),
      ...(patch.commandIds?.length ? { commandIds: appendCommandIds(patch.commandIds) } : {}),
      ...(patch.labelResults
        ? { labelResults: patch.labelResults }
        : patch.addLabelResults?.length
          ? {
              labelResults: sql`${aiRuns.labelResults} || ${JSON.stringify(patch.addLabelResults)}::jsonb`,
            }
          : {}),
      updatedAt: now,
    })
    .where(
      ownRun(scope, runId, options.states ? inArray(aiRuns.state, [...options.states]) : undefined),
    )
    .returning({ id: aiRuns.id });
  if (rows.length === 0) return false;
  await recordRunThreads(
    db,
    scope,
    runId,
    threadIdsOf(refs ?? patch.addInputRefs, patch.labelResults ?? patch.addLabelResults),
  );
  return true;
}

/** JSON as stored: what a resumed run reads back, so the first run uses exactly the same value. */
function asStored<T>(value: T): T {
  return value === undefined ? (null as T) : (JSON.parse(JSON.stringify(value)) as T);
}

/**
 * Commits a model answer under `key` in its own statement (the run must be `running`). When the
 * run already has an answer under `key`, that one is kept and returned (`committed: false`):
 * the first answer wins, so every command derived from it carries the same payload.
 */
export async function commitModelOutput<T>(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  key: string,
  answer: { value: T; providerId?: Id<'aip'> | null; model?: string | null },
  now: Date,
): Promise<{ value: T; committed: boolean }> {
  const value = asStored(answer.value);
  const step: ModelStep = {
    kind: 'model',
    key,
    output: value,
    providerId: answer.providerId ?? null,
    model: answer.model ?? null,
    at: now.toISOString(),
  };
  const contains = JSON.stringify([{ kind: 'model', key }]);
  const rows = await db
    .update(aiRuns)
    .set({
      steps: sql`${aiRuns.steps} || ${JSON.stringify([step])}::jsonb`,
      ...(answer.providerId ? { providerId: answer.providerId } : {}),
      ...(answer.model ? { model: answer.model } : {}),
      updatedAt: now,
    })
    .where(
      ownRun(
        scope,
        runId,
        eq(aiRuns.state, 'running'),
        sql`not ${aiRuns.steps} @> ${contains}::jsonb`,
      ),
    )
    .returning({ id: aiRuns.id });
  if (rows.length > 0) return { value, committed: true };
  const run = await loadRun(db, scope, runId);
  const stored = run ? storedModelOutput(run, key) : undefined;
  if (stored) return { value: stored.output as T, committed: false };
  throw new RunInactiveError(runId, run?.state ?? null);
}

/**
 * The model answer under `key`: the stored one when the run has it (no model call), else
 * `ask()`'s, committed before it is returned. Throws `RunInactiveError` (without asking) when
 * the run has no stored answer and is not `running`.
 */
export async function modelOutputOnce<T>(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  key: string,
  ask: () => Promise<{ value: T; providerId?: Id<'aip'> | null; model?: string | null }>,
  now: () => Date,
): Promise<{ value: T; fromStore: boolean }> {
  const run = await loadRun(db, scope, runId);
  const stored = run ? storedModelOutput(run, key) : undefined;
  if (stored) return { value: stored.output as T, fromStore: true };
  if (!run || run.state !== 'running') throw new RunInactiveError(runId, run?.state ?? null);
  const answer = await ask();
  const result = await commitModelOutput(db, scope, runId, key, answer, now());
  return { value: result.value, fromStore: !result.committed };
}

/**
 * Persists agent steps as they finish (`AgentPolicy.onStepFinish`) and, after a failure, the
 * completed steps the error carries (`AiRuntimeError.partial`). Step `i` is stored under the
 * key `<prefix>:<startIndex + i>`, so the two channels never duplicate a step. Use one
 * recorder per agent call; a resumed conversation uses a new prefix or a later `startIndex`.
 */
export function agentStepRecorder(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  now: () => Date,
  options: { prefix?: string; startIndex?: number } = {},
): {
  onStepFinish: (step: AgentStep) => Promise<void>;
  recordPartial: (error: unknown) => Promise<void>;
} {
  const prefix = options.prefix ?? 'agent';
  const start = options.startIndex ?? 0;
  let next = 0;
  const entry = (step: AgentStep, index: number): AgentStepEntry => ({
    kind: 'agent_step',
    key: `${prefix}:${start + index}`,
    index: start + index,
    text: step.text,
    toolCalls: step.toolCalls.map(({ toolCallId, toolName, input }) => ({
      toolCallId,
      toolName,
      input,
    })),
    toolResults: step.toolResults.map(({ toolCallId, toolName, output }) => ({
      toolCallId,
      toolName,
      output,
    })),
    at: now().toISOString(),
  });
  return {
    onStepFinish: async (step) => {
      const index = next;
      next += 1;
      await updateRun(db, scope, runId, { steps: [asStored(entry(step, index))] }, now());
    },
    recordPartial: async (error) => {
      const partial = error instanceof AiRuntimeError ? error.partial : undefined;
      if (!partial || partial.steps.length === 0) return;
      await updateRun(
        db,
        scope,
        runId,
        { steps: partial.steps.map((step, index) => asStored(entry(step, index))) },
        now(),
      );
    },
  };
}

/**
 * Records a run that failed before it could start (e.g. a chat request answered with a run id
 * at once), or marks the caller's running run failed. Never touches a finished run.
 */
export async function recordFailedRun(
  db: Executor,
  scope: RunScope,
  input: { id: Id<'run'>; initiator?: RunInitiator; skillKey?: string | null; errorCode: string },
  now: Date,
): Promise<void> {
  const initiator = input.initiator ?? 'user';
  await db
    .insert(aiRuns)
    .values(
      organizationScope(scope.organizationId).values({
        id: input.id,
        userId: scope.userId,
        initiator,
        ruleId: ruleOfInitiator(initiator),
        skillKey: input.skillKey ?? null,
        state: 'failed',
        errorCode: input.errorCode,
        startedAt: now,
        finishedAt: now,
        createdAt: now,
        updatedAt: now,
      }),
    )
    .onConflictDoNothing();
  await db
    .update(aiRuns)
    .set({ state: 'failed', errorCode: input.errorCode, finishedAt: now, updatedAt: now })
    .where(ownRun(scope, input.id, eq(aiRuns.state, 'running')));
}

/** The runtime call context of a run: `ai_usage` rows of its calls carry the run id. */
export function runCallContext(
  run: Pick<RunRow, 'id' | 'organizationId' | 'userId'>,
  extra: Omit<AiCallContext, 'organizationId' | 'userId' | 'runId'> = {},
): AiCallContext {
  return { ...extra, organizationId: run.organizationId, userId: run.userId, runId: run.id };
}
