// SPDX-License-Identifier: AGPL-3.0-only

// The labeling pass: filter labels, the classify request builder, thresholds, the classify cache,
// preview, teach, backfill and label presets. This folder's part of the `ai` module (see
// ../contribution.ts). The pipeline (block A) calls `labelMessages` for new mail.
import type { LabelPresetList } from '@cophrase/contracts';
import type { AiPart } from '../contribution.ts';
import { resumeHooks } from '../runtime/paused.ts';
import {
  AI_BACKFILL_JOB,
  backfillCommand,
  backfillJob,
  backfillResumeHook,
  cancelBackfillCommand,
} from './backfill.ts';
import { previewRoutes } from './preview.ts';
import { LABEL_PRESETS, labelPresetRegistry } from './presets.ts';
import { teachCommand } from './teach.ts';

export const labelingPart: AiPart = (deps) => {
  // Paused backfill batches run again when AI resumes.
  resumeHooks(deps).push(backfillResumeHook(deps));
  return labelingContribution(deps);
};

const labelingContribution: AiPart = (deps) => ({
  commands: [backfillCommand(deps), cancelBackfillCommand, teachCommand(deps)],
  jobs: { [AI_BACKFILL_JOB]: backfillJob(deps) },
  labelPresets: LABEL_PRESETS,
  routes: (api) => {
    api.fastify.get(
      '/v1/ai/labels/presets',
      { config: { apiScope: 'read', summary: 'AI label presets' } },
      (): LabelPresetList => labelPresetRegistry(api.fastify.cophrase.modules),
    );
    previewRoutes(deps)(api);
  },
});

export {
  AI_BACKFILL_JOB,
  BACKFILL_BATCH,
  cancelBackfill,
  estimateRequestTokens,
} from './backfill.ts';
export { DEFERRED_CODES } from './ask.ts';
export { CACHE_TTL_DAYS, pruneCache } from './cache.ts';
export { bodyLoader } from './body.ts';
export {
  BODY_UNAVAILABLE,
  FilterEvaluator,
  matchingFilterLabels,
  type BodyLoader,
  type EvaluationContext,
  type Truth,
} from './filters.ts';
export { LABEL_PRESETS, labelPresetRegistry } from './presets.ts';
export { buildClassifyRequest, contentHash, questionHash, requestExamples } from './request.ts';
export { labelMessages, type LabelMessageOutcome, type LabelMessagesInput } from './pass.ts';
export type { CommandHost } from './apply.ts';
