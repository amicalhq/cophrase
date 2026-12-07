// SPDX-License-Identifier: AGPL-3.0-only

// The per-mailbox drain of domain events: claims, ordering, re-claim and resume from stored
// answers; the resume hook (3-day skip) and the self-healing job.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { AI_HEAL_JOB, AI_PIPELINE_JOB } from '../ids.ts';
import { resumeHooks } from '../runtime/paused.ts';
import { pipelineJob } from './drain.ts';
import { healJob } from './heal.ts';
import { pipelineResumeHook } from './resume.ts';

export const pipelinePart: AiPart = (deps) => {
  resumeHooks(deps).push(pipelineResumeHook(deps));
  return {
    jobs: { [AI_PIPELINE_JOB]: pipelineJob(deps), [AI_HEAL_JOB]: healJob(deps) },
  };
};

export {
  DRAIN_BATCH,
  DRAIN_EVENTS_PER_RUN,
  drainMailbox,
  pipelineJob,
  type DrainInput,
  type DrainResult,
} from './drain.ts';
export {
  BACKLOG_MAX_PENDING,
  BODY_RETRY_DELAYS_MS,
  claimEvents,
  EVENT_MAX_AGE_MS,
  EVENT_MAX_ATTEMPTS,
  mailboxKey,
  orphanedDrains,
  pruneSettledEvents,
  SETTLED_RETENTION_MS,
} from './events.ts';
export { heal, HEAL_EVERY_MS, healJob, type HealResult } from './heal.ts';
export { pipelineResumeHook } from './resume.ts';
