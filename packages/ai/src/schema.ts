// SPDX-License-Identifier: AGPL-3.0-only

// AI tables in the `ai` Postgres schema. Value sets are text with CHECK constraints, and every
// TypeID column has a CHECK on its prefix, so the module's migration is generated from this file.
// Every row carries `organization_id`; queries are always scoped by it (and by user where the row
// belongs to one). Messages and threads are referenced by id without foreign keys (they are rebuilt
// by a re-sync); where a reference must survive a rebuild, the provider identity is kept beside it
// (`input_refs`, `target_ref`).
import {
  AI_OWNER_TYPES,
  AI_PROVIDER_OWNER_TYPES,
  AI_OUTPUT_REPORT_REASONS,
  AI_PAUSE_REASON_FORMAT,
  AI_PROVIDER_TYPE_FORMAT,
  type AiPauseReason,
  type AiProviderType,
  AUTOMATION_MODES,
  AUTOMATION_PAUSE_REASONS,
  AUTOMATION_PRESETS,
  BRIEF_KINDS,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_STATES,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  MEMORY_SOURCES,
  MEMORY_STATES,
  MODEL_TIERS,
  PROPOSAL_STATES,
  PROVIDER_STATUSES,
  PROVIDER_TYPES,
  RUN_STATES,
  RUN_TASKS,
  SKILL_ORIGINS,
  WEBHOOK_STATUSES,
  type AiOutputReportReason,
  type AutomationMode,
  type AutomationPreset,
  type AutomationStep,
  type AutomationTrigger,
  type BriefKind,
  type BuiltInSkillKey,
  type Citation,
  type EmbeddingModelState,
  type EventInstanceRef,
  type LabelResult,
  type MemoryKind,
  type MemoryReviewFlag,
  type MemorySource,
  type MemoryState,
  type MessageCondition,
  type ModelTier,
  type ProposalState,
  type ProposedAction,
  type ProviderStatus,
  type RunState,
  type RunTask,
  type SkillConfig,
  type SkillOrigin,
  type WebhookEventType,
  type WebhookLastDelivery,
  type WebhookStatus,
} from '@cophrase/contracts';
import { idColumn, idRef, secrets, typeIdColumn } from '@cophrase/db';
import { labels, mailboxes, messages } from '@cophrase/mail/schema';
import { sql, type SQL } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  vector,
} from 'drizzle-orm/pg-core';

export const aiSchema = pgSchema('ai');

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const revision = () => bigint('revision', { mode: 'number' }).notNull().default(0);
const instant = (name: string) => timestamp(name, { withTimezone: true });

function inList(values: readonly string[]): SQL {
  return sql.raw(values.map((value) => `'${value}'`).join(', '));
}

/** `index`: the confirmed bulk embedding index (exempt from the daily ceilings). */
export const USAGE_KINDS = ['live', 'backfill', 'preview', 'index'] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];
/** Model tiers plus `embedding` (embedding calls have no tier setting). */
export const USAGE_TIERS = [...MODEL_TIERS, 'embedding'] as const;
export type UsageTier = (typeof USAGE_TIERS)[number];
export const USAGE_OUTCOMES = ['ok', 'error'] as const;
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number];
export type AiOwnerType = (typeof AI_OWNER_TYPES)[number];
export type AiProviderOwnerType = (typeof AI_PROVIDER_OWNER_TYPES)[number];

/** What a run read: message and thread ids plus their provider identities. */
export interface RunInputRef {
  messageId?: string;
  threadId?: string;
  mailboxId: string;
  providerMessageId?: string;
  providerThreadId?: string;
}

/**
 * Provider instances: members' and the workspace's own (BYO; the key is in `public.secrets`,
 * `secret_id`, null for keyless local servers, and never leaves the server), and a provider
 * source's row for a workspace (`owner_type = 'source'`, `owner_id` is the workspace,
 * `provider_type` the source's id; no stored key: the source supplies it). Local-only.
 */
export const aiProviders = aiSchema.table(
  'ai_providers',
  {
    id: idColumn('aip'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    ownerType: text('owner_type').$type<AiProviderOwnerType>().notNull(),
    ownerId: text('owner_id').notNull(),
    /** A catalog key; a source's id for its rows. */
    providerType: text('provider_type').$type<AiProviderType>().notNull(),
    displayName: text('display_name').notNull(),
    /** Null for the provider's own endpoint; required for `openai_compatible`. */
    baseUrl: text('base_url'),
    secretId: idRef('secret_id', 'sec', () => secrets.id, { onDelete: 'set null' }),
    status: text('status').$type<ProviderStatus>().notNull().default('ok'),
    lastErrorCode: text('last_error_code'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'ai_providers_owner_type_check',
      sql`${table.ownerType} in (${inList(AI_PROVIDER_OWNER_TYPES)})`,
    ),
    // A source's provider belongs to its workspace and never has a stored key.
    check(
      'ai_providers_source_check',
      sql`${table.ownerType} <> 'source' or (${table.ownerId} = ${table.organizationId} and ${table.secretId} is null)`,
    ),
    // A catalog key, or (a source's row) the source's id.
    check(
      'ai_providers_provider_type_check',
      sql`${table.providerType} in (${inList(PROVIDER_TYPES)}) or (${table.ownerType} = 'source' and ${table.providerType} ~ ${sql.raw(`'${AI_PROVIDER_TYPE_FORMAT.source}'`)})`,
    ),
    check('ai_providers_status_check', sql`${table.status} in (${inList(PROVIDER_STATUSES)})`),
    check(
      'ai_providers_base_url_check',
      sql`${table.providerType} <> 'openai_compatible' or ${table.baseUrl} is not null`,
    ),
    check('ai_providers_revision_check', sql`${table.revision} >= 0`),
    index('ai_providers_owner_idx').on(table.organizationId, table.ownerType, table.ownerId),
    check('ai_providers_id_typeid_check', sql`${table.id} ~ '^aip_[0-9a-z]{26}$'`),
    check(
      'ai_providers_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_providers_secret_id_typeid_check', sql`${table.secretId} ~ '^sec_[0-9a-z]{26}$'`),
  ],
);

/**
 * Skills: per-user overrides of built-ins (`key` set, `slug` and `prompt` null, origin
 * `override`) and custom skills (`key` null, `slug` set, own prompt and whole config). Per-skill
 * "always allow" lives in `config.toolApprovals`. At most 50 custom skills per user (checked by
 * the commands). Local-only.
 */
export const aiSkills = aiSchema.table(
  'ai_skills',
  {
    id: idColumn('skl'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    ownerType: text('owner_type').$type<AiOwnerType>().notNull(),
    ownerId: text('owner_id').notNull(),
    key: text('key'),
    /** Custom skills: the slash command, unique per owner, never a built-in key. */
    slug: text('slug'),
    origin: text('origin').$type<SkillOrigin>().notNull().default('override'),
    /** Duplicates: the built-in key it was made from. */
    basedOn: text('based_on').$type<BuiltInSkillKey>(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    prompt: text('prompt'),
    config: jsonb('config')
      .$type<Partial<SkillConfig>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    enabled: boolean('enabled').notNull().default(true),
    /**
     * Imported skills: the revision whose tools, context, output and surfaces the user confirmed
     * (it runs only while this equals `revision`).
     */
    confirmedRevision: bigint('confirmed_revision', { mode: 'number' }),
    /** Imported skills: hash of the imported file. */
    sourceHash: text('source_hash'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('ai_skills_owner_type_check', sql`${table.ownerType} in (${inList(AI_OWNER_TYPES)})`),
    check('ai_skills_revision_check', sql`${table.revision} >= 0`),
    check('ai_skills_origin_check', sql`${table.origin} in (${inList(SKILL_ORIGINS)})`),
    check('ai_skills_key_or_slug_check', sql`${table.key} is null or ${table.slug} is null`),
    check(
      'ai_skills_key_or_slug_present_check',
      sql`${table.key} is not null or ${table.slug} is not null`,
    ),
    check(
      'ai_skills_override_check',
      sql`(${table.origin} = 'override') = (${table.key} is not null)`,
    ),
    check(
      'ai_skills_slug_check',
      sql`${table.slug} is null or ${table.slug} ~ '^[a-z][a-z0-9_]{1,31}$'`,
    ),
    check(
      'ai_skills_based_on_check',
      sql`${table.basedOn} is null or ${table.origin} = 'duplicate'`,
    ),
    uniqueIndex('ai_skills_owner_key_idx')
      .on(table.organizationId, table.ownerType, table.ownerId, table.key)
      .where(sql`${table.key} is not null`),
    uniqueIndex('ai_skills_owner_slug_idx')
      .on(table.organizationId, table.ownerType, table.ownerId, table.slug)
      .where(sql`${table.slug} is not null`),
    check('ai_skills_id_typeid_check', sql`${table.id} ~ '^skl_[0-9a-z]{26}$'`),
    check(
      'ai_skills_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Automations (entity `automation`). Local-only. */
export const rules = aiSchema.table(
  'rules',
  {
    id: idColumn('rul'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    ownerType: text('owner_type').$type<AiOwnerType>().notNull(),
    ownerId: text('owner_id').notNull(),
    name: text('name').notNull(),
    /** Creation order; automations run in this order. */
    position: integer('position').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    trigger: jsonb('trigger').$type<AutomationTrigger>().notNull(),
    conditions: jsonb('conditions')
      .$type<MessageCondition[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    steps: jsonb('steps').$type<AutomationStep[]>().notNull(),
    mode: text('mode').$type<AutomationMode>().notNull().default('suggest'),
    presetKey: text('preset_key').$type<AutomationPreset>(),
    /** Schedule triggers only: the next due time. */
    nextRunAt: instant('next_run_at'),
    lastSucceededRunStartedAt: instant('last_succeeded_run_started_at'),
    pausedReason: text('paused_reason').$type<(typeof AUTOMATION_PAUSE_REASONS)[number]>(),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('rules_owner_type_check', sql`${table.ownerType} in (${inList(AI_OWNER_TYPES)})`),
    check('rules_mode_check', sql`${table.mode} in (${inList(AUTOMATION_MODES)})`),
    check(
      'rules_preset_key_check',
      sql`${table.presetKey} is null or ${table.presetKey} in (${inList(AUTOMATION_PRESETS)})`,
    ),
    check(
      'rules_paused_reason_check',
      sql`${table.pausedReason} is null or ${table.pausedReason} in (${inList(AUTOMATION_PAUSE_REASONS)})`,
    ),
    check('rules_revision_check', sql`${table.revision} >= 0`),
    index('rules_owner_position_idx').on(
      table.organizationId,
      table.ownerType,
      table.ownerId,
      table.position,
    ),
    index('rules_next_run_idx')
      .on(table.nextRunAt)
      .where(sql`${table.nextRunAt} is not null`),
    check('rules_id_typeid_check', sql`${table.id} ~ '^rul_[0-9a-z]{26}$'`),
    check(
      'rules_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * Every execution (skill, chat turn, labeling call, automation step, backfill batch), created
 * before the first model call. Model output is committed here before any command derived from it
 * runs. Not backed up; pruned after 90 days.
 */
export const aiRuns = aiSchema.table(
  'ai_runs',
  {
    id: idColumn('run'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** `user`, `automation:<ruleId>`, `labeling`, `indexing` (the embedding job) or `mcp`. */
    initiator: text('initiator').notNull(),
    ruleId: idRef('rule_id', 'rul', () => rules.id, { onDelete: 'set null' }),
    skillKey: text('skill_key'),
    /** The custom skill it ran (no foreign key: runs outlive skill rows). */
    skillId: typeIdColumn('skill_id', 'skl'),
    /** Internal task runs (rule compiling, memory extraction, embedding); null otherwise. */
    task: text('task').$type<RunTask>(),
    skillRevision: bigint('skill_revision', { mode: 'number' }),
    /** The prompt and config the run used. */
    skillSnapshot: jsonb('skill_snapshot'),
    tier: text('tier').$type<ModelTier>(),
    providerId: idRef('provider_id', 'aip', () => aiProviders.id, { onDelete: 'set null' }),
    model: text('model'),
    inputRefs: jsonb('input_refs')
      .$type<RunInputRef[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Messages, model answers and tool calls with effect and decision (the run's own record). */
    steps: jsonb('steps')
      .$type<unknown[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    labelResults: jsonb('label_results')
      .$type<LabelResult[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    commandIds: text('command_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    state: text('state').$type<RunState>().notNull().default('running'),
    errorCode: text('error_code'),
    /**
     * Optional caller key (e.g. `labeling:live:<messageId>`): one run per user and key, so a
     * retried or racing start gets the same run (`createRun({ idempotencyKey })`).
     */
    idempotencyKey: text('idempotency_key'),
    startedAt: instant('started_at').notNull().defaultNow(),
    finishedAt: instant('finished_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'ai_runs_initiator_check',
      sql`${table.initiator} ~ '^(user|labeling|indexing|mcp|automation:rul_[0-9a-z]{26})$'`,
    ),
    check(
      'ai_runs_task_check',
      sql`${table.task} is null or ${table.task} in (${inList(RUN_TASKS)})`,
    ),
    check(
      'ai_runs_tier_check',
      sql`${table.tier} is null or ${table.tier} in (${inList(MODEL_TIERS)})`,
    ),
    check('ai_runs_state_check', sql`${table.state} in (${inList(RUN_STATES)})`),
    index('ai_runs_user_started_idx').on(
      table.organizationId,
      table.userId,
      table.startedAt.desc(),
    ),
    index('ai_runs_rule_started_idx').on(table.ruleId, table.startedAt.desc()),
    uniqueIndex('ai_runs_idempotency_key_idx')
      .on(table.organizationId, table.userId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    check('ai_runs_id_typeid_check', sql`${table.id} ~ '^run_[0-9a-z]{26}$'`),
    check(
      'ai_runs_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_runs_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('ai_runs_rule_id_typeid_check', sql`${table.ruleId} ~ '^rul_[0-9a-z]{26}$'`),
    check('ai_runs_skill_id_typeid_check', sql`${table.skillId} ~ '^skl_[0-9a-z]{26}$'`),
    check('ai_runs_provider_id_typeid_check', sql`${table.providerId} ~ '^aip_[0-9a-z]{26}$'`),
  ],
);

/**
 * The threads a run read, labelled or acted on (Activity's per-thread list), written with the
 * run's input refs, label results and commands. Deleted with the run.
 */
export const aiRunThreads = aiSchema.table(
  'ai_run_threads',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    runId: idRef('run_id', 'run', () => aiRuns.id, { onDelete: 'cascade' }).notNull(),
    threadId: typeIdColumn('thread_id', 'thr').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.threadId] }),
    index('ai_run_threads_thread_idx').on(table.organizationId, table.threadId, table.runId),
    check(
      'ai_run_threads_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_run_threads_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
    check('ai_run_threads_thread_id_typeid_check', sql`${table.threadId} ~ '^thr_[0-9a-z]{26}$'`),
  ],
);

/**
 * Reports of AI output (an answer, a draft or a summary; the output is its run): who reported
 * which run, why, and when, for the server's operators to review (read with SQL). Only ids, the
 * reason and the reporter's optional note: the output itself stays in the run. One report per
 * run and user (reporting again replaces it). The run id has no foreign key, so a report outlives
 * the run's retention; reports go with the reporter's account. Not synced, not backed up.
 */
export const aiOutputReports = aiSchema.table(
  'ai_output_reports',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    runId: typeIdColumn('run_id', 'run').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** The run's skill when reported (`ask`, `summarize`, `draft_reply`, a custom slug). */
    skillKey: text('skill_key'),
    reason: text('reason').$type<AiOutputReportReason>().notNull(),
    note: text('note'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.userId] }),
    check(
      'ai_output_reports_reason_check',
      sql`${table.reason} in (${inList(AI_OUTPUT_REPORT_REASONS)})`,
    ),
    check(
      'ai_output_reports_note_check',
      sql`${table.note} is null or char_length(${table.note}) <= 1000`,
    ),
    index('ai_output_reports_created_idx').on(table.createdAt),
    index('ai_output_reports_user_idx').on(table.organizationId, table.userId),
    check(
      'ai_output_reports_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_output_reports_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
    check('ai_output_reports_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/** One row per model call, for the safety ceilings and Activity. Not backed up; pruned after 13 months. */
export const aiUsage = aiSchema.table(
  'ai_usage',
  {
    id: idColumn('aiu'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    runId: idRef('run_id', 'run', () => aiRuns.id, { onDelete: 'set null' }),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    tier: text('tier').$type<UsageTier>().notNull(),
    kind: text('kind').$type<UsageKind>().notNull(),
    providerId: idRef('provider_id', 'aip', () => aiProviders.id, { onDelete: 'set null' }),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    requestId: text('request_id'),
    outcome: text('outcome').$type<UsageOutcome>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('ai_usage_tier_check', sql`${table.tier} in (${inList(USAGE_TIERS)})`),
    check('ai_usage_kind_check', sql`${table.kind} in (${inList(USAGE_KINDS)})`),
    check('ai_usage_outcome_check', sql`${table.outcome} in (${inList(USAGE_OUTCOMES)})`),
    check('ai_usage_tokens_check', sql`${table.inputTokens} >= 0 and ${table.outputTokens} >= 0`),
    index('ai_usage_user_created_idx').on(table.organizationId, table.userId, table.createdAt),
    index('ai_usage_run_idx')
      .on(table.runId)
      .where(sql`${table.runId} is not null`),
    check('ai_usage_id_typeid_check', sql`${table.id} ~ '^aiu_[0-9a-z]{26}$'`),
    check(
      'ai_usage_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_usage_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
    check('ai_usage_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('ai_usage_provider_id_typeid_check', sql`${table.providerId} ~ '^aip_[0-9a-z]{26}$'`),
  ],
);

/**
 * Suggest-mode actions waiting for the user (chips on the thread, the dock list); expire after
 * 7 days. One pending proposal per automation, thread and action; a skill run's proposals (no
 * rule) are unique per run, thread and action. Not backed up.
 */
export const aiProposals = aiSchema.table(
  'ai_proposals',
  {
    id: idColumn('prp'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    runId: idRef('run_id', 'run', () => aiRuns.id, { onDelete: 'cascade' }).notNull(),
    /** Null for proposals of a skill run outside automations. */
    ruleId: idRef('rule_id', 'rul', () => rules.id, { onDelete: 'cascade' }),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    action: jsonb('action').$type<ProposedAction>().notNull(),
    /** Hash of the canonical action, for the no-duplicate-chips index. */
    actionHash: text('action_hash').notNull(),
    targetThreadId: typeIdColumn('target_thread_id', 'thr'),
    /** The target's provider identity. */
    targetRef: jsonb('target_ref').$type<RunInputRef>(),
    state: text('state').$type<ProposalState>().notNull().default('pending'),
    expiresAt: instant('expires_at').notNull(),
    /**
     * The accept's inner command: set when an accept claims the pending proposal (before the
     * command exists, so no foreign key), kept once decided.
     */
    decidedCommandId: typeIdColumn('decided_command_id', 'cmd'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('ai_proposals_state_check', sql`${table.state} in (${inList(PROPOSAL_STATES)})`),
    check('ai_proposals_revision_check', sql`${table.revision} >= 0`),
    index('ai_proposals_user_state_idx').on(
      table.organizationId,
      table.userId,
      table.state,
      table.expiresAt,
    ),
    index('ai_proposals_run_idx').on(table.runId),
    uniqueIndex('ai_proposals_pending_idx')
      .on(table.ruleId, table.targetThreadId, table.actionHash)
      .where(sql`${table.ruleId} is not null and ${table.state} = 'pending'`),
    uniqueIndex('ai_proposals_pending_run_idx')
      .on(table.runId, table.targetThreadId, table.actionHash)
      .where(sql`${table.ruleId} is null and ${table.state} = 'pending'`),
    check('ai_proposals_id_typeid_check', sql`${table.id} ~ '^prp_[0-9a-z]{26}$'`),
    check(
      'ai_proposals_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_proposals_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
    check('ai_proposals_rule_id_typeid_check', sql`${table.ruleId} ~ '^rul_[0-9a-z]{26}$'`),
    check('ai_proposals_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'ai_proposals_target_thread_id_typeid_check',
      sql`${table.targetThreadId} ~ '^thr_[0-9a-z]{26}$'`,
    ),
    check(
      'ai_proposals_decided_command_id_typeid_check',
      sql`${table.decidedCommandId} ~ '^cmd_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Daily briefs and meeting-prep notes (model-written markdown with citations). Local-only. */
export const aiBriefs = aiSchema.table(
  'ai_briefs',
  {
    id: idColumn('brf'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    kind: text('kind').$type<BriefKind>().notNull().default('daily'),
    /** Meeting prep: the event instance it prepares (and only then). */
    eventRef: jsonb('event_ref').$type<EventInstanceRef>(),
    ruleId: idRef('rule_id', 'rul', () => rules.id, { onDelete: 'set null' }),
    /** The run that wrote it (runs are pruned sooner; no foreign key). */
    runId: typeIdColumn('run_id', 'run').notNull(),
    periodStart: instant('period_start').notNull(),
    periodEnd: instant('period_end').notNull(),
    content: text('content').notNull(),
    citations: jsonb('citations')
      .$type<Citation[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    readAt: instant('read_at'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('ai_briefs_period_check', sql`${table.periodEnd} >= ${table.periodStart}`),
    check('ai_briefs_kind_check', sql`${table.kind} in (${inList(BRIEF_KINDS)})`),
    check(
      'ai_briefs_event_ref_check',
      sql`(${table.kind} = 'meeting_prep') = (${table.eventRef} is not null)`,
    ),
    check('ai_briefs_revision_check', sql`${table.revision} >= 0`),
    index('ai_briefs_user_period_idx').on(
      table.organizationId,
      table.userId,
      table.periodEnd.desc(),
    ),
    check('ai_briefs_id_typeid_check', sql`${table.id} ~ '^brf_[0-9a-z]{26}$'`),
    check(
      'ai_briefs_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_briefs_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('ai_briefs_rule_id_typeid_check', sql`${table.ruleId} ~ '^rul_[0-9a-z]{26}$'`),
    check('ai_briefs_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
  ],
);

/**
 * Classify answers by content, label definition and model. Read only by backfills and re-asks
 * after a label edit; new mail never reads it. Pruned after 30 days.
 */
export const classifyCache = aiSchema.table(
  'classify_cache',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    contentHash: text('content_hash').notNull(),
    labelId: idRef('label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }).notNull(),
    definitionHash: text('definition_hash').notNull(),
    model: text('model').notNull(),
    p: real('p').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.organizationId,
        table.contentHash,
        table.labelId,
        table.definitionHash,
        table.model,
      ],
    }),
    check('classify_cache_p_check', sql`${table.p} >= 0 and ${table.p} <= 1`),
    index('classify_cache_created_idx').on(table.createdAt),
    check(
      'classify_cache_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('classify_cache_label_id_typeid_check', sql`${table.labelId} ~ '^lbl_[0-9a-z]{26}$'`),
  ],
);

/** Per user: whether AI is paused and why (entity `ai_state`). */
export const aiState = aiSchema.table(
  'ai_state',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** A built-in reason, or the reason a provider source refused calls with. */
    pausedReason: text('paused_reason').$type<AiPauseReason>(),
    /**
     * Ceilings: the next local midnight; a source's refusal: when it said it may admit again;
     * provider failures: null until Resume succeeds.
     */
    pausedUntil: instant('paused_until'),
    pausedSince: instant('paused_since'),
    pendingSincePause: integer('pending_since_pause').notNull().default(0),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId] }),
    check(
      'ai_state_paused_reason_check',
      sql`${table.pausedReason} is null or ${table.pausedReason} ~ ${sql.raw(`'${AI_PAUSE_REASON_FORMAT.source}'`)}`,
    ),
    check('ai_state_pending_check', sql`${table.pendingSincePause} >= 0`),
    check('ai_state_revision_check', sql`${table.revision} >= 0`),
    check(
      'ai_state_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_state_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/**
 * Memories and the writing style of one user (entity `ai_memory`): proposed by extraction runs
 * from the user's own words, loaded only once accepted. At most one accepted writing style (index)
 * and 100 accepted memories (checked by the commands). Local-only, backed up.
 */
export const aiMemories = aiSchema.table(
  'ai_memories',
  {
    id: idColumn('amr'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    kind: text('kind').$type<MemoryKind>().notNull(),
    text: text('text').notNull(),
    state: text('state').$type<MemoryState>().notNull().default('proposed'),
    source: text('source').$type<MemorySource>().notNull(),
    /** The extraction run that proposed it (runs are pruned sooner; no foreign key). */
    sourceRunId: typeIdColumn('source_run_id', 'run'),
    /** Things the UI should show before the user accepts (`MemoryReviewFlag`); empty if none. */
    reviewFlags: text('review_flags')
      .array()
      .$type<MemoryReviewFlag[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('ai_memories_kind_check', sql`${table.kind} in (${inList(MEMORY_KINDS)})`),
    check('ai_memories_state_check', sql`${table.state} in (${inList(MEMORY_STATES)})`),
    check('ai_memories_source_check', sql`${table.source} in (${inList(MEMORY_SOURCES)})`),
    check(
      'ai_memories_text_check',
      sql`char_length(${table.text}) between 1 and (case when ${table.kind} = 'writing_style' then ${sql.raw(String(MEMORY_LIMITS.writingStyleChars))} else ${sql.raw(String(MEMORY_LIMITS.memoryChars))} end)`,
    ),
    check('ai_memories_revision_check', sql`${table.revision} >= 0`),
    index('ai_memories_user_state_idx').on(
      table.organizationId,
      table.userId,
      table.state,
      table.kind,
    ),
    uniqueIndex('ai_memories_accepted_style_idx')
      .on(table.organizationId, table.userId)
      .where(sql`${table.kind} = 'writing_style' and ${table.state} = 'accepted'`),
    check('ai_memories_id_typeid_check', sql`${table.id} ~ '^amr_[0-9a-z]{26}$'`),
    check(
      'ai_memories_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('ai_memories_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'ai_memories_source_run_id_typeid_check',
      sql`${table.sourceRunId} ~ '^run_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * Hashes of proposals the user rejected, so extraction does not propose them again. The hash is
 * of the normalized text (never the text). At most `TOMBSTONES_PER_USER` newest are kept.
 * Local-only, backed up.
 */
export const aiMemoryTombstones = aiSchema.table(
  'ai_memory_tombstones',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    textHash: text('text_hash').notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId, table.textHash] })],
);

/**
 * The user's semantic search model (entity `embedding_model`, one per user). A deleted provider
 * leaves it without one (`provider_id` null) until reconfigured. Local-only, backed up.
 */
export const embeddingModels = aiSchema.table(
  'embedding_models',
  {
    id: idColumn('emd'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    providerId: idRef('provider_id', 'aip', () => aiProviders.id, { onDelete: 'set null' }),
    model: text('model').notNull(),
    dimensions: integer('dimensions').notNull().default(EMBEDDING_DIMENSIONS),
    state: text('state').$type<EmbeddingModelState>().notNull().default('off'),
    /** Mail this many days old or newer is embedded. */
    windowDays: integer('window_days').notNull().default(365),
    /** The newest message `created_at` the bulk index covered. */
    indexedThrough: instant('indexed_through'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'embedding_models_dimensions_check',
      sql`${table.dimensions} = ${sql.raw(String(EMBEDDING_DIMENSIONS))}`,
    ),
    check(
      'embedding_models_state_check',
      sql`${table.state} in (${inList(EMBEDDING_MODEL_STATES)})`,
    ),
    check('embedding_models_window_check', sql`${table.windowDays} between 1 and 3650`),
    check('embedding_models_revision_check', sql`${table.revision} >= 0`),
    uniqueIndex('embedding_models_user_idx').on(table.organizationId, table.userId),
    check('embedding_models_id_typeid_check', sql`${table.id} ~ '^emd_[0-9a-z]{26}$'`),
    check(
      'embedding_models_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('embedding_models_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'embedding_models_provider_id_typeid_check',
      sql`${table.providerId} ~ '^aip_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * Chunks of the user's mail embedded with the user's model. Deleted with their model, their
 * message (a sync purge) and their mailbox (unlinking). No thread column: retrieval joins
 * `mail.messages`. The HNSW index (`embedding vector_cosine_ops`) is created after the first bulk
 * index, outside this schema. Not backed up (rebuilt by the job).
 */
export const embeddings = aiSchema.table(
  'embeddings',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    modelId: idRef('model_id', 'emd', () => embeddingModels.id, { onDelete: 'cascade' }).notNull(),
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' }).notNull(),
    /** Position of the chunk in the message's text, from 0. */
    chunk: integer('chunk').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** Hash of the chunk's text (a changed text re-embeds). */
    contentHash: text('content_hash').notNull(),
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationId, table.modelId, table.messageId, table.chunk],
    }),
    check('embeddings_chunk_check', sql`${table.chunk} >= 0`),
    index('embeddings_model_mailbox_idx').on(table.organizationId, table.modelId, table.mailboxId),
    /** The message foreign key's cascade (a purge deletes messages one batch at a time). */
    index('embeddings_message_idx').on(table.messageId),
    check(
      'embeddings_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('embeddings_model_id_typeid_check', sql`${table.modelId} ~ '^emd_[0-9a-z]{26}$'`),
    check('embeddings_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
    check('embeddings_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('embeddings_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/**
 * Webhook targets of one user (entity `webhook_endpoint`). The signing secret and the optional
 * auth header value are in `public.secrets` (never returned). At most 20 per user (checked by
 * the commands). Local-only, backed up.
 */
export const webhookEndpoints = aiSchema.table(
  'webhook_endpoints',
  {
    id: idColumn('awh'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    signingSecretId: idRef('signing_secret_id', 'sec', () => secrets.id).notNull(),
    authSecretId: idRef('auth_secret_id', 'sec', () => secrets.id, { onDelete: 'set null' }),
    status: text('status').$type<WebhookStatus>().notNull().default('ok'),
    lastErrorCode: text('last_error_code'),
    /** Failed deliveries in a row; three mark the endpoint `failing`. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('webhook_endpoints_status_check', sql`${table.status} in (${inList(WEBHOOK_STATUSES)})`),
    check('webhook_endpoints_failures_check', sql`${table.consecutiveFailures} >= 0`),
    check('webhook_endpoints_revision_check', sql`${table.revision} >= 0`),
    index('webhook_endpoints_user_idx').on(table.organizationId, table.userId),
    check('webhook_endpoints_id_typeid_check', sql`${table.id} ~ '^awh_[0-9a-z]{26}$'`),
    check(
      'webhook_endpoints_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('webhook_endpoints_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'webhook_endpoints_signing_secret_id_typeid_check',
      sql`${table.signingSecretId} ~ '^sec_[0-9a-z]{26}$'`,
    ),
    check(
      'webhook_endpoints_auth_secret_id_typeid_check',
      sql`${table.authSecretId} ~ '^sec_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * An endpoint's subscription to pipeline events (one per endpoint, at most
 * `MAX_WEBHOOK_SUBSCRIPTIONS` per user). Deleted with its endpoint. `last_delivery` is the last
 * recorded attempt of any of its deliveries (codes only).
 */
export const webhookSubscriptions = aiSchema.table(
  'webhook_subscriptions',
  {
    id: idColumn('aws'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    endpointId: idRef('endpoint_id', 'awh', () => webhookEndpoints.id, {
      onDelete: 'cascade',
    }).notNull(),
    eventTypes: jsonb('event_types').$type<WebhookEventType[]>().notNull(),
    includeContent: boolean('include_content').notNull().default(false),
    lastDelivery: jsonb('last_delivery').$type<WebhookLastDelivery>(),
    revision: revision(),
    /** Moves only with the user's edits (the update's revision check); deliveries leave it. */
    settingsRevision: bigint('settings_revision', { mode: 'number' }).notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'webhook_subscriptions_event_types_check',
      sql`jsonb_typeof(${table.eventTypes}) = 'array'`,
    ),
    check('webhook_subscriptions_revision_check', sql`${table.revision} >= 0`),
    check('webhook_subscriptions_settings_revision_check', sql`${table.settingsRevision} >= 0`),
    uniqueIndex('webhook_subscriptions_endpoint_idx').on(table.endpointId),
    index('webhook_subscriptions_user_idx').on(table.organizationId, table.userId),
    check('webhook_subscriptions_id_typeid_check', sql`${table.id} ~ '^aws_[0-9a-z]{26}$'`),
    check(
      'webhook_subscriptions_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'webhook_subscriptions_user_id_typeid_check',
      sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`,
    ),
    check(
      'webhook_subscriptions_endpoint_id_typeid_check',
      sql`${table.endpointId} ~ '^awh_[0-9a-z]{26}$'`,
    ),
  ],
);
