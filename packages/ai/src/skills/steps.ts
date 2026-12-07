// SPDX-License-Identifier: AGPL-3.0-only

// The skill area's own entries in `ai_runs.steps` (kinds `context`, `output`, `draft`, `brief`,
// `chat`), written beside the run lifecycle's core kinds (see ../runs/steps.ts), and the start of
// a skill run through the shared lifecycle (../runs/lifecycle.ts).
import { organizationScope } from '@cophrase/db';
import type { ModelTier, RunState } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ModelMessage } from 'ai';
import { desc, eq, sql } from 'drizzle-orm';
import {
  createRun,
  loadRun,
  RunInactiveError,
  setRunState,
  updateRun,
  type RunPatch,
  type RunScope,
} from '../runs/lifecycle.ts';
import { areaStepsOf, type RunRow } from '../runs/steps.ts';
import { aiRuns } from '../schema.ts';
import type { ResolvedSkill } from './registry.ts';
import type { SkillActionResult } from '../automations/steps/actions.ts';

/** One entry of `ai_runs.steps` written by skills. */
export type SkillRunStep =
  | {
      kind: 'context';
      /** The run read mail or other untrusted content (sticky run metadata, never from text). */
      untrusted: boolean;
      notes: string[];
      /** Summarize: what the output depends on (thread, its messages, skill, instruction). */
      fingerprint?: string;
      /** Draft reply: the message replied to (a resumed run replies to the same one). */
      parentMessageId?: Id<'msg'>;
      /** Summarize answered from an earlier run of the unchanged thread. */
      reusedFrom?: Id<'run'>;
    }
  | {
      kind: 'output';
      /** `json` and `actions`: the parsed answer as JSON text. */
      output: 'text' | 'draft' | 'brief' | 'json' | 'actions';
      text: string;
      /** Ask AI: the citations of tool results (tags the model saw), beside the context's. */
      citations?: { tag: string; citation: unknown }[];
    }
  | { kind: 'draft'; draftId: Id<'drf'>; commandIds: Id<'cmd'>[] }
  | { kind: 'brief'; briefId: Id<'brf'> }
  /** `actions` output: what became of each model-chosen action (automations/steps/actions.ts). */
  | { kind: 'actions'; results: SkillActionResult[] }
  /**
   * Ask AI: what the agent was given and answered, so a run waiting for approval resumes from
   * the run row (never from history the client sends again): the fitted conversation (context
   * message included), the response messages, the pending calls with their inputs, and the
   * run's trust.
   */
  | {
      kind: 'chat';
      skillKey: string;
      /** The thread the chat was invoked on (null: none), for the "other thread" floor. */
      threadId?: Id<'thr'> | null;
      turns: ModelMessage[];
      responseMessages: ModelMessage[];
      pending: { approvalId: string; toolCallId: string; toolName: string; input: unknown }[];
      untrusted: boolean;
      finish: 'done' | 'approval' | 'step_limit';
      /**
       * An ask across workspaces (cross-workspace/ask.ts) and the provider chosen for it, which a
       * resume keeps. The workspaces themselves are read again when it resumes.
       */
      crossWorkspace?: {
        provider: { kind: 'source'; sourceId: string; organizationId: Id<'org'> } | { kind: 'own' };
      };
    };

/** A run's skill steps of one kind, in order. */
export function skillStepsOf<K extends SkillRunStep['kind']>(
  row: Pick<RunRow, 'steps'>,
  kind: K,
): Extract<SkillRunStep, { kind: K }>[] {
  return areaStepsOf(row, kind) as unknown as Extract<SkillRunStep, { kind: K }>[];
}

export interface StartSkillRunInput {
  /** `user` or `automation:<ruleId>` (the rule id is taken from it). */
  initiator: 'user' | `automation:rul_${string}`;
  skill: ResolvedSkill;
  tier: ModelTier;
  id?: Id<'run'>;
  /** Keys of the prompt layers the run included (`layers/`), kept in its skill snapshot. */
  layers?: readonly string[];
}

/**
 * Creates the skill run, or returns the caller's existing run with this id (a retry resumes from
 * what it stored; a failed run is running again). A run id of another user, initiator or skill
 * is refused `conflict`, and so is a cancelled run (`createRun` never reopens one).
 */
export async function startSkillRun(
  db: Executor,
  scope: RunScope,
  input: StartSkillRunInput,
  now: Date,
): Promise<RunRow> {
  const { run } = await createRun(
    db,
    scope,
    {
      ...(input.id ? { id: input.id } : {}),
      initiator: input.initiator,
      skill: {
        key: input.skill.key,
        id: input.skill.id,
        revision: input.skill.revision,
        snapshot: {
          prompt: input.skill.prompt,
          config: input.skill.config,
          layers: [...(input.layers ?? [])],
        },
      },
      tier: input.tier,
    },
    now,
  );
  return run;
}

/**
 * Appends a skill run's steps and fields (`updateRun`) while it is `running` (otherwise
 * `RunInactiveError`: a run cancelled mid-flight stores no output and derives nothing from it),
 * then moves it to `state` when given (`setRunState`: only along allowed transitions, so a
 * cancelled run stays cancelled).
 */
export async function updateSkillRun(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  patch: Omit<RunPatch, 'steps'> & {
    steps?: SkillRunStep[];
    state?: Exclude<RunState, 'running'>;
    errorCode?: string | null;
  },
  now: Date,
): Promise<void> {
  const { state, errorCode, ...fields } = patch;
  if (Object.keys(fields).length > 0) {
    const written = await updateRun(db, scope, runId, fields, now, { states: ['running'] });
    if (!written) {
      const run = await loadRun(db, scope, runId);
      throw new RunInactiveError(runId, run?.state ?? null);
    }
  }
  if (state) await setRunState(db, scope, runId, state, now, { errorCode: errorCode ?? null });
}

/**
 * The text of the newest succeeded run of `skillKey` for the user whose context step carried
 * this fingerprint (summarize reuses its last run while the thread is unchanged).
 */
export async function reusableOutput(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  skillKey: string,
  fingerprint: string,
): Promise<{ runId: Id<'run'>; text: string } | null> {
  const contains = JSON.stringify([{ kind: 'context', fingerprint }]);
  const [row] = await db
    .select({ id: aiRuns.id, steps: aiRuns.steps })
    .from(aiRuns)
    .where(
      organizationScope(ctx.organizationId).where(
        aiRuns,
        eq(aiRuns.userId, ctx.userId),
        eq(aiRuns.skillKey, skillKey),
        eq(aiRuns.state, 'succeeded'),
        sql`${aiRuns.steps} @> ${contains}::jsonb`,
      ),
    )
    .orderBy(desc(aiRuns.startedAt))
    .limit(1);
  if (!row) return null;
  const output = skillStepsOf(row, 'output')[0];
  return output ? { runId: row.id, text: output.text } : null;
}
