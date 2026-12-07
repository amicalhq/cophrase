// SPDX-License-Identifier: AGPL-3.0-only

// The approval policy, per-skill always-allow, untrusted-content floors, the decision command,
// resuming waiting runs, and the approvals listing.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { decideRunCommand } from './decide.ts';
import { RUN_RESUME_JOB, runResumeJob } from './resume.ts';
import { policyRoutes } from './routes.ts';

export const policyPart: AiPart = (deps) => ({
  commands: [decideRunCommand(deps)],
  jobs: { [RUN_RESUME_JOB]: runResumeJob(deps) },
  routes: policyRoutes(deps),
});

export { agentTools, toolRegistry, type AgentTools, type AgentToolsInput } from './agent.ts';
export { decideRunCommand, type DecideRunResult } from './decide.ts';
export {
  BULK_THREAD_LIMIT,
  createDecider,
  evaluateCall,
  type CallVerdict,
  type Decider,
  type PolicyContext,
} from './policy.ts';
export {
  CHAT_SEQ_PER_SEGMENT,
  DENIED_REASON,
  resumeAskRun,
  RUN_RESUME_JOB,
  runResumeJob,
  type ResumeOutcome,
  type ResumePublish,
  type ResumeRef,
} from './resume.ts';
export { policyRoutes } from './routes.ts';
