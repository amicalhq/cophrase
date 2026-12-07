// SPDX-License-Identifier: AGPL-3.0-only

// Scheduled automations: next run times in the schedule's zone (croner, DST-correct), the
// missed-run policy and the per-organization scheduler job.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { AI_SCHEDULER_JOB } from '../ids.ts';
import { schedulerJob } from './job.ts';

export const schedulerPart: AiPart = (deps) => ({
  jobs: { [AI_SCHEDULER_JOB]: schedulerJob(deps) },
});

export {
  ensureSchedulerTx,
  orphanedSchedulers,
  runScheduler,
  SCHEDULE_DEFERRED_RETRY_MS,
  schedulerJob,
  type SchedulerRunResult,
} from './job.ts';
export {
  cronPattern,
  decideSlot,
  MISSED_RUN_GRACE_MS,
  nextLocalTime,
  nextSlot,
  scheduleProblem,
  scheduleZone,
  SPACING_CHECK_SLOTS,
  type ScheduleProblem,
  type SlotDecision,
} from './schedule.ts';
