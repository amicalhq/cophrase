// SPDX-License-Identifier: AGPL-3.0-only

// Run lifecycle: runs created before the first model call, model output committed before commands, origins and change actors.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
//
// For the other areas (skills, labeling, automations, tools):
//
//   const { run } = await createRun(db, scope, { id, initiator, trigger, skill, tier, inputRefs }, now);
//   const { value } = await modelOutputOnce(db, scope, run.id, 'answer', () =>
//     runtime.structured(runCallContext(run), tier, schema, prompt), clock);
//   await issueRunCommand(host, db, run, { step: 'label:<msg>', type, payload, threadIds }, clock);
//   await setRunState(db, scope, run.id, 'succeeded', now);
import type { AiPart } from '../contribution.ts';
import { approvalsExpireJob } from './approval-expiry.ts';
import { APPROVALS_EXPIRE_JOB } from './approvals.ts';
import { cancelRunCommand } from './cancel.ts';
import { reportOutputCommand } from './report.ts';

export const runsPart: AiPart = (deps) => ({
  commands: [cancelRunCommand(deps), reportOutputCommand(deps)],
  jobs: { [APPROVALS_EXPIRE_JOB]: approvalsExpireJob(deps) },
});

export { approvalsExpireJob, expireApprovals } from './approval-expiry.ts';
export {
  APPROVALS_EXPIRE_EVERY_MS,
  APPROVALS_EXPIRE_JOB,
  decideApproval,
  listPendingApprovals,
  waitForApproval,
  type PendingCall,
} from './approvals.ts';
export {
  issueRunCommand,
  runCommandId,
  runIsActive,
  runProvenance,
  runRequestContext,
  type IssueRunCommand,
  type RunActorMode,
  type RunCommandHost,
} from './commands.ts';
export {
  agentStepRecorder,
  commitModelOutput,
  createRun,
  loadRun,
  loadRunByKey,
  lockActiveRun,
  modelOutputOnce,
  recordFailedRun,
  recordRunThreads,
  ruleOfInitiator,
  runCallContext,
  RunInactiveError,
  setRunState,
  threadIdsOf,
  updateRun,
  type CreateRunInput,
  type CreateRunOptions,
  type RunPatch,
  type RunScope,
} from './lifecycle.ts';
export {
  areaStepsOf,
  CORE_STEP_KINDS,
  pendingApprovals,
  stepsOf,
  storedModelOutput,
  type AgentStepEntry,
  type ApprovalStep,
  type AreaRunStep,
  type CommandResultStep,
  type CommandStep,
  type CoreRunStep,
  type CoreStepKind,
  type DecisionStep,
  type ModelStep,
  type RunRow,
  type RunStep,
  type TriggerStep,
} from './steps.ts';
export { abortRun, assertRunActive, registerRunAbort, type RunAbort } from './abort.ts';
