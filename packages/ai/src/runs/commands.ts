// SPDX-License-Identifier: AGPL-3.0-only

// Issuing commands from a run: every command goes through the in-process runner as the run's user,
// with a deterministic id derived from the run and a stable step name (so a resumed run replays
// instead of applying twice), the run's origin and the change actor that fits who chose the action.
//
// The command is recorded in the run before it runs (`command` step and `command_ids`), so
// Activity links it to the run even when its origin is the automation, and after it ran
// (`command_result`), so its outcome outlives the command record's retention.
import { organizationScope } from '@cophrase/db';
import type { CommandResponse, Deployment } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type {
  CommandIdDeriver,
  CommandOutcome,
  CommandRunner,
  InternalProvenance,
  RequestContext,
} from '@cophrase/server';
import { aiRuns } from '../schema.ts';
import { eq, inArray } from 'drizzle-orm';
import {
  appendCommandIds,
  appendSteps,
  loadRun,
  ownRun,
  recordRunThreads,
  RunInactiveError,
  updateRun,
  type RunScope,
} from './lifecycle.ts';
import type { CommandResultStep, CommandStep, RunRow } from './steps.ts';

/**
 * Who chose the action, which decides the provenance:
 *
 * - `tool`: a model-chosen tool call. Origin `run:<runId>`, change actor `system:<runId>`.
 * - `automation`: a configured automation step (auto mode). Origin `automation:<ruleId>`,
 *   change actor `automation:<ruleId>`.
 * - `user`: the user accepted it (a proposal, an approved draft). Origin as the run's
 *   (`automation:<ruleId>` for an automation's run, else `run:<runId>`), change actor the user.
 * - `run` (default): the run's own output (labels from a labeling pass, a skill's draft). Origin
 *   and change actor as `automation` for an automation's run, else as `tool`.
 */
export type RunActorMode = 'run' | 'tool' | 'automation' | 'user';

/** The `internal` provenance of a command a run issues (see `RunActorMode`). */
export function runProvenance(
  run: Pick<RunRow, 'id' | 'ruleId'>,
  mode: RunActorMode = 'run',
  meta?: Readonly<Record<string, unknown>>,
): InternalProvenance {
  const automation = run.ruleId ? `automation:${run.ruleId}` : null;
  const own = `run:${run.id}`;
  const system = `system:${run.id}`;
  const base = (() => {
    switch (mode) {
      case 'tool':
        return { origin: own, changeActor: system };
      case 'automation':
        if (!automation) throw new Error('An automation step needs an automation run');
        return { origin: automation, changeActor: automation };
      case 'user':
        return { origin: automation ?? own };
      case 'run':
        return automation
          ? { origin: automation, changeActor: automation }
          : { origin: own, changeActor: system };
    }
  })();
  return meta ? { ...base, meta } : base;
}

/**
 * The request context a run's commands run under: the run's user. Runs and automations act with
 * a member's powers only, whatever the user's role: no admin or owner action is ever taken by AI.
 */
export function runRequestContext(
  run: Pick<RunRow, 'organizationId' | 'userId'>,
  deployment: Deployment,
): RequestContext {
  return {
    deployment,
    userId: run.userId,
    organizationId: run.organizationId,
    actor: `user:${run.userId}`,
    authMethod: deployment === 'embedded' ? 'local' : 'session',
    role: 'member',
  };
}

/** The server API a run needs to issue commands (`ModuleApi` and `JobContext` both have it). */
export interface RunCommandHost {
  runCommand: CommandRunner;
  deriveCommandId: CommandIdDeriver;
}

/** The deterministic id of a run's command at `step` (purpose first: `run`, run id, step). */
export function runCommandId(
  host: Pick<RunCommandHost, 'deriveCommandId'>,
  run: Pick<RunRow, 'id' | 'organizationId'>,
  step: string,
): Promise<Id<'cmd'>> {
  return host.deriveCommandId(run.organizationId, 'run', run.id, step);
}

export interface IssueRunCommand {
  /** Stable within the run (e.g. `label:<messageId>`, `step:2`, a tool call id). */
  step: string;
  type: string;
  /** Derived from the run's committed output only, so a resumed run sends the same payload. */
  payload: unknown;
  /** For commands that detect conflicts (a draft save). */
  expectedRevision?: number;
  /** The threads it acts on (Activity's links). */
  threadIds?: readonly Id<'thr'>[];
  mode?: RunActorMode;
  meta?: Readonly<Record<string, unknown>>;
  /** The caller's request context (a request); default the run's user (`runRequestContext`). */
  ctx?: RequestContext;
  /**
   * An ask across workspaces: the workspace of the mail the command acts on, where it runs as the
   * run's user. The run (and the command's record on it) stays in the run's own workspace.
   */
  workspace?: RequestContext;
  deployment?: Deployment;
  /**
   * Issue it also when the run has finished (`succeeded` or `failed`: a proposal accepted after
   * its run). Never for a cancelled or waiting run. Default false: only a `running` run issues.
   */
  afterFinish?: boolean;
}

/** States a run may issue commands in. */
const ISSUING: readonly RunRow['state'][] = ['running'];
const ISSUING_AFTER_FINISH: readonly RunRow['state'][] = ['running', 'succeeded', 'failed'];

/**
 * Issues one command for a run: records it in the run with its threads (refused with
 * `RunInactiveError` when the run may not issue, see `afterFinish`), checks the state again
 * right before running it, runs it through the in-process runner with the run's provenance, then
 * records its outcome. Call outside any open transaction. A repeated call for the same step
 * replays the stored response.
 *
 * A cancel that commits between the last check and the command's own transaction still lets
 * that one command apply (the window is the time to build its context); every later command of
 * the run is refused, and the applied one keeps its ordinary undo.
 */
export async function issueRunCommand(
  host: RunCommandHost,
  db: Executor,
  run: Pick<RunRow, 'id' | 'organizationId' | 'userId' | 'ruleId'>,
  command: IssueRunCommand,
  now: () => Date,
): Promise<CommandOutcome> {
  const scope: RunScope = { organizationId: run.organizationId, userId: run.userId };
  const commandId = await runCommandId(host, run, command.step);
  const key = `command:${command.step}`;
  const intent: CommandStep = {
    kind: 'command',
    key,
    commandId,
    type: command.type,
    threadIds: [...new Set(command.threadIds ?? [])],
    at: now().toISOString(),
  };
  const recorded = await db
    .update(aiRuns)
    .set({
      steps: appendSteps([intent]),
      commandIds: appendCommandIds([commandId]),
      updatedAt: now(),
    })
    .where(
      ownRun(
        scope,
        run.id,
        inArray(aiRuns.state, [...(command.afterFinish ? ISSUING_AFTER_FINISH : ISSUING)]),
      ),
    )
    .returning({ id: aiRuns.id });
  if (recorded.length === 0) {
    const current = await loadRun(db, scope, run.id);
    throw new RunInactiveError(run.id, current?.state ?? null);
  }
  await recordRunThreads(db, scope, run.id, intent.threadIds);
  const ctx = command.ctx ?? runRequestContext(run, command.deployment ?? 'remote');
  if (ctx.userId !== run.userId || ctx.organizationId !== run.organizationId) {
    throw new Error("A run's commands run as the run's user");
  }
  const [current] = await db
    .select({ state: aiRuns.state })
    .from(aiRuns)
    .where(organizationScope(ctx).where(aiRuns, ownRun(scope, run.id)));
  if (!current || !(command.afterFinish ? ISSUING_AFTER_FINISH : ISSUING).includes(current.state)) {
    throw new RunInactiveError(run.id, current?.state ?? null);
  }
  if (command.workspace && command.workspace.userId !== run.userId) {
    throw new Error("A run's commands run as the run's user");
  }
  const outcome = await host.runCommand(
    {
      id: commandId,
      type: command.type,
      payload: command.payload,
      ...(command.expectedRevision !== undefined
        ? { expectedRevision: command.expectedRevision }
        : {}),
    },
    command.workspace ?? ctx,
    runProvenance(run, command.mode, command.meta),
  );
  await recordCommandResult(db, scope, run.id, key, outcome.response, now());
  return outcome;
}

async function recordCommandResult(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  key: string,
  response: CommandResponse,
  now: Date,
): Promise<void> {
  const step: CommandResultStep = {
    kind: 'command_result',
    key,
    commandId: response.id,
    status: response.status,
    errorCode: response.status === 'rejected' ? response.error.code : null,
    at: now.toISOString(),
  };
  await updateRun(db, scope, runId, { steps: [step] }, now);
}

/** Whether the caller's run may still issue commands (`running`). */
export async function runIsActive(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
): Promise<boolean> {
  const [row] = await db
    .select({ state: aiRuns.state })
    .from(aiRuns)
    .where(ownRun(scope, runId, eq(aiRuns.state, 'running')));
  return row !== undefined;
}
