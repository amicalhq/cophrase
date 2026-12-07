// SPDX-License-Identifier: AGPL-3.0-only

// The `ai` server module: bring-your-own model providers, AI labels, automations, skills, tools
// with an approval policy, and runs with a read-only Activity log.
import type { MigrationModule } from '@cophrase/db';
import { fileURLToPath } from 'node:url';
import { AI_MODULE_ID } from './ids.ts';

export {
  AI_HEAL_JOB,
  AI_MODULE_ID,
  AI_PIPELINE_JOB,
  AI_SCHEDULER_JOB,
  AI_SCHEMA,
  AI_WEBHOOK_JOB,
} from './ids.ts';
export { aiDomainEventSink } from './domain-events.ts';
/** The vendor model adapters (OpenAI, Anthropic, OpenAI-compatible) for composition. */
export { vendorAdapters } from './providers/index.ts';
/** A command creating provider rows, for a part that adds one (`ai.provider.create` is one). */
export { providerCreateCommand, type ProviderCreateSpec } from './providers/commands.ts';

/**
 * The module's migrations (schema `ai`, after `mail`). The server module passes the same folder
 * as `migrations: { schema, folder }` with `requires.modules: ['mail']`.
 */
export const aiMigrations: MigrationModule = {
  id: AI_MODULE_ID,
  migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
  requires: ['mail'],
};

export {
  type AiAdapters,
  type ClassifyAdapter,
  type ClassifyAdapterFactory,
  type ClassifyCallOptions,
  type ClassifyResult,
  type EmbeddingModelOptions,
  type LanguageModelOptions,
  type ModelAdapter,
  type ResolvedProvider,
  type TokenUsage,
} from './adapters.ts';
export {
  emptyPart,
  type AiContribution,
  type AiDeps,
  type AiModuleOptions,
  type AiPart,
} from './contribution.ts';
export { AI_PARTS, createAiModule, mergeParts, type AiComposition } from './module.ts';
export {
  AI_BACKFILL_JOB,
  LABEL_PRESETS,
  labelMessages,
  type CommandHost,
  type LabelMessageOutcome,
  type LabelMessagesInput,
} from './labeling/index.ts';
/** Usage rows are kept 13 months (a daily job on the job clock). */
export {
  PRUNE_USAGE_JOB,
  pruneUsage,
  USAGE_RETENTION_MONTHS,
  usageCutoff,
} from './runtime/usage-retention.ts';
/** The job that continues an Ask AI run once its approvals were decided (test harnesses run it). */
export { RUN_RESUME_JOB, runResumeJob } from './policy/index.ts';
export {
  MCP_REGISTRY_KEYS,
  STAR_THREAD_TOOL,
  createMcpToolRunner,
  resumeMcpRun,
} from './mcp/runner.ts';
/** Providers a module adds beside people's own (provider-sources.ts). */
export {
  PROVIDER_SOURCE_ID_FORMAT,
  pickSourceWorkspace,
  sourceOfRow,
  sourceProviderId,
  syncSourceProvider,
  type Admission,
  type AdmissionRequest,
  type ProviderSource,
  type SourceCall,
  type SourceFailure,
  type WorkspacePickInput,
} from './provider-sources.ts';
export type { UsageTier } from './schema.ts';
/** The module's model call runtime and embedding calls (hosts and their tests call through them). */
export { aiRuntime, embedTexts, type AiCallContext, type AiRuntime } from './runtime/index.ts';
/** Asks across the user's workspaces (cross-workspace/). */
export {
  askAcrossWorkspaces,
  crossAskProvider,
  type CrossAskInput,
  type CrossAskOutcome,
  type CrossAskUnavailableReason,
  withoutCrossAnswers,
} from './cross-workspace/ask.ts';
export type { AskProvider } from './runtime/runtime.ts';
/** Whether work on specific mail can run in a workspace (reason `no_provider` when not). */
export { mailWorkAvailability, type MailWorkAvailability } from './runtime/availability.ts';
