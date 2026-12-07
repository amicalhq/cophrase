// SPDX-License-Identifier: AGPL-3.0-only

// Model calls: tier resolution and fallback, structured, text, agent and classify calls, embedding calls, safety ceilings, usage recording and the AI paused state.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { pauseExpiryJob, PAUSE_EXPIRY_JOB } from './paused.ts';
import { resumeCommand } from './resume.ts';
import { aiStateEntity } from './state.ts';
import { PRUNE_USAGE_JOB, pruneUsageJob } from './usage-retention.ts';

export const runtimePart: AiPart = (deps) => ({
  commands: [resumeCommand(deps)],
  entities: [aiStateEntity],
  jobs: { [PAUSE_EXPIRY_JOB]: pauseExpiryJob(deps), [PRUNE_USAGE_JOB]: pruneUsageJob() },
});

export {
  PRUNE_USAGE_JOB,
  pruneUsage,
  pruneUsageJob,
  USAGE_RETENTION_MONTHS,
  usageCutoff,
} from './usage-retention.ts';

export {
  bodyText,
  CHARS_PER_TOKEN,
  classifyRequestTokens,
  createRunTrust,
  defuseMarkers,
  estimateTokens,
  fitChatHistory,
  fitClassifyRequest,
  fitThreadContext,
  htmlToText,
  stripQuotedText,
  truncateToTokens,
  untrustedContent,
  UNTRUSTED_NOTICE,
  untrustedBoundary,
  wrapUntrusted,
  type ContextMessage,
  type RunTrust,
} from './budget.ts';
export {
  parseClassifyAnswers,
  type ClassifyFailure,
  type ClassifyLabelResult,
} from './classify.ts';
export {
  AiRuntimeError,
  safeCause,
  vendorErrorKind,
  vendorRefusedModel,
  type AiErrorCode,
  type SafeCause,
  type VendorErrorKind,
} from './errors.ts';
export { embedTexts, type EmbedContext, type EmbedResult, type EmbedTarget } from './embed.ts';
export {
  effectiveAiState,
  PAUSE_EXPIRY_JOB,
  pauseExpiryJob,
  resumeHooks,
  type ResumeHook,
} from './paused.ts';
export {
  aiRuntime,
  approvalResponse,
  CLASSIFY_OUTPUT_SCHEMA,
  createAiRuntime,
  isApprovedCall,
  promptTokens,
  type AgentPartial,
  type AgentPendingCall,
  type AgentPolicy,
  type AgentResult,
  type AgentStep,
  type AgentToolCall,
  type AiCallContext,
  type AiCallResult,
  type AiPrompt,
  type AiRuntime,
  type ClassifyOutcome,
  type StructuredOptions,
} from './runtime.ts';
export {
  restoreOptional,
  strictJsonSchema,
  strictOutput,
  strictSchemaProblems,
  zodJsonSchema,
  type JsonSchemaNode,
} from './strict-schema.ts';
export { localDay, loadAiSettings, tierCandidates, tierModel } from './settings.ts';
export { clearAiPause, pauseAi, readAiState, toAiState } from './state.ts';
export { dailyEmbeddingTokens, dailyUsage, recordUsage } from './usage.ts';
