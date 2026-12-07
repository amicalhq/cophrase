// SPDX-License-Identifier: AGPL-3.0-only

// The automation step-kind registry: one entry per `AutomationStep` kind, each from its own file
// in `steps/`, with
//
// - `validate`: refuses a step the automation's owner cannot use (throws a `ServerError`), called
//   by `checkDefinition` on create and update, and on compiled drafts;
// - `needsThread`: a step that acts on the triggering thread is skipped (`no_thread`) on a run
//   without one (a schedule, a manual run without a thread);
// - `plan`: what the step becomes for one run (a mail command, a notification, a skill run, or
//   the kind's own `step` action), resolved once and committed to the run before anything acts;
// - `run`: runs a planned action the kind owns (`skill` for `runSkill`, `step` actions for its
//   own kind). Commands and notifications are run by `execute.ts` the same way for every kind
//   (issued in `auto`, proposed in `suggest`; notified once per run and step).
//
// The map is typed over every step kind, so a kind added to the contract fails to compile until
// it has an entry here. Webhook steps (`steps/webhook.ts`) and the `actions` output of run-skill
// steps (`steps/run-skill.ts`, `steps/actions.ts`) are filled in by their own packages without
// editing `plan.ts`, `execute.ts` or this file.
import type { AutomationMode, AutomationStep, AutomationTrigger } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';
import type { MessageFacts } from '../labeling/facts.ts';
import type { NewProposal } from '../proposals/repository.ts';
import type { RunRow } from '../runs/index.ts';
import type { ExecuteOptions } from './execute.ts';
import type { ActionOutcome } from './outcome.ts';
import type { AutomationPlan, PlannedAction } from './plan.ts';
import type { RuleRow } from './repository.ts';
import { labelStep } from './steps/label.ts';
import {
  archiveStep,
  markReadStep,
  setReminderStep,
  snoozeStep,
  starStep,
} from './steps/mail-commands.ts';
import { notifyStep } from './steps/notify.ts';
import { runSkillStep } from './steps/run-skill.ts';
import { webhookStep } from './steps/webhook.ts';

export type StepKindName = AutomationStep['kind'];
export type StepOf<K extends StepKindName> = Extract<AutomationStep, { kind: K }>;

/** What `validate` sees: the definition being saved, read inside its command's transaction. */
export interface StepValidation {
  tx: Executor;
  /** The automation's owner (the caller of create or update; the compiling user for drafts). */
  ctx: RequestContext;
  trigger: AutomationTrigger;
  /** The step's position in the definition. */
  index: number;
  now: Date;
  /**
   * Shared by every step of one `checkDefinition` call, so reads several steps need (the
   * owner's readable mailboxes) run once: `memo(key, load)`.
   */
  memo: StepValidationMemo;
}

/** Runs `load` once per key for one definition check and returns the same promise after. */
export type StepValidationMemo = <T>(key: string, load: () => Promise<T>) => Promise<T>;

/** A fresh memo for one definition check. */
export function validationMemo(): StepValidationMemo {
  const values = new Map<string, Promise<unknown>>();
  return <T>(key: string, load: () => Promise<T>): Promise<T> => {
    let value = values.get(key) as Promise<T> | undefined;
    if (!value) {
      value = load();
      values.set(key, value);
    }
    return value;
  };
}

/** What `plan` sees: the run's target as re-read when the plan was made. */
export interface StepPlanning {
  db: Executor;
  /** The automation; null when a skill run outside automations plans step vocabulary. */
  ruleId: Id<'rul'> | null;
  ownerId: Id<'usr'>;
  organizationId: ScopeOrganizationId;
  index: number;
  mode: AutomationMode;
  /** The triggering thread; never null for a kind with `needsThread`. */
  thread: Id<'thr'> | null;
  facts: MessageFacts | null;
  now: Date;
  /** The owner's zone (snooze "until" times). */
  zone: string;
}

/** What `run` sees: the run and its committed plan. */
export interface StepRunning {
  deps: AiDeps;
  plan: AutomationPlan;
  rule: RuleRow;
  run: RunRow;
  ctx: RequestContext;
  options: ExecuteOptions;
  /** Proposals this attempt makes (inserted together after the steps, in `suggest` mode). */
  proposals: NewProposal[];
  now: () => Date;
}

export interface StepKind<K extends StepKindName> {
  needsThread: (step: StepOf<K>) => boolean;
  validate?: (step: StepOf<K>, input: StepValidation) => Promise<void> | void;
  plan: (step: StepOf<K>, input: StepPlanning) => PlannedAction | Promise<PlannedAction>;
  run?: (action: PlannedAction, input: StepRunning) => Promise<ActionOutcome>;
}

export type StepKindRegistry = { readonly [K in StepKindName]: StepKind<K> };

export const STEP_KINDS: StepKindRegistry = {
  label: labelStep,
  archive: archiveStep,
  snooze: snoozeStep,
  markRead: markReadStep,
  star: starStep,
  setReminder: setReminderStep,
  notify: notifyStep,
  runSkill: runSkillStep,
  webhook: webhookStep,
};

/**
 * The registry entry of a step (one cast: TypeScript cannot correlate the kind and the step), or
 * undefined for a kind this build does not know (a stored plan or definition that names one).
 */
export function stepKindOf<S extends AutomationStep>(step: S): StepKind<S['kind']> | undefined {
  return (STEP_KINDS as Partial<Record<string, unknown>>)[step.kind] as
    StepKind<S['kind']> | undefined;
}

/** The registry entry that runs a planned action, or null for one `execute.ts` runs itself. */
export function runnerOf(action: PlannedAction): StepKind<StepKindName>['run'] | null {
  switch (action.kind) {
    case 'skill':
      return STEP_KINDS.runSkill.run ?? null;
    case 'step':
      // An unknown stored kind has no runner: the step fails (`unsupported_step`).
      return (
        (STEP_KINDS as Partial<Record<string, StepKind<StepKindName>>>)[action.step]?.run ?? null
      );
    default:
      return null;
  }
}

/**
 * Plans one step: `unsupported` for a kind this build does not know, `no_thread` when it needs a
 * thread the run does not have.
 */
export async function planStep(step: AutomationStep, input: StepPlanning): Promise<PlannedAction> {
  const kind = stepKindOf(step);
  if (!kind) return { index: input.index, kind: 'skip', step: step.kind, reason: 'unsupported' };
  if (kind.needsThread(step) && !input.thread) {
    return { index: input.index, kind: 'skip', step: step.kind, reason: 'no_thread' };
  }
  return kind.plan(step, input);
}
