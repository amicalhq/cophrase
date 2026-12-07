// SPDX-License-Identifier: AGPL-3.0-only

// The shared format of `ai_runs.steps`: an append-only list of entries, each with a `kind`.
// The run lifecycle writes the core kinds below; an area may append its own kinds (a skill's
// context and output, a chat's turns) as long as they carry a `kind` that is not a core one.
//
// Entries that must be written once per run (a model answer, a command) carry a `key`, unique
// per kind within the run: appending an entry whose kind and key already exist is a no-op, so
// a resumed run can repeat its work without duplicating its record.
import type {
  ActivityTrigger,
  ApprovalPreview,
  ApprovalReason,
  ToolEffect,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { aiRuns } from '../schema.ts';

export type RunRow = typeof aiRuns.$inferSelect;

/** Why the run started (Activity's trigger), when the initiator alone does not say. */
export interface TriggerStep {
  kind: 'trigger';
  trigger: ActivityTrigger;
  at: string;
}

/**
 * A model answer (classify answers, generated text, tool-call plan), committed in its own
 * statement before any command derived from it runs. A resumed run reads it instead of asking
 * the model again.
 */
export interface ModelStep {
  kind: 'model';
  key: string;
  output: unknown;
  providerId: Id<'aip'> | null;
  model: string | null;
  at: string;
}

/** One completed agent step (`AgentPolicy.onStepFinish`, or `AiRuntimeError.partial`). */
export interface AgentStepEntry {
  kind: 'agent_step';
  key: string;
  index: number;
  text: string;
  toolCalls: { toolCallId: string; toolName: string; input: unknown }[];
  toolResults: { toolCallId: string; toolName: string; output: unknown }[];
  at: string;
}

/** A command the run is about to issue (written before it runs, with its deterministic id). */
export interface CommandStep {
  kind: 'command';
  key: string;
  commandId: Id<'cmd'>;
  type: string;
  /** The threads the command acts on, as the issuer knows them (Activity's thread links). */
  threadIds: Id<'thr'>[];
  at: string;
}

/** How the command ended (kept after the command record is pruned). */
export interface CommandResultStep {
  kind: 'command_result';
  key: string;
  commandId: Id<'cmd'>;
  status: 'applied' | 'rejected';
  errorCode: string | null;
  at: string;
}

/** A model-chosen call waiting for the user (the run is `waiting_for_approval`). */
export interface ApprovalStep {
  kind: 'approval';
  key: string;
  callId: string;
  toolKey: string;
  input: unknown;
  effect: ToolEffect;
  reason: ApprovalReason;
  /** What the call acts on as read when it asked (a draft's content); the approval holds for it only. */
  preview?: ApprovalPreview;
  /** The model's tool call id (binds the approval to the call the SDK runs). */
  toolCallId?: string;
  expiresAt: string;
  at: string;
}

/** The user's answer to an approval. */
export interface DecisionStep {
  kind: 'decision';
  key: string;
  callId: string;
  approve: boolean;
  at: string;
}

export type CoreRunStep =
  | TriggerStep
  | ModelStep
  | AgentStepEntry
  | CommandStep
  | CommandResultStep
  | ApprovalStep
  | DecisionStep;

export type CoreStepKind = CoreRunStep['kind'];

export const CORE_STEP_KINDS: readonly CoreStepKind[] = [
  'trigger',
  'model',
  'agent_step',
  'command',
  'command_result',
  'approval',
  'decision',
];

/** An area's own entry (e.g. a skill's `output`); its kind must not be a core one. */
export interface AreaRunStep {
  kind: string;
  key?: string;
  [field: string]: unknown;
}

export type RunStep = CoreRunStep | AreaRunStep;

/** A run's core steps of one kind, in order. */
export function stepsOf<K extends CoreStepKind>(
  row: Pick<RunRow, 'steps'>,
  kind: K,
): Extract<CoreRunStep, { kind: K }>[] {
  return (row.steps as RunStep[]).filter(
    (step): step is Extract<CoreRunStep, { kind: K }> => step.kind === kind,
  );
}

/** A run's area steps of one kind (typed by the caller). */
export function areaStepsOf<T extends AreaRunStep>(row: Pick<RunRow, 'steps'>, kind: string): T[] {
  return (row.steps as RunStep[]).filter((step) => step.kind === kind) as T[];
}

/** The committed model answer under `key`, if any. */
export function storedModelOutput(row: Pick<RunRow, 'steps'>, key: string): ModelStep | undefined {
  return stepsOf(row, 'model').find((step) => step.key === key);
}

/** Approvals still waiting for a decision. */
export function pendingApprovals(row: Pick<RunRow, 'steps'>): ApprovalStep[] {
  const decided = new Set(stepsOf(row, 'decision').map((step) => step.callId));
  return stepsOf(row, 'approval').filter((step) => !decided.has(step.callId));
}
