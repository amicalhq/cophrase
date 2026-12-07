// SPDX-License-Identifier: AGPL-3.0-only

// Labeling on the run lifecycle (`runs/`): a run per live pass over one message, per backfill
// batch and per teach, created with an idempotency key (`labeling:live:<messageId>`,
// `backfill:<jobId>`, `teach:<commandId>`) so a retry finds the same run (a failed one reopens, a
// cancelled one is refused). Each message's classify answer is committed under
// `classify:<messageId>` before any command derived from it (`modelOutputOnce`: a resumed run
// reads it back and never asks twice); label results carry the thread so Activity lists the run
// on it.
import type { LabelResult, RunState } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  areaStepsOf,
  modelOutputOnce,
  setRunState,
  storedModelOutput,
  updateRun,
  type RunRow,
  type RunScope,
} from '../runs/index.ts';

export const runKeys = {
  live: (messageId: Id<'msg'>) => `labeling:live:${messageId}`,
  backfill: (jobId: string) => `backfill:${jobId}`,
  teach: (commandId: Id<'cmd'>) => `teach:${commandId}`,
};

export type LabelingRun = RunRow;

/** One message's classify answer (the committed model output). */
export interface ClassifyStep {
  kind: 'classify';
  messageId: Id<'msg'>;
  providerId: Id<'aip'> | null;
  model: string | null;
  calls: number;
  /** Per asked label: p, or null when it failed (never a "no"). */
  answers: { labelId: Id<'lbl'>; p: number | null }[];
  /** Answers served from the cache (backfill and preview). */
  cached?: { labelId: Id<'lbl'>; p: number }[];
  errorCode?: string;
}

/** Filter labels that matched (no model call). */
export interface FilterStep {
  kind: 'labeling_filters';
  key: string;
  messageId: Id<'msg'>;
  labelIds: Id<'lbl'>[];
  [field: string]: unknown;
}

/** What a live pass applied (its stored outcome, for a retried event). */
export interface OutcomeStep {
  kind: 'labeling_outcome';
  key: string;
  messageId: Id<'msg'>;
  applied: Id<'lbl'>[];
  [field: string]: unknown;
}

const classifyKey = (messageId: Id<'msg'>) => `classify:${messageId}`;

export function scopeOf(run: Pick<RunRow, 'organizationId' | 'userId'>): RunScope {
  return { organizationId: run.organizationId, userId: run.userId };
}

/** The committed classify answer of a message, if the run has one. */
export function storedClassify(run: RunRow, messageId: Id<'msg'>): ClassifyStep | undefined {
  return storedModelOutput(run, classifyKey(messageId))?.output as ClassifyStep | undefined;
}

/** The message's classify answer: the stored one, else `ask()`'s, committed before it returns. */
export async function classifyOnce(
  db: Executor,
  run: RunRow,
  messageId: Id<'msg'>,
  ask: () => Promise<ClassifyStep>,
  now: () => Date,
): Promise<{ step: ClassifyStep; fromStore: boolean }> {
  const { value, fromStore } = await modelOutputOnce(
    db,
    scopeOf(run),
    run.id,
    classifyKey(messageId),
    async () => {
      const step = await ask();
      return { value: step, providerId: step.providerId, model: step.model };
    },
    now,
  );
  return { step: value, fromStore };
}

export async function recordFilters(
  db: Executor,
  run: RunRow,
  messageId: Id<'msg'>,
  labelIds: Id<'lbl'>[],
  now: Date,
): Promise<void> {
  const step: FilterStep = {
    kind: 'labeling_filters',
    key: `filters:${messageId}`,
    messageId,
    labelIds,
  };
  await updateRun(db, scopeOf(run), run.id, { steps: [step] }, now);
}

export function storedFilterStep(run: RunRow, messageId: Id<'msg'>): FilterStep | undefined {
  return areaStepsOf<FilterStep>(run, 'labeling_filters').find(
    (step) => step.messageId === messageId,
  );
}

export async function recordOutcome(
  db: Executor,
  run: RunRow,
  messageId: Id<'msg'>,
  applied: Id<'lbl'>[],
  now: Date,
  /** Labels applied on a later attempt: one step per set (see `lateStep`). */
  late?: string,
): Promise<void> {
  const step: OutcomeStep = {
    kind: 'labeling_outcome',
    key: late ? `outcome:${messageId}:${late}` : `outcome:${messageId}`,
    messageId,
    applied,
  };
  await updateRun(db, scopeOf(run), run.id, { steps: [step] }, now);
}

/** The labels a live pass applied, or undefined before its first apply was recorded. */
export function storedApplied(run: RunRow, messageId: Id<'msg'>): Id<'lbl'>[] | undefined {
  const steps = areaStepsOf<OutcomeStep>(run, 'labeling_outcome').filter(
    (step) => step.messageId === messageId,
  );
  return steps.length > 0 ? steps.flatMap((step) => step.applied) : undefined;
}

/** Writes the run's label results and moves it to its final state. */
export async function finishRun(
  db: Executor,
  run: Pick<RunRow, 'id' | 'organizationId' | 'userId'>,
  update: {
    state: Extract<RunState, 'succeeded' | 'failed'>;
    errorCode?: string | null;
    labelResults?: LabelResult[];
    now: Date;
  },
): Promise<void> {
  const scope = scopeOf(run);
  if (update.labelResults) {
    await updateRun(db, scope, run.id, { labelResults: update.labelResults }, update.now);
  }
  await setRunState(db, scope, run.id, update.state, update.now, {
    errorCode: update.errorCode ?? null,
  });
}
