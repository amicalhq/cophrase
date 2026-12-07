// SPDX-License-Identifier: Apache-2.0

// AI contracts: providers and model tiers, settings and the approval policy, fixed safety limits, skills (built-in and custom, `SKILL.md` import), tools, the classify
// request, automations and schedules (event-relative included), webhooks, runs, approvals,
// proposals, briefs, memories, semantic search, natural-language rules, the AI paused state, and
// the read responses (Activity, label preview, backfill estimate, tool list).
//
// No model SDK types appear here: tools are keyed by string (`ToolKey`, checked against the
// runtime registry built from the loaded modules), schedules are structured and compiled to cron
// patterns by the `ai` module, and chat chunks are passed through as opaque objects.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { IanaTimeZone, InstanceKey, Weekday } from './calendar.ts';
import { CheckInTime } from './home.ts';
import {
  LabelDefinition,
  LabelVerdict,
  MAX_CONDITIONS,
  MAX_REQUEST_EXAMPLES,
  MessageCondition,
} from './label-definition.ts';

/** Synced through the feed, scope `user`. Runs and Activity are read through endpoints. */
export const AI_ENTITIES = {
  /** Never carries the key. */
  aiProvider: 'ai_provider',
  /** Per-user overrides of built-in skills and the user's custom skills. */
  aiSkill: 'ai_skill',
  /** Rows of `ai.rules`. */
  automation: 'automation',
  /** Pending proposals only; decided ones are deleted from the feed. */
  aiProposal: 'ai_proposal',
  aiBrief: 'ai_brief',
  /** Entity id: the user id. */
  aiState: 'ai_state',
  /** Memories and the writing style (proposed, accepted; rejected ones are deleted). */
  aiMemory: 'ai_memory',
  /** The user's semantic search model (at most one). Embeddings themselves are not synced. */
  embeddingModel: 'embedding_model',
  /** Never carries a secret. */
  webhookEndpoint: 'webhook_endpoint',
  /** An endpoint's subscription to pipeline events, with its last delivery. */
  webhookSubscription: 'webhook_subscription',
} as const;

export const AI_COMMANDS = {
  createProvider: 'ai.provider.create',
  updateProvider: 'ai.provider.update',
  deleteProvider: 'ai.provider.delete',
  createAutomation: 'ai.automation.create',
  updateAutomation: 'ai.automation.update',
  deleteAutomation: 'ai.automation.delete',
  runAutomation: 'ai.automation.run_now',
  setSkillOverride: 'ai.skill.set_override',
  createSkill: 'ai.skill.create',
  updateSkill: 'ai.skill.update',
  deleteSkill: 'ai.skill.delete',
  duplicateSkill: 'ai.skill.duplicate',
  /** Confirms an imported skill's tools, context, output and surfaces for one revision. */
  confirmSkill: 'ai.skill.confirm',
  importSkill: 'ai.skill.import',
  cancelRun: 'ai.run.cancel',
  /** Approve or deny a pending tool call. */
  decideRun: 'ai.run.decide',
  teachLabel: 'ai.label.teach',
  backfillLabel: 'ai.label.backfill',
  /** Cancels the caller's own backfill of a label. */
  cancelBackfill: 'ai.label.backfill_cancel',
  acceptProposal: 'ai.proposal.accept',
  rejectProposal: 'ai.proposal.reject',
  resume: 'ai.state.resume',
  markBriefsRead: 'ai.brief.mark_read',
  createWebhook: 'ai.webhook.create',
  updateWebhook: 'ai.webhook.update',
  rotateWebhookSecret: 'ai.webhook.rotate_secret',
  deleteWebhook: 'ai.webhook.delete',
  createWebhookSubscription: 'ai.webhook_subscription.create',
  updateWebhookSubscription: 'ai.webhook_subscription.update',
  deleteWebhookSubscription: 'ai.webhook_subscription.delete',
  addMemory: 'ai.memory.add',
  decideMemory: 'ai.memory.decide',
  deleteMemory: 'ai.memory.delete',
  extractMemories: 'ai.memory.extract',
  configureEmbedding: 'ai.embedding.configure',
  indexEmbeddings: 'ai.embedding.index',
  pauseEmbedding: 'ai.embedding.pause',
  /** Turns semantic search off and deletes the user's embeddings. */
  disableEmbedding: 'ai.embedding.disable',
  /** Agrees to (or withdraws from) sending mail and calendar content to the AI provider. */
  setConsent: 'ai.consent.set',
  /** Reports an AI answer, draft or summary (a run's output) as harmful or wrong. */
  reportOutput: 'ai.output.report',
} as const;

// ---------------------------------------------------------------------------------------------
// Limits (fixed constants, not settings).

export const AI_LIMITS = {
  /** Input tokens per classify request (examples drop to 1 per label, then the body shrinks). */
  classifyRequestTokens: 8_000,
  /** Input tokens per skill or chat request. */
  skillRequestTokens: 32_000,
  /** Tokens per user and local day (live labeling, skills, chat, preview; not backfill). */
  dailyTokens: 3_000_000,
  /** Labeling calls per user and local day (not backfill). */
  dailyLabelingCalls: 1_000,
  /** Actions per automation per rolling hour; exceeding pauses the automation. */
  automationActionsPerHour: 100,
  /** Messages one label backfill may ask about. */
  backfillMaxMessages: 10_000,
  /** Tool steps per agent run. */
  agentToolSteps: 8,
  /** Wall clock per agent run. */
  agentWallClockMs: 60_000,
  /** Days a pending proposal lives. */
  proposalTtlDays: 7,
  /** Hours a run waits for an approval before it is cancelled. */
  approvalTtlHours: 24,
  /** Body text tokens sent per classify request (before the cap shrinks it). */
  classifyBodyTokens: 1_000,
  /** Thread context tokens per skill request, and per message. */
  threadContextTokens: 24_000,
  messageContextTokens: 6_000,
  /** Messages a message-set context loads (oldest dropped and noted). */
  messageSetMax: 200,
  /** Minimum minutes between two runs of a schedule (interval, daily and cron alike). */
  scheduleMinMinutes: 15,
  /** Scheduled automations one user may have. */
  scheduledAutomationsPerUser: 20,
  /** Custom skills (own, duplicated and imported) one user may have. */
  customSkillsPerUser: 50,
  /** One webhook delivery attempt. */
  webhookTimeoutMs: 10_000,
  /** Delivery attempts per webhook step and run (429, 5xx and network errors retry). */
  webhookAttempts: 8,
  /** A delivery is given up after this long, attempts left or not. */
  webhookMaxAgeHours: 24,
  /** Body text tokens a webhook payload carries when the step includes content. */
  webhookContentTokens: 6_000,
  /** Actions one `actions` skill run may return. */
  actionsPerSkillRun: 10,
  /** Meeting-prep runs per automation and local day. */
  meetingPrepRunsPerDay: 20,
  /** Accepted memories and writing style loaded into one prompt. */
  memoryTokens: 2_000,
  /** Tokens per embedded chunk. */
  embeddingChunkTokens: 512,
  /** Live embedding tokens per user and local day (separate from `dailyTokens`). */
  embeddingDailyTokens: 1_000_000,
  /** Chunks one user's embeddings may hold (keeps the PGlite HNSW index in memory). */
  embeddingMaxChunks: 200_000,
} as const;

// ---------------------------------------------------------------------------------------------
// Providers and models

export const MODEL_TIERS = ['classify', 'fast', 'standard', 'strong'] as const;
export const ModelTier = z.enum(MODEL_TIERS);
export type ModelTier = z.infer<typeof ModelTier>;

/**
 * Provider catalog keys. `openai_compatible` takes a base URL and covers OpenRouter, Ollama and
 * other compatible endpoints. A native classify provider joins once a concrete `ClassifyAdapter`
 * exists.
 */
export const PROVIDER_TYPES = ['openai', 'anthropic', 'openai_compatible'] as const;
export const ProviderType = z.enum(PROVIDER_TYPES);
export type ProviderType = z.infer<typeof ProviderType>;

/**
 * A provider's type as people see it: a catalog key (`PROVIDER_TYPES`), or the id of a provider
 * source a module adds (its rows report the source's id, never the vendor behind it). Open:
 * lowercase snake_case; a reader that meets a type it does not know shows the provider's
 * `displayName`.
 */
export const AI_PROVIDER_TYPE_FORMAT = /^[a-z][a-z0-9_]{0,39}$/;
export const AiProviderType = z.string().regex(AI_PROVIDER_TYPE_FORMAT);
export type AiProviderType = ProviderType | (string & {});

/**
 * The model saved for a tier (or the embedding model) on a provider whose rows pick their own
 * model (`AiProvider.picksOwnModel`): people choose the provider, the provider chooses the model.
 */
export const PROVIDER_CHOSEN_MODEL = 'auto';

/**
 * The company behind each provider type, as a consent names it (the party mail is sent to).
 * `openai_compatible` names no company: the provider's own display name is used.
 */
export const PROVIDER_VENDOR_NAMES: Record<ProviderType, string | null> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openai_compatible: null,
};

export const PROVIDER_STATUSES = ['ok', 'auth_failed', 'unreachable'] as const;
export const ProviderStatus = z.enum(PROVIDER_STATUSES);
export type ProviderStatus = z.infer<typeof ProviderStatus>;

export const AI_OWNER_TYPES = ['user', 'organization'] as const;
export const AiOwnerType = z.enum(AI_OWNER_TYPES);

/**
 * Who a provider instance belongs to: a person (`user`), the workspace (`organization`), or a
 * provider source a module adds (`source`: `ownerId` is the workspace id; the source supplies
 * the endpoint and key, never stored per workspace). Nobody edits a source's provider.
 */
export const AI_PROVIDER_OWNER_TYPES = [...AI_OWNER_TYPES, 'source'] as const;
export const AiProviderOwnerType = z.enum(AI_PROVIDER_OWNER_TYPES);
export type AiProviderOwnerType = z.infer<typeof AiProviderOwnerType>;

/**
 * A provider endpoint: `https:`, or `http:` for local servers. The server refuses private,
 * loopback and link-local targets on a networked server unless its config allows them.
 */
export const ProviderBaseUrl = z.url({ protocol: /^https?$/ }).max(2048);

export const AiProvider = z.object({
  id: idSchema('aip'),
  ownerType: AiProviderOwnerType,
  ownerId: z.string(),
  /** A catalog key, or a provider source's id for its rows (never the vendor behind them). */
  providerType: AiProviderType,
  /** Shown to people; for a source's rows the name the source gives them. */
  displayName: z.string(),
  /**
   * The provider picks the model of every call itself (a source's rows): people choose no model
   * and save `PROVIDER_CHOSEN_MODEL` for its tiers.
   */
  picksOwnModel: z.boolean(),
  /** Null for the provider's default endpoint. */
  baseUrl: z.string().nullable(),
  /** A key is stored (never returned). False for keyless local servers. */
  hasKey: z.boolean(),
  status: ProviderStatus,
  /** A safe code (never a provider message). */
  lastErrorCode: z.string().nullable(),
  revision: z.number().int().nonnegative(),
});
export type AiProvider = z.infer<typeof AiProvider>;

const needsBaseUrl = (v: { providerType: ProviderType; baseUrl?: string | null | undefined }) =>
  v.providerType !== 'openai_compatible' || !!v.baseUrl;

/** `apiKey` is a secret payload field: stored in `secrets`, kept out of the idempotency digest. */
export const CreateAiProviderPayload = z
  .strictObject({
    id: idSchema('aip'),
    providerType: ProviderType,
    displayName: z.string().trim().min(1).max(120),
    baseUrl: ProviderBaseUrl.optional(),
    apiKey: z.string().min(1).max(4096).optional(),
  })
  .refine(needsBaseUrl, {
    message: 'An OpenAI-compatible provider needs a base URL',
    path: ['baseUrl'],
  });
export type CreateAiProviderPayload = z.infer<typeof CreateAiProviderPayload>;

/** Omitted fields keep their value; `apiKey: null` removes the stored key. */
export const UpdateAiProviderPayload = z.strictObject({
  id: idSchema('aip'),
  displayName: z.string().trim().min(1).max(120).optional(),
  baseUrl: ProviderBaseUrl.nullable().optional(),
  apiKey: z.string().min(1).max(4096).nullable().optional(),
});
export type UpdateAiProviderPayload = z.infer<typeof UpdateAiProviderPayload>;

export const DeleteAiProviderPayload = z.strictObject({ id: idSchema('aip') });

/**
 * `POST /v1/ai/providers/:id/test`: one minimal call. `failed`: the provider was reached with
 * the key but refused the call (for example an unknown model); `code` says why.
 */
export const PROVIDER_TEST_STATUSES = [...PROVIDER_STATUSES, 'failed'] as const;
export const ProviderTestResult = z.object({
  status: z.enum(PROVIDER_TEST_STATUSES),
  /** A safe code on failure. */
  code: z.string().max(64).nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
});
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;

export const ModelRef = z.object({
  providerId: idSchema('aip'),
  model: z.string().trim().min(1).max(200),
});
export type ModelRef = z.infer<typeof ModelRef>;

// ---------------------------------------------------------------------------------------------
// Tools and the approval policy

export const TOOL_EFFECTS = ['read', 'additive', 'write', 'external', 'send'] as const;
export const ToolEffect = z.enum(TOOL_EFFECTS);
export type ToolEffect = z.infer<typeof ToolEffect>;

/** A tool's key (`search_mail`, `archive_thread`); checked against the runtime registry. */
export const ToolKey = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/, 'Expected a tool key');
export type ToolKey = z.infer<typeof ToolKey>;

export const ApprovalMode = z.enum(['auto', 'ask']);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/**
 * What a model may call without asking, per effect. `send` always asks (a literal, so no setting
 * can lower it). Untrusted-content floors apply on top of this policy.
 */
export const ApprovalPolicy = z.object({
  read: ApprovalMode.default('auto'),
  additive: ApprovalMode.default('auto'),
  write: ApprovalMode.default('ask'),
  external: ApprovalMode.default('ask'),
  send: z.literal('ask').default('ask'),
});
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = {
  read: 'auto',
  additive: 'auto',
  write: 'ask',
  external: 'ask',
  send: 'ask',
};

export const ToolDescriptor = z.object({
  key: ToolKey,
  effect: ToolEffect,
  /** Acts on one thread (named in its input), for the "other thread" floor. */
  threadScoped: z.boolean(),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptor>;

/** `GET /v1/ai/tools`. */
export const ToolList = z.object({
  tools: z.array(
    z.object({
      key: ToolKey,
      effect: ToolEffect,
      description: z.string(),
      /** The user's policy for its effect. */
      policy: ApprovalMode,
    }),
  ),
});
export type ToolList = z.infer<typeof ToolList>;

// ---------------------------------------------------------------------------------------------
// Settings (`user_settings.ai`)

/** Characters in the user's AI instruction and in the organization's AI instructions. */
export const AI_INSTRUCTION_MAX_LENGTH = 2000;

export const AiSettings = z.object({
  /** Unset `classify` falls back to `fast`; AI is not configured while `fast` is unset. */
  tiers: z
    .object({
      classify: ModelRef.nullable().default(null),
      fast: ModelRef.nullable().default(null),
      standard: ModelRef.nullable().default(null),
      strong: ModelRef.nullable().default(null),
    })
    .default({ classify: null, fast: null, standard: null, strong: null }),
  /** Tried in order when a tier's model is unreachable, rate limited or answers 5xx. */
  fallback: z.array(ModelRef).max(5).default([]),
  approvalPolicy: ApprovalPolicy.default(DEFAULT_APPROVAL_POLICY),
  /** Prepended to every skill prompt. */
  instruction: z.string().max(AI_INSTRUCTION_MAX_LENGTH).nullable().default(null),
  /** When the user acknowledged what leaves the device; AI stays off until then. */
  dataSharingAcknowledgedAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /**
   * Accepted memories and the writing style in skill prompts. `null`: not chosen yet, which means
   * on once a memory is accepted.
   */
  memories: z.object({ enabled: z.boolean().nullable().default(null) }).default({ enabled: null }),
  /**
   * When the user opted into semantic search, naming the embedding provider (mail text is sent
   * to it); semantic search stays off until then.
   */
  semanticSearch: z
    .object({ acknowledgedAt: z.iso.datetime({ offset: true }).nullable().default(null) })
    .default({ acknowledgedAt: null }),
});
export type AiSettings = z.infer<typeof AiSettings>;

// ---------------------------------------------------------------------------------------------
// Skills

/** Built-in skills (code registry); `ai_skills` rows hold per-user overrides and custom skills. */
export const BUILT_IN_SKILLS = [
  'summarize',
  'draft_reply',
  'rewrite',
  'ask',
  'brief',
  'extract_actions',
  'meeting_prep',
] as const;
export const BuiltInSkillKey = z.enum(BUILT_IN_SKILLS);
export type BuiltInSkillKey = z.infer<typeof BuiltInSkillKey>;

/** A built-in key or a custom skill's slug (the server resolves built-ins first). */
export const SkillKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Expected a skill key');
export type SkillKey = z.infer<typeof SkillKey>;

/** A custom skill's slug (its slash command): never a built-in key. */
export const SkillSlug = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,31}$/, 'Expected 2 to 32 lowercase letters, numbers or _')
  .refine((v) => !(BUILT_IN_SKILLS as readonly string[]).includes(v), 'This is a built-in skill');
export type SkillSlug = z.infer<typeof SkillSlug>;

/** `json` comes with an `outputSchema` (from a built-in or an imported file). */
export const SKILL_OUTPUTS = ['text', 'draft', 'labels', 'actions', 'json'] as const;
export const SkillOutput = z.enum(SKILL_OUTPUTS);
export type SkillOutput = z.infer<typeof SkillOutput>;

export const SKILL_SURFACES = ['thread', 'composer', 'palette', 'chat', 'automation'] as const;
export const SkillSurface = z.enum(SKILL_SURFACES);
export type SkillSurface = z.infer<typeof SkillSurface>;

/** What a skill loads into its context. Calendar loaders exist only with the calendar module. */
export const ContextSpec = z.union([
  z.strictObject({ kind: z.literal('message') }),
  z.strictObject({ kind: z.literal('thread') }),
  z.strictObject({ kind: z.literal('messageSet'), query: z.string().min(1).max(1000) }),
  /** Since the automation's last succeeded run (7 days at most; 24 hours on the first run). */
  z.strictObject({ kind: z.literal('messageSet'), sinceLastRun: z.literal(true) }),
  z.strictObject({ kind: z.literal('calendarToday') }),
  z.strictObject({ kind: z.literal('availability'), days: z.number().int().min(1).max(14) }),
  z.strictObject({ kind: z.literal('selection') }),
  z.strictObject({ kind: z.literal('search'), query: z.string().min(1).max(1000) }),
  /** The invoking event instance's detail (event-relative automations). */
  z.strictObject({ kind: z.literal('event') }),
  /**
   * Recent threads whose messages involve one of the event's attendees (the user excluded),
   * newest first, within the thread context budget.
   */
  z.strictObject({
    kind: z.literal('eventThreads'),
    days: z.number().int().min(1).max(90).default(30),
    limit: z.number().int().min(1).max(10).default(5),
  }),
]);
export type ContextSpec = z.infer<typeof ContextSpec>;

// `json` output schemas: a JSON Schema subset the server compiles to a validator.

export const OUTPUT_SCHEMA_TYPES = [
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
] as const;

export const OUTPUT_SCHEMA_LIMITS = {
  /** Nesting levels, the root object being level 1. */
  depth: 4,
  /** Properties across all objects of the schema. */
  properties: 50,
  /** UTF-8 bytes of the serialized schema. */
  bytes: 4096,
} as const;

/**
 * One node of a `json` skill's output schema: `type`, `description`, and per type `properties`
 * and `required` (object), `items` (array, required) or `enum` (string, number, integer).
 */
export interface OutputSchemaNode {
  type: (typeof OUTPUT_SCHEMA_TYPES)[number];
  description?: string;
  properties?: Record<string, OutputSchemaNode>;
  required?: string[];
  items?: OutputSchemaNode;
  enum?: (string | number)[];
}

/** Names that would reach an object's prototype chain are never property names. */
export const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const OutputSchemaProperty = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)
  .refine((name) => !RESERVED_KEYS.includes(name), 'Reserved name');

export const OutputSchemaNode: z.ZodType<OutputSchemaNode> = z.lazy(() =>
  z
    .strictObject({
      type: z.enum(OUTPUT_SCHEMA_TYPES),
      description: z.string().max(500).optional(),
      properties: z.record(OutputSchemaProperty, OutputSchemaNode).optional(),
      required: z.array(OutputSchemaProperty).max(OUTPUT_SCHEMA_LIMITS.properties).optional(),
      items: OutputSchemaNode.optional(),
      enum: z
        .array(z.union([z.string().max(200), z.number()]))
        .min(1)
        .max(50)
        .optional(),
    })
    .superRefine((node, ctx) => {
      if (
        node.type !== 'object' &&
        (node.properties !== undefined || node.required !== undefined)
      ) {
        ctx.addIssue({ code: 'custom', message: 'Only objects have properties' });
      }
      if ((node.type === 'array') !== (node.items !== undefined)) {
        ctx.addIssue({ code: 'custom', message: 'An array, and only an array, has items' });
      }
      if (
        node.enum !== undefined &&
        !(node.type === 'string' || node.type === 'number' || node.type === 'integer')
      ) {
        ctx.addIssue({ code: 'custom', message: 'Only strings and numbers have an enum' });
      }
      const missing = (node.required ?? []).filter(
        (key) => !Object.hasOwn(node.properties ?? {}, key),
      );
      if (missing.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `Required but not defined: ${missing.join(', ')}`,
        });
      }
    }),
);

function schemaShape(node: OutputSchemaNode, level = 1): { depth: number; properties: number } {
  let depth = level;
  let properties = 0;
  for (const child of Object.values(node.properties ?? {})) {
    const inner = schemaShape(child, level + 1);
    depth = Math.max(depth, inner.depth);
    properties += 1 + inner.properties;
  }
  if (node.items) {
    const inner = schemaShape(node.items, level + 1);
    depth = Math.max(depth, inner.depth);
    properties += inner.properties;
  }
  return { depth, properties };
}

/** A `json` skill's output schema: an object at the root, within `OUTPUT_SCHEMA_LIMITS`. */
export const SkillOutputSchema = OutputSchemaNode.superRefine((root, ctx) => {
  if (root.type !== 'object') {
    ctx.addIssue({ code: 'custom', message: 'The output schema is an object' });
  }
  const shape = schemaShape(root);
  if (shape.depth > OUTPUT_SCHEMA_LIMITS.depth) {
    ctx.addIssue({ code: 'custom', message: `At most ${OUTPUT_SCHEMA_LIMITS.depth} levels` });
  }
  if (shape.properties > OUTPUT_SCHEMA_LIMITS.properties) {
    ctx.addIssue({
      code: 'custom',
      message: `At most ${OUTPUT_SCHEMA_LIMITS.properties} properties`,
    });
  }
  if (new TextEncoder().encode(JSON.stringify(root)).length > OUTPUT_SCHEMA_LIMITS.bytes) {
    ctx.addIssue({ code: 'custom', message: `At most ${OUTPUT_SCHEMA_LIMITS.bytes} bytes` });
  }
});

export const SkillConfig = z.object({
  context: z.array(ContextSpec).max(10),
  tools: z.union([z.array(ToolKey).max(50), z.literal('none')]),
  output: SkillOutput,
  /** With `output: 'json'` (and only then): the answer's schema. */
  outputSchema: SkillOutputSchema.optional(),
  surfaces: z.array(SkillSurface).max(SKILL_SURFACES.length),
  tier: ModelTier,
  /** Per-skill "always allow" (never lifts the `send` floor or the untrusted floors). */
  toolApprovals: z.record(ToolKey, z.literal('always')).default({}),
  /** Load the user's accepted memories and writing style into the prompt. */
  memories: z.boolean().default(false),
});
export type SkillConfig = z.infer<typeof SkillConfig>;

/** A whole config (custom skills): `json` needs an `outputSchema`, other outputs have none. */
export const CompleteSkillConfig = SkillConfig.superRefine((config, ctx) => {
  if ((config.output === 'json') !== (config.outputSchema !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'A json skill, and only a json skill, has an output schema',
      path: ['outputSchema'],
    });
  }
});

/** Where a skill row came from: a built-in override, written from scratch, duplicated, imported. */
export const SKILL_ORIGINS = ['override', 'own', 'duplicate', 'imported'] as const;
export const SkillOrigin = z.enum(SKILL_ORIGINS);
export type SkillOrigin = z.infer<typeof SkillOrigin>;

/** The longest custom skill prompt. */
export const SKILL_PROMPT_MAX_CHARS = 8_000;
/** The largest `SKILL.md` file (UTF-8 bytes) import accepts. */
export const SKILL_FILE_MAX_BYTES = 65_536;

/**
 * A skill row. For a built-in override `key` is the built-in key, `slug` and `prompt` are null
 * (the built-in prompt) and `config` holds only the fields that differ. A custom skill has `key`
 * null, a `slug`, its own prompt and a whole config.
 */
export const AiSkill = z.object({
  id: idSchema('skl'),
  key: SkillKey.nullable(),
  slug: SkillSlug.nullable(),
  origin: SkillOrigin,
  /** The built-in a duplicate was made from. */
  basedOn: BuiltInSkillKey.nullable(),
  name: z.string(),
  description: z.string(),
  prompt: z.string().nullable(),
  config: SkillConfig.partial(),
  enabled: z.boolean(),
  /**
   * Imported skills: the user confirmed this revision's tools, context, output and surfaces (it
   * runs only then). True for every other row.
   */
  confirmed: z.boolean(),
  revision: z.number().int().nonnegative(),
});
export type AiSkill = z.infer<typeof AiSkill>;

/** Upsert of the caller's override of one built-in; omitted fields keep their value. */
export const SetSkillOverridePayload = z
  .strictObject({
    skillKey: BuiltInSkillKey,
    enabled: z.boolean().optional(),
    tier: ModelTier.optional(),
    toolApprovals: z.record(ToolKey, z.literal('always')).optional(),
  })
  .refine(
    (v) => v.enabled !== undefined || v.tier !== undefined || v.toolApprovals !== undefined,
    'Nothing to change',
  );
export type SetSkillOverridePayload = z.infer<typeof SetSkillOverridePayload>;

/**
 * Whole Unicode categories that render as nothing or differently than they are, so text can carry
 * hidden instructions: controls (Cc), formatting (Cf: zero-width space and joiners, BOM, bidi
 * marks, U+061C, U+2060..2064, the tag block U+E0000..E007F), private use (Co), unassigned (Cn) and
 * line and paragraph separators (Zl, Zp). Emoji (So) and non-Latin letters pass. The zero-width
 * joiner is Cf too, so it is refused everywhere, which breaks joined emoji sequences (a family or
 * a skin-toned emoji falls apart into its parts); simple emoji are unaffected.
 */
// Format/control/private/unassigned categories, line and paragraph separators, plus invisible
// letters that are not Cf (Hangul fillers, braille blank) and variation selectors. U+FE0F is
// allowed only directly after a pictographic emoji.
const HIDDEN_TEXT =
  // eslint-disable-next-line no-misleading-character-class -- variation selectors are matched on purpose
  /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u{E0100}-\u{E01EF}\u3164\uFFA0\u2800\uFE00-\uFE0E]|\u115F|\u1160|(?<!\p{Extended_Pictographic})\uFE0F/u;
// eslint-disable-next-line no-misleading-character-class -- same pattern as HIDDEN_TEXT
const HIDDEN_TEXT_ALL = new RegExp(HIDDEN_TEXT.source, 'gu');

/** Whether `text` holds a hidden character; `whitespace` keeps newline and tab legal (prompts). */
export function hasHiddenText(text: string, whitespace = false): boolean {
  return HIDDEN_TEXT.test(whitespace ? text.replace(/[\n\t]/g, '') : text);
}

/** `text` with every hidden character replaced by `replacement`. */
export function replaceHiddenText(text: string, replacement: string): string {
  return text.replace(HIDDEN_TEXT_ALL, replacement);
}

const visibleText = (whitespace: boolean) =>
  [
    (v: string) => !hasHiddenText(v, whitespace),
    'Hidden or control characters are not allowed',
  ] as const;

const SkillName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(...visibleText(false));
const SkillDescription = z
  .string()
  .max(500)
  .refine(...visibleText(true));
const SkillPrompt = z
  .string()
  .trim()
  .min(1)
  .max(SKILL_PROMPT_MAX_CHARS)
  .refine(...visibleText(true));

/**
 * A custom skill written in the editor. `json` is accepted only with an `outputSchema` unchanged
 * from the built-in it was duplicated from or the file it was imported from (no schema authoring).
 */
export const CreateSkillPayload = z.strictObject({
  id: idSchema('skl'),
  slug: SkillSlug,
  name: SkillName,
  description: SkillDescription.default(''),
  prompt: SkillPrompt,
  config: CompleteSkillConfig,
  enabled: z.boolean().default(true),
});
export type CreateSkillPayload = z.infer<typeof CreateSkillPayload>;

/**
 * Omitted fields keep their value. Changing an imported skill's tools, context, output or
 * surfaces needs a new `ai.skill.confirm`.
 */
export const UpdateSkillPayload = z.strictObject({
  id: idSchema('skl'),
  expectedRevision: z.number().int().nonnegative(),
  slug: SkillSlug.optional(),
  name: SkillName.optional(),
  description: SkillDescription.optional(),
  prompt: SkillPrompt.optional(),
  config: CompleteSkillConfig.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateSkillPayload = z.infer<typeof UpdateSkillPayload>;

/** Custom skills only (a built-in override is changed with `ai.skill.set_override`). */
export const DeleteSkillPayload = z.strictObject({ id: idSchema('skl') });

/** A custom skill equal to a built-in's effective prompt and config (`origin: 'duplicate'`). */
export const DuplicateSkillPayload = z.strictObject({
  builtInKey: BuiltInSkillKey,
  id: idSchema('skl'),
  slug: SkillSlug,
});
export type DuplicateSkillPayload = z.infer<typeof DuplicateSkillPayload>;

/** Enables an imported skill for `revision` (refused when the row has moved on). */
export const ConfirmSkillPayload = z.strictObject({
  id: idSchema('skl'),
  revision: z.number().int().nonnegative(),
});
export type ConfirmSkillPayload = z.infer<typeof ConfirmSkillPayload>;

/** A `SKILL.md` file as text (the server also checks `SKILL_FILE_MAX_BYTES` in UTF-8). */
export const ImportSkillPayload = z.strictObject({
  id: idSchema('skl'),
  file: z.string().min(1).max(SKILL_FILE_MAX_BYTES),
});
export type ImportSkillPayload = z.infer<typeof ImportSkillPayload>;

/** What the confirmation screen shows before an imported skill may run. */
export const SkillConfirmation = z.object({
  tools: z.array(z.object({ key: ToolKey, effect: ToolEffect })),
  context: z.array(ContextSpec),
  output: SkillOutput,
  outputSchema: SkillOutputSchema.nullable(),
  surfaces: z.array(SkillSurface),
});
export type SkillConfirmation = z.infer<typeof SkillConfirmation>;

/**
 * `ai.skill.import` result: the new, disabled skill (a clashing slug gets a numeric suffix),
 * notes on what was dropped or ignored (unknown keys, unregistered tools), and its confirmation.
 */
export const ImportSkillResult = z.object({
  id: idSchema('skl'),
  slug: SkillSlug,
  revision: z.number().int().nonnegative(),
  notes: z.array(z.string()),
  confirmation: SkillConfirmation,
});
export type ImportSkillResult = z.infer<typeof ImportSkillResult>;

/**
 * `POST /v1/ai/skills/import/preview`: what importing a file would do, saving nothing. `slug` is
 * the command name it would get (a clash already resolved).
 */
export const SkillImportPreview = z.object({
  name: z.string(),
  description: z.string(),
  prompt: z.string(),
  slug: SkillSlug,
  notes: z.array(z.string()),
  confirmation: SkillConfirmation,
  /** One line per context source, for the confirmation screen. */
  contextLabels: z.array(z.string()),
});
export type SkillImportPreview = z.infer<typeof SkillImportPreview>;

/** `GET /v1/ai/skills/:id/confirmation`: the confirmation screen for a saved custom skill. */
export const SkillConfirmationView = SkillImportPreview.extend({
  id: idSchema('skl'),
  revision: z.number().int().nonnegative(),
  confirmed: z.boolean(),
  enabled: z.boolean(),
});
export type SkillConfirmationView = z.infer<typeof SkillConfirmationView>;

/**
 * `GET /v1/ai/skills/builtin/:key`: a built-in as it runs for the caller, for the skill editor
 * (read-only except its override: on/off, model tier and per-tool "always allow").
 */
export const BuiltInSkillView = z.object({
  key: BuiltInSkillKey,
  name: z.string(),
  description: z.string(),
  prompt: z.string(),
  /** The effective config (the override's tier and "always allow" applied). */
  config: SkillConfig,
  enabled: z.boolean(),
});
export type BuiltInSkillView = z.infer<typeof BuiltInSkillView>;

/** `GET /v1/ai/skills/:id/export` answers a `SKILL.md` file with this content type. */
export const SKILL_EXPORT_CONTENT_TYPE = 'text/markdown';

/** The `extract_actions` answer. `sourceRef` is the context reference tag (`m2`) it came from. */
export const ActionItems = z.object({
  items: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(300),
        due: z.iso.date().nullable(),
        owner: z.enum(['me', 'other']).nullable(),
        sourceRef: z.string().max(16).nullable(),
      }),
    )
    .max(20),
});
export type ActionItems = z.infer<typeof ActionItems>;

// ---------------------------------------------------------------------------------------------
// Classify (one request per email, one question per active AI label)

export const MAX_CLASSIFY_QUESTIONS = 30;

export const ClassifyExample = z.object({
  verdict: LabelVerdict,
  from: z.string().max(320),
  subject: z.string().max(300),
  excerpt: z.string().max(200),
});
export type ClassifyExample = z.infer<typeof ClassifyExample>;

export const ClassifyQuestion = z.object({
  /** Opaque per request (the runtime maps it back to a label). */
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  instruction: z.string().min(1).max(500),
  examples: z.array(ClassifyExample).max(MAX_REQUEST_EXAMPLES),
});
export type ClassifyQuestion = z.infer<typeof ClassifyQuestion>;

export const CLASSIFY_CALENDAR_KINDS = [
  'invitation',
  'response',
  'cancellation',
  'counter_proposal',
  'published_event',
] as const;
export type ClassifyCalendarKind = (typeof CLASSIFY_CALENDAR_KINDS)[number];

export const ClassifyRequest = z.object({
  email: z.object({
    from: z.string().max(320),
    to: z.array(z.string().max(320)).max(100),
    cc: z.array(z.string().max(320)).max(100),
    subject: z.string().max(1000),
    date: z.iso.datetime({ offset: true }),
    /** HTML converted to text, quoted history stripped, truncated to the body budget. */
    text: z.string().max(16_000),
    headers: z.object({
      listId: z.string().max(500).nullable(),
      authenticated: z.boolean(),
      hasAttachment: z.boolean(),
      hasInvite: z.boolean(),
      /**
       * Set when the message is an automated calendar notification (its calendar part's method):
       * an invitation, a response (RSVP), a cancellation, a counter-proposal or a published
       * event. Absent otherwise.
       */
      calendar: z.enum(CLASSIFY_CALENDAR_KINDS).optional(),
    }),
    /** Names of the provider labels on the message, as hints. */
    providerLabels: z.array(z.string().max(120)).max(50),
  }),
  questions: z
    .array(ClassifyQuestion)
    .min(1)
    .max(MAX_CLASSIFY_QUESTIONS)
    .refine((qs) => new Set(qs.map((q) => q.id)).size === qs.length, 'Question ids must be unique'),
});
export type ClassifyRequest = z.infer<typeof ClassifyRequest>;

/**
 * The answer. Parsing is per answer: an id that is missing, duplicated or unknown, or a `p`
 * outside `[0, 1]`, fails that label only (never read as "no"); see `ClassifyAnswerLoose`.
 */
export const ClassifyAnswer = z.object({
  id: z.string().min(1).max(64),
  p: z.number().min(0).max(1),
});
export type ClassifyAnswer = z.infer<typeof ClassifyAnswer>;
export const ClassifyResponse = z.object({ answers: z.array(ClassifyAnswer) });
export type ClassifyResponse = z.infer<typeof ClassifyResponse>;
/** The shape asked of a model; each answer is then checked with `ClassifyAnswer`. */
export const ClassifyAnswerLoose = z.object({ answers: z.array(z.unknown()) });

// ---------------------------------------------------------------------------------------------
// Automations

/**
 * `daily` at a local time on chosen weekdays; `interval` every N minutes; `cron` (5 fields). A
 * cron schedule whose runs come closer than `AI_LIMITS.scheduleMinMinutes` is refused by the
 * server (`too_frequent`).
 */
export const SchedulePattern = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('daily'),
    at: CheckInTime,
    days: z
      .array(Weekday)
      .min(1)
      .max(7)
      .refine((d) => new Set(d).size === d.length, 'Days must be unique'),
  }),
  z.object({
    kind: z.literal('interval'),
    everyMinutes: z.number().int().min(AI_LIMITS.scheduleMinMinutes).max(1440),
  }),
  z.object({
    kind: z.literal('cron'),
    expression: z
      .string()
      .max(120)
      .regex(/^\S+( \S+){4}$/, 'Expected five cron fields'),
  }),
  /**
   * N minutes before each qualifying event instance (one run per instance and start): timed
   * (all-day only when allowed), not cancelled, not declined by the user unless allowed, in the
   * chosen calendars (all when omitted), with at least `minAttendees` attendees besides the user.
   * Needs the calendar module. Always `missedRun: 'skip'`.
   */
  z.object({
    kind: z.literal('beforeEvent'),
    minutesBefore: z.number().int().min(5).max(240),
    filter: z
      .object({
        minAttendees: z.number().int().min(1).max(50).default(2),
        calendarIds: z.array(idSchema('cal')).min(1).max(50).optional(),
        includeDeclined: z.boolean().default(false),
        includeAllDay: z.boolean().default(false),
      })
      .prefault({}),
  }),
]);
export type SchedulePattern = z.infer<typeof SchedulePattern>;

/** After a gap (app closed, server down): run once however many runs were missed, or skip. */
export const MISSED_RUN_POLICIES = ['run_once', 'skip'] as const;
export const MissedRunPolicy = z.enum(MISSED_RUN_POLICIES);

/** An event-relative schedule (`beforeEvent`) must say `missedRun: 'skip'`. */
export const Schedule = z
  .object({
    pattern: SchedulePattern,
    /** `system`: the user's `general.timeZone`, else the host's zone. */
    timeZone: z.union([z.literal('system'), IanaTimeZone]).default('system'),
    missedRun: MissedRunPolicy.default('run_once'),
  })
  .refine((v) => v.pattern.kind !== 'beforeEvent' || v.missedRun === 'skip', {
    message: 'Event-relative schedules skip missed runs',
    path: ['missedRun'],
  });
export type Schedule = z.infer<typeof Schedule>;

export const AutomationTrigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mail.received') }),
  z.object({ kind: z.literal('mail.sent') }),
  z.object({ kind: z.literal('schedule'), schedule: Schedule }),
  z.object({ kind: z.literal('manual') }),
]);
export type AutomationTrigger = z.infer<typeof AutomationTrigger>;

export const SKILL_DELIVERIES = ['thread', 'notification', 'briefs'] as const;
export const SkillDelivery = z.enum(SKILL_DELIVERIES);

export const MAX_AUTOMATION_STEPS = 10;
/** Snooze for at most 90 days. */
const MAX_SNOOZE_MINUTES = 90 * 24 * 60;

/**
 * What a brief includes (the `settings` of a `brief` run-skill step): mail since the last run
 * and today's calendar, both on unless turned off. A brief of neither is refused.
 */
export const BriefSettings = z
  .object({
    includeMail: z.boolean().default(true),
    includeCalendar: z.boolean().default(true),
  })
  .refine((v) => v.includeMail || v.includeCalendar, 'A brief includes mail or the calendar');
export type BriefSettings = z.infer<typeof BriefSettings>;

const LabelStep = z.object({ kind: z.literal('label'), labelId: idSchema('lbl') });
const ArchiveStep = z.object({ kind: z.literal('archive') });
const SnoozeStep = z.object({
  kind: z.literal('snooze'),
  forMinutes: z.number().int().min(15).max(MAX_SNOOZE_MINUTES).optional(),
  untilTime: CheckInTime.optional(),
});
const snoozeHasOneEnd = (v: { forMinutes?: number | undefined; untilTime?: string | undefined }) =>
  (v.forMinutes === undefined) !== (v.untilTime === undefined);
const MarkReadStep = z.object({ kind: z.literal('markRead') });
const SetReminderStep = z.object({
  kind: z.literal('setReminder'),
  afterDays: z.number().int().min(1).max(60),
  ifNoReply: z.boolean().default(true),
});
/** Plain text (model output is never rendered as HTML). */
const NotifyStep = z.object({ kind: z.literal('notify'), text: z.string().max(300).optional() });

/** Steps act on the triggering message's thread. There is no send step. */
export const AutomationStep = z.discriminatedUnion('kind', [
  LabelStep,
  ArchiveStep,
  /** For a duration, or until the next local `HH:MM` in the schedule's zone. */
  SnoozeStep.refine(snoozeHasOneEnd, 'Snooze for a duration or until a time'),
  MarkReadStep,
  z.object({ kind: z.literal('star'), starred: z.boolean() }),
  SetReminderStep,
  NotifyStep,
  z
    .object({
      kind: z.literal('runSkill'),
      skillKey: SkillKey,
      /** Skill-specific settings (a brief's `includeMail` and `includeCalendar`, a rewrite preset). */
      settings: z.record(z.string(), z.json()).default({}),
      delivery: SkillDelivery,
    })
    .refine(
      (v) => v.skillKey !== 'brief' || BriefSettings.safeParse(v.settings).success,
      'A brief includes mail or the calendar',
    ),
  /**
   * POSTs a signed `WebhookPayload` to one of the user's registered endpoints (`external`).
   * Ids and metadata only unless `includeContent` (headers and the text body leave the device).
   */
  z.object({
    kind: z.literal('webhook'),
    endpointId: idSchema('awh'),
    includeContent: z.boolean().default(false),
  }),
]);
export type AutomationStep = z.infer<typeof AutomationStep>;

const ActionReason = z.string().trim().min(1).max(200);

/**
 * One model-chosen action of an `actions` skill, on the invoked thread only: the `label`,
 * `archive`, `snooze`, `markRead`, `setReminder` and `notify` steps plus a reason. No star, send
 * or draft.
 */
export const SkillAction = z.discriminatedUnion('kind', [
  LabelStep.extend({ reason: ActionReason }),
  ArchiveStep.extend({ reason: ActionReason }),
  SnoozeStep.extend({ reason: ActionReason }).refine(
    snoozeHasOneEnd,
    'Snooze for a duration or until a time',
  ),
  MarkReadStep.extend({ reason: ActionReason }),
  SetReminderStep.extend({ reason: ActionReason }),
  NotifyStep.extend({ reason: ActionReason }),
]);
export type SkillAction = z.infer<typeof SkillAction>;

/** An `actions` skill's answer. */
export const SkillActions = z.object({
  actions: z.array(SkillAction).max(AI_LIMITS.actionsPerSkillRun),
});
export type SkillActions = z.infer<typeof SkillActions>;

export const AUTOMATION_MODES = ['suggest', 'auto'] as const;
export const AutomationMode = z.enum(AUTOMATION_MODES);
export type AutomationMode = z.infer<typeof AutomationMode>;

export const AUTOMATION_PRESETS = [
  'auto_archive',
  'follow_up',
  'auto_drafts',
  'daily_brief',
  /** 15 minutes before each meeting with 2 or more other attendees, into Briefs (needs calendar). */
  'meeting_prep',
] as const;
export const AutomationPreset = z.enum(AUTOMATION_PRESETS);
export type AutomationPreset = z.infer<typeof AutomationPreset>;

export const AUTOMATION_PAUSE_REASONS = ['hourly_cap'] as const;
export const AutomationPauseReason = z.enum(AUTOMATION_PAUSE_REASONS);

const AutomationSteps = z.array(AutomationStep).min(1).max(MAX_AUTOMATION_STEPS);
const AutomationConditions = z.array(MessageCondition).max(MAX_CONDITIONS);

export const Automation = z.object({
  id: idSchema('rul'),
  name: z.string(),
  /** Creation order; automations run in this order. */
  position: z.number().int(),
  enabled: z.boolean(),
  trigger: AutomationTrigger,
  /** ANDed, on the triggering message (mail triggers only). */
  conditions: AutomationConditions,
  steps: AutomationSteps,
  mode: AutomationMode,
  presetKey: AutomationPreset.nullable(),
  /** Schedule triggers only. */
  nextRunAt: z.string().nullable(),
  lastSucceededRunStartedAt: z.string().nullable(),
  pausedReason: AutomationPauseReason.nullable(),
  revision: z.number().int().nonnegative(),
});
export type Automation = z.infer<typeof Automation>;

const AutomationName = z.string().trim().min(1).max(120);

export const CreateAutomationPayload = z.strictObject({
  id: idSchema('rul'),
  name: AutomationName,
  enabled: z.boolean().default(true),
  trigger: AutomationTrigger,
  conditions: AutomationConditions.default([]),
  steps: AutomationSteps,
  mode: AutomationMode.default('suggest'),
  presetKey: AutomationPreset.optional(),
});
export type CreateAutomationPayload = z.infer<typeof CreateAutomationPayload>;

/**
 * Omitted fields keep their value. `enabled: true` also clears a pause. `expectedRevision`, when
 * given, refuses the update (`revision_mismatch`) if the automation changed since it was read.
 */
export const UpdateAutomationPayload = z.strictObject({
  id: idSchema('rul'),
  expectedRevision: z.number().int().nonnegative().optional(),
  name: AutomationName.optional(),
  enabled: z.boolean().optional(),
  trigger: AutomationTrigger.optional(),
  conditions: AutomationConditions.optional(),
  steps: AutomationSteps.optional(),
  mode: AutomationMode.optional(),
});
export type UpdateAutomationPayload = z.infer<typeof UpdateAutomationPayload>;

export const DeleteAutomationPayload = z.strictObject({ id: idSchema('rul') });

/** Runs a `manual` or scheduled automation now (inner work issued from `prepare`). */
export const RunAutomationPayload = z.strictObject({
  id: idSchema('rul'),
  /** For mail-triggered automations: the thread to run on. */
  threadId: idSchema('thr').optional(),
});
export const RunAutomationResult = z.object({ runId: idSchema('run') });

/**
 * `GET /v1/ai/automations/presets`: each preset's defaults for `ai.automation.create` (with
 * `presetKey`). Conditions name no label yet: the client adds the label condition for the label
 * the user picks (`picksLabel`) or the label preset it needs (`labelPreset`).
 */
export const AutomationPresetInfo = z.object({
  key: AutomationPreset,
  name: z.string(),
  description: z.string(),
  /** Whether a new automation from it starts enabled (auto-drafts: off). */
  enabled: z.boolean(),
  mode: AutomationMode,
  labelPreset: z.enum(['expects_reply', 'needs_reply']).nullable(),
  picksLabel: z.boolean(),
  trigger: AutomationTrigger,
  conditions: AutomationConditions,
  steps: AutomationSteps,
});
export type AutomationPresetInfo = z.infer<typeof AutomationPresetInfo>;
export const AutomationPresetList = z.object({ presets: z.array(AutomationPresetInfo) });
export type AutomationPresetList = z.infer<typeof AutomationPresetList>;

// ---------------------------------------------------------------------------------------------
// Runs and approvals

export const RUN_STATES = [
  'running',
  'waiting_for_approval',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export const RunState = z.enum(RUN_STATES);
export type RunState = z.infer<typeof RunState>;

/**
 * `user`, `automation:<ruleId>`, `labeling` (live pass and backfill), `indexing` (the embedding
 * job; rule compiling and memory extraction run as `user`) or `mcp` (a tool call from an MCP
 * client).
 */
export const RunInitiator = z.union([
  z.literal('user'),
  z.literal('labeling'),
  z.literal('indexing'),
  z.literal('mcp'),
  z.string().regex(/^automation:rul_[0-9a-z]{26}$/),
]);
export type RunInitiator = z.infer<typeof RunInitiator>;

/** Internal tasks on the runtime (not skills); null for skills, chat, labeling and automations. */
export const RUN_TASKS = ['compile_rule', 'extract_memories', 'extract_style', 'embed'] as const;
export const RunTask = z.enum(RUN_TASKS);
export type RunTask = z.infer<typeof RunTask>;

export const LABEL_RESULT_STATUSES = ['ok', 'below', 'failed', 'cached'] as const;
export const LabelResultStatus = z.enum(LABEL_RESULT_STATUSES);

/** One label's outcome for one message in a labeling run. */
export const LabelResult = z.object({
  messageId: idSchema('msg'),
  /** The message's thread when the run recorded it (links and per-thread Activity). */
  threadId: idSchema('thr').optional(),
  labelId: idSchema('lbl'),
  /** Null when the label was not answered (`failed`). */
  p: z.number().min(0).max(1).nullable(),
  threshold: z.number(),
  applied: z.boolean(),
  status: LabelResultStatus,
});
export type LabelResult = z.infer<typeof LabelResult>;

/** A run summary (Activity). Not a synced entity. */
export const AiRun = z.object({
  id: idSchema('run'),
  initiator: RunInitiator,
  ruleId: idSchema('rul').nullable(),
  skillKey: SkillKey.nullable(),
  /** The custom skill it ran (no reference: runs outlive skill rows). */
  skillId: idSchema('skl').nullable(),
  task: RunTask.nullable(),
  tier: ModelTier.nullable(),
  providerId: idSchema('aip').nullable(),
  /** The model that answered; for a provider source's rows its label, never a vendor model. */
  model: z.string().nullable(),
  state: RunState,
  errorCode: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  labelResults: z.array(LabelResult),
  commandIds: z.array(idSchema('cmd')),
  /**
   * Keys of the prompt layers a skill run included, in order (`organization_instruction`:
   * the workspace's AI instructions; `user_instruction`, `memories`, `writing_style`).
   */
  promptLayers: z.array(z.string()).optional(),
});
export type AiRun = z.infer<typeof AiRun>;

export const APPROVAL_REASONS = [
  'policy',
  'untrusted_external',
  'untrusted_other_thread',
  'bulk',
  'send',
  /**
   * A send after the run read untrusted content, to an address the user has not sent to in the
   * thread the run was invoked on (every address, in a chat on no thread): the UI highlights it.
   */
  'new_recipient_after_untrusted',
  /** A skill run of an automation in `suggest` mode: nothing but reads runs without the user. */
  'suggest_mode',
] as const;
export const ApprovalReason = z.enum(APPROVAL_REASONS);
export type ApprovalReason = z.infer<typeof ApprovalReason>;

/**
 * What a call would act on, beyond its input, as the server read it when it asked: for sending a
 * draft, the draft's exact recipients, subject, whole text and attachments. A model can send only
 * plain-text drafts (HTML exactly the server's rendering of the text); any other draft is
 * `needsManualSend` and is refused (`needs_manual_send`): the user sends it from the composer.
 * The approval holds for this content only (`editedRevision`, `contentHash`): a draft changed
 * after it was asked about is not sent, and the model has to ask again. The signature and quoted
 * original the mail module appends when sending are not shown.
 */
export const ApprovalPreview = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('draft'),
    draftId: idSchema('drf'),
    from: z.string().nullable(),
    to: z.array(z.string()),
    cc: z.array(z.string()),
    bcc: z.array(z.string()),
    subject: z.string(),
    /** The start of `body`. */
    bodyExcerpt: z.string(),
    /** `bodyExcerpt` is shorter than the text. */
    bodyTruncated: z.boolean(),
    /** The draft's whole text (at most `DRAFT_BODY_MAX_CHARS`). */
    body: z.string(),
    /**
     * The model cannot send this draft (its HTML is not the plain rendering of its text, or the
     * text is longer than `DRAFT_BODY_MAX_CHARS`): the user sends it from the composer.
     */
    needsManualSend: z.boolean(),
    attachments: z.array(
      z.object({ filename: z.string(), mimeType: z.string(), size: z.number() }),
    ),
    /**
     * Recipients the user has not sent to in the invoked thread (recipients of mail the user
     * sent there); every recipient on no thread.
     */
    newRecipients: z.array(z.string()),
    editedRevision: z.number().int().nonnegative(),
    contentHash: z.string(),
  }),
]);
export type ApprovalPreview = z.infer<typeof ApprovalPreview>;

/** The longest draft text an approval shows, and so a model can send. */
export const DRAFT_BODY_MAX_CHARS = 100_000;

/** A model-chosen call waiting for the user (shown exactly as it would run). */
export const ApprovalRequest = z.object({
  runId: idSchema('run'),
  callId: z.string().min(1).max(128),
  toolKey: ToolKey,
  input: z.unknown(),
  effect: ToolEffect,
  reason: ApprovalReason,
  expiresAt: z.string(),
  preview: ApprovalPreview.optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

/** `ai.run.decide`. `alwaysInSkill` adds the tool to the skill's "always allow" (not for `send`). */
export const ApprovalDecision = z.strictObject({
  runId: idSchema('run'),
  callId: z.string().min(1).max(128),
  approve: z.boolean(),
  alwaysInSkill: z.boolean().optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
export const DecideRunPayload = ApprovalDecision;

export const CancelRunPayload = z.strictObject({ runId: idSchema('run') });

// ---------------------------------------------------------------------------------------------
// Consent and reports

/**
 * The error code of an AI call refused because the caller has not agreed to send content to the
 * AI provider (`ai.dataSharingAcknowledgedAt` unset): a chat turn's `error` chunk carries it, and
 * commands answer `capability_unavailable` with it as `details.problem`. Clients ask for consent
 * (`ai.consent.set`) and try again.
 */
export const AI_CONSENT_REQUIRED = 'consent_required';

/**
 * `ai.consent.set`: `agreed: true` records now as `ai.dataSharingAcknowledgedAt` in the request's
 * workspace (the same acknowledgement AI settings record), `false` clears it, which turns AI off.
 * A person's choice: tokens and MCP grants are refused. Answers `AiConsentResult`.
 */
export const SetAiConsentPayload = z.strictObject({ agreed: z.boolean() });
export type SetAiConsentPayload = z.infer<typeof SetAiConsentPayload>;
export const AiConsentResult = z.object({
  acknowledgedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AiConsentResult = z.infer<typeof AiConsentResult>;

/**
 * What the caller's AI sends content to here, for a consent screen (`ai` capability,
 * `consent`): whether they agreed (`acknowledgedAt`), and the companies or services that receive
 * the content (`processors`: the vendor behind the server's own AI, or the caller's providers),
 * empty when no provider can run AI for them here.
 */
export const AiConsentState = z.object({
  acknowledgedAt: z.iso.datetime({ offset: true }).nullable(),
  processors: z.array(z.string().min(1).max(80)).max(8),
});
export type AiConsentState = z.infer<typeof AiConsentState>;

/** Why an AI output is reported. */
export const AI_OUTPUT_REPORT_REASONS = [
  'offensive',
  'harmful',
  'sexual',
  'inaccurate',
  'privacy',
  'other',
] as const;
export const AiOutputReportReason = z.enum(AI_OUTPUT_REPORT_REASONS);
export type AiOutputReportReason = z.infer<typeof AiOutputReportReason>;

/** Longest note a report takes. */
export const AI_OUTPUT_REPORT_NOTE_MAX = 1000;

/**
 * `ai.output.report`: reports one of the caller's runs (an answer, a draft or a summary; the
 * output id is the run id). Only the id, the reason and the optional note are sent: the server
 * already has the output. Reporting the same run again replaces the earlier report. Another
 * user's run answers `not_found`. Answers `{ reportedAt }`.
 */
export const ReportAiOutputPayload = z.strictObject({
  runId: idSchema('run'),
  reason: AiOutputReportReason,
  note: z.string().trim().max(AI_OUTPUT_REPORT_NOTE_MAX).optional(),
});
export type ReportAiOutputPayload = z.infer<typeof ReportAiOutputPayload>;
export const ReportAiOutputResult = z.object({ reportedAt: z.iso.datetime({ offset: true }) });
export type ReportAiOutputResult = z.infer<typeof ReportAiOutputResult>;

/** `GET /v1/ai/approvals`: the caller's waiting calls. */
export const ApprovalList = z.object({ approvals: z.array(ApprovalRequest) });

// ---------------------------------------------------------------------------------------------
// Proposals (suggest mode)

export const ProposedAction = z.discriminatedUnion('kind', [
  /** A command to run as the user on accept. */
  z.object({ kind: z.literal('command'), commandType: z.string().max(100), payload: z.unknown() }),
  /** A run-skill draft step: the draft is created on accept, never before. */
  z.object({
    kind: z.literal('draft'),
    threadId: idSchema('thr'),
    text: z.string().max(50_000),
  }),
  /**
   * A webhook step in `suggest` mode: on accept the payload is built (content read then, when
   * `includeContent` as shown here) and one delivery is queued to the endpoint. No undo
   * (`external`).
   */
  z.object({
    kind: z.literal('webhook'),
    endpointId: idSchema('awh'),
    includeContent: z.boolean(),
  }),
]);
export type ProposedAction = z.infer<typeof ProposedAction>;

export const PROPOSAL_STATES = ['pending', 'accepted', 'rejected', 'expired', 'failed'] as const;
export const ProposalState = z.enum(PROPOSAL_STATES);
export type ProposalState = z.infer<typeof ProposalState>;

export const AiProposal = z.object({
  id: idSchema('prp'),
  runId: idSchema('run'),
  /** Null for a proposal of a skill run outside automations (an `actions` skill). */
  ruleId: idSchema('rul').nullable(),
  action: ProposedAction,
  targetThreadId: idSchema('thr').nullable(),
  state: ProposalState,
  expiresAt: z.string(),
  decidedCommandId: idSchema('cmd').nullable(),
  createdAt: z.string(),
  revision: z.number().int().nonnegative(),
});
export type AiProposal = z.infer<typeof AiProposal>;

export const AcceptProposalPayload = z.strictObject({ id: idSchema('prp') });
export const AcceptProposalResult = z.object({
  /** The inner command (id derived from the proposal id), for its undo toast. */
  commandId: idSchema('cmd'),
  state: ProposalState,
});
export const RejectProposalPayload = z.strictObject({ id: idSchema('prp') });

// ---------------------------------------------------------------------------------------------
// Labels: teach, preview, backfill

/**
 * `ai.label.teach`: "missed label" (`yes`) or "wrong label" (`no`) adds a bounded example; with
 * `apply`, the label is also applied (`yes`) or removed (`no`) on that message.
 */
export const TeachLabelPayload = z.strictObject({
  labelId: idSchema('lbl'),
  messageId: idSchema('msg'),
  verdict: LabelVerdict,
  apply: z.boolean().default(false),
});
export type TeachLabelPayload = z.infer<typeof TeachLabelPayload>;

/** `GET /v1/ai/labels/:id/preview?limit=`: recent mail classified for one label. */
export const LabelPreviewQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const LabelPreview = z.object({
  labelId: idSchema('lbl'),
  items: z.array(
    z.object({
      messageId: idSchema('msg'),
      threadId: idSchema('thr'),
      from: z.string(),
      subject: z.string(),
      p: z.number().min(0).max(1).nullable(),
      status: z.enum(['ok', 'failed', 'cached']),
    }),
  ),
});
export type LabelPreview = z.infer<typeof LabelPreview>;

/** `GET /v1/ai/labels/presets`: label presets from every module, for the label editor. */
export const LabelPreset = z.object({
  key: z.string(),
  name: z.string(),
  definition: LabelDefinition,
  /** Not shown in the sidebar by default. */
  hidden: z.boolean(),
});
export type LabelPreset = z.infer<typeof LabelPreset>;
export const LabelPresetList = z.object({ presets: z.array(LabelPreset) });
export type LabelPresetList = z.infer<typeof LabelPresetList>;

/**
 * `ai.label.backfill`. `estimateOnly` returns a `BackfillEstimate`; otherwise the user confirmed
 * `confirmedMessages` (from the estimate) and the job asks at most that many messages.
 */
export const BackfillLabelPayload = z
  .strictObject({
    labelId: idSchema('lbl'),
    days: z.number().int().min(1).max(365).default(14),
    estimateOnly: z.boolean().default(false),
    confirmedMessages: z.number().int().min(1).max(AI_LIMITS.backfillMaxMessages).optional(),
  })
  .refine((v) => v.estimateOnly || v.confirmedMessages !== undefined, {
    message: 'Confirm the number of messages',
    path: ['confirmedMessages'],
  });
export type BackfillLabelPayload = z.infer<typeof BackfillLabelPayload>;

/** `ai.label.backfill_cancel`: stops the caller's backfill of a label (result `{ cancelled }`). */
export const CancelBackfillPayload = z.strictObject({ labelId: idSchema('lbl') });
export type CancelBackfillPayload = z.infer<typeof CancelBackfillPayload>;

export const BackfillEstimate = z.object({
  labelId: idSchema('lbl'),
  messages: z.number().int().nonnegative(),
  /** Active AI labels each call asks (every uncached one, not only this label). */
  labelsAsked: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative().optional(),
});
export type BackfillEstimate = z.infer<typeof BackfillEstimate>;

export const BackfillLabelResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('estimate'), estimate: BackfillEstimate }),
  z.object({ status: z.literal('started'), messages: z.number().int().nonnegative() }),
]);
export type BackfillLabelResult = z.infer<typeof BackfillLabelResult>;

// ---------------------------------------------------------------------------------------------
// Briefs

/**
 * The workspace a citation's mail or event is in, when it is not the run's own (an ask across
 * workspaces cites mail of several). Missing: the run's workspace.
 */
const citationWorkspace = { organizationId: idSchema('org').optional() };

export const Citation = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('message'),
    messageId: idSchema('msg'),
    threadId: idSchema('thr'),
    ...citationWorkspace,
  }),
  z.object({ kind: z.literal('thread'), threadId: idSchema('thr'), ...citationWorkspace }),
  z.object({
    kind: z.literal('event'),
    eventId: idSchema('cev'),
    instanceKey: z.string().optional(),
    ...citationWorkspace,
  }),
]);
export type Citation = z.infer<typeof Citation>;

/** `daily` briefs; `meeting_prep` notes written before an event (with `eventRef`). */
export const BRIEF_KINDS = ['daily', 'meeting_prep'] as const;
export const BriefKind = z.enum(BRIEF_KINDS);
export type BriefKind = z.infer<typeof BriefKind>;

/** One event instance (a recurring series' instances share `eventId`). */
export const EventInstanceRef = z.object({
  eventId: idSchema('cev'),
  instanceKey: InstanceKey,
  start: z.iso.datetime({ offset: true }),
});
export type EventInstanceRef = z.infer<typeof EventInstanceRef>;

export const AiBrief = z.object({
  id: idSchema('brf'),
  kind: BriefKind,
  /** Meeting prep: the event instance it prepares. */
  eventRef: EventInstanceRef.nullable(),
  ruleId: idSchema('rul').nullable(),
  runId: idSchema('run'),
  periodStart: z.string(),
  periodEnd: z.string(),
  /** Model output: rendered as sanitized markdown (no raw HTML, no remote images). */
  content: z.string(),
  citations: z.array(Citation),
  readAt: z.string().nullable(),
  createdAt: z.string(),
  revision: z.number().int().nonnegative(),
});
export type AiBrief = z.infer<typeof AiBrief>;

export const MarkBriefsReadPayload = z.strictObject({
  ids: z.array(idSchema('brf')).min(1).max(50),
});

// ---------------------------------------------------------------------------------------------
// AI paused

/**
 * Why AI is paused for a user: a built-in reason, or a reason a provider source gave when it
 * refused a call (lowercase snake_case). A source's reason ends once no available source refuses
 * the workspace any more. While it holds, AI calls and embeddings still run on people's own
 * providers and only calls through provider sources are refused, but scheduled and event
 * automations and the processing of new mail wait, as they do for every pause reason. A reader
 * that meets a reason it does not know shows a generic text.
 */
export const BUILT_IN_AI_PAUSE_REASONS = [
  'daily_ceiling',
  'provider_auth',
  'provider_unreachable',
] as const;
export type BuiltInAiPauseReason = (typeof BUILT_IN_AI_PAUSE_REASONS)[number];
export const AI_PAUSE_REASON_FORMAT = /^[a-z][a-z0-9_]{0,39}$/;
export const AiPauseReason = z.string().regex(AI_PAUSE_REASON_FORMAT);
export type AiPauseReason = BuiltInAiPauseReason | (string & {});

/** Whether `reason` is one of the built-in pause reasons (anything else is a source's). */
export function isBuiltInAiPauseReason(reason: string): reason is BuiltInAiPauseReason {
  return (BUILT_IN_AI_PAUSE_REASONS as readonly string[]).includes(reason);
}

export const AiState = z.object({
  userId: idSchema('usr'),
  pausedReason: AiPauseReason.nullable(),
  /**
   * Ceilings: the next local midnight. A source's refusal: when the source said it may admit
   * calls again (null when it did not say). Provider failures: null (until Resume succeeds).
   */
  pausedUntil: z.string().nullable(),
  pausedSince: z.string().nullable(),
  /** New mail waiting while paused. */
  pendingSincePause: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
});
export type AiState = z.infer<typeof AiState>;

export const ResumeAiPayload = z.strictObject({});
export const ResumeAiResult = z.object({
  resumed: z.boolean(),
  /** Still paused (a provider still failing, a ceiling not yet reset). */
  pausedReason: AiPauseReason.nullable(),
  /** Pending mail older than 3 days was skipped; offered as a backfill. */
  skipped: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------------------------
// Activity (read-only log)

/**
 * `GET /v1/ai/activity?threadId=&ruleId=&state=&cursor=&limit=` (the caller's runs only, newest
 * first). `GET /v1/ai/threads/:id/activity` is the same list for one thread.
 */
export const ActivityQuery = z.object({
  threadId: idSchema('thr').optional(),
  ruleId: idSchema('rul').optional(),
  state: RunState.optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const ACTIVITY_TRIGGERS = [
  'user',
  'automation',
  'labeling',
  'schedule',
  'mail.received',
  'mail.sent',
  /** A tool call from an MCP client (an external agent). */
  'mcp',
] as const;
export const ActivityTrigger = z.enum(ACTIVITY_TRIGGERS);
export type ActivityTrigger = z.infer<typeof ActivityTrigger>;

export const ActivityEntry = AiRun.extend({
  /** Why it ran. */
  trigger: z.object({
    kind: ActivityTrigger,
    ruleName: z.string().nullable(),
    /** The MCP client that asked (`mcp` runs), as it named itself. */
    clientName: z.string().nullable().optional(),
  }),
  /** What it changed: the commands it issued (`commands.origin`) and their threads. */
  commands: z.array(
    z.object({
      id: idSchema('cmd'),
      type: z.string(),
      status: z.enum(['applied', 'rejected']),
      threadIds: z.array(idSchema('thr')),
      createdAt: z.string(),
    }),
  ),
  threads: z.array(z.object({ id: idSchema('thr'), subject: z.string() })),
});
export type ActivityEntry = z.infer<typeof ActivityEntry>;

export const ActivityPage = z.object({
  runs: z.array(ActivityEntry),
  next: z.string().nullable(),
});
export type ActivityPage = z.infer<typeof ActivityPage>;

/**
 * `GET /v1/ai/runs/:id`: one of the caller's runs with the tool calls it made (each with how it
 * was decided) and its model usage. Another user's run answers 404.
 */
export const ActivityRunDetail = ActivityEntry.extend({
  toolCalls: z.array(
    z.object({
      callId: z.string(),
      toolKey: z.string(),
      input: z.unknown(),
      /** `ran` without asking; `pending` waits for the user; the others were asked. */
      outcome: z.enum(['ran', 'pending', 'approved', 'denied']),
    }),
  ),
  usage: z.object({
    calls: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }),
});
export type ActivityRunDetail = z.infer<typeof ActivityRunDetail>;

// ---------------------------------------------------------------------------------------------
// Chat (`POST /v1/ai/chat`): returns a run id at once; deltas arrive as `ai_chat` server events.

/** Instruction presets of the `rewrite` skill; `custom` takes the user's own instruction. */
export const REWRITE_PRESET_KEYS = [
  'shorter',
  'clearer',
  'friendlier',
  'fix_grammar',
  'custom',
] as const;
export const RewritePresetKey = z.enum(REWRITE_PRESET_KEYS);
export type RewritePresetKey = z.infer<typeof RewritePresetKey>;

/** `rewrite` settings sent with a chat turn (the composer's Rewrite menu). */
export const RewriteSettings = z
  .strictObject({
    preset: RewritePresetKey,
    instruction: z.string().trim().min(1).max(500).optional(),
  })
  .refine((v) => v.preset !== 'custom' || v.instruction !== undefined, {
    message: 'A custom rewrite needs an instruction',
    path: ['instruction'],
  });
export type RewriteSettings = z.infer<typeof RewriteSettings>;

export const AiChatRequest = z.strictObject({
  /** The conversation so far (AI SDK UI messages, kept in memory by the client). */
  messages: z.array(z.unknown()).min(1).max(200),
  /** The thread the dock was opened on, if any. */
  threadId: idSchema('thr').optional(),
  /** A slash command picks a skill: a built-in key or a custom slug (built-ins resolve first). */
  skillKey: SkillKey.optional(),
  /** With `skillKey: 'rewrite'`: the preset (default `clearer`). */
  rewrite: RewriteSettings.optional(),
  /**
   * Where a custom skill was run from (default `chat`, the dock): the skill must list that
   * surface. From `composer` the message is the selected text; from `thread` and `palette` the
   * skill runs on `threadId`. Built-in slash commands run as `chat` whatever this says.
   */
  surface: z.enum(['chat', 'thread', 'composer', 'palette']).optional(),
  /**
   * What an Ask AI without a thread reads: `workspace` (default) the request's workspace,
   * `all_mail` every workspace the person can reach ("All my mail"; the run lives in the home,
   * the request's workspace). An `all_mail` ask that nothing can answer fails with `no_provider`
   * and reads nothing. Ignored with a thread or another skill.
   */
  scope: z.enum(['workspace', 'all_mail']).optional(),
  /**
   * The device's IANA zone. Recorded as the user's `general.timeZone` in the workspace when
   * none is set, so answers give local times rather than the server's (UTC).
   */
  timeZone: z.string().min(1).max(64).optional(),
});
export type AiChatRequest = z.infer<typeof AiChatRequest>;
export const AiChatResponse = z.object({ runId: idSchema('run') });

// ---------------------------------------------------------------------------------------------
// Webhooks (an automation step to a fixed, user-registered endpoint)

/** Webhook endpoints one user may register. */
export const MAX_WEBHOOK_ENDPOINTS = 20;

/** `failing` after three failed deliveries in a row; `disabled` after a 410 or by the user. */
export const WEBHOOK_STATUSES = ['ok', 'failing', 'disabled'] as const;
export const WebhookStatus = z.enum(WEBHOOK_STATUSES);
export type WebhookStatus = z.infer<typeof WebhookStatus>;

/**
 * A webhook target. A networked server also requires `https:` and refuses private, loopback and
 * link-local targets (unless the server allows private targets); the desktop app allows the user's
 * own machine and network.
 */
export const WebhookUrl = z.url({ protocol: /^https?$/ }).max(2048);

export const WebhookEndpoint = z.object({
  id: idSchema('awh'),
  name: z.string(),
  url: z.string(),
  /** An auth header value is stored (never returned). */
  hasAuthHeader: z.boolean(),
  status: WebhookStatus,
  /** A safe code (never a response body). */
  lastErrorCode: z.string().nullable(),
  revision: z.number().int().nonnegative(),
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;

const WebhookName = z.string().trim().min(1).max(120);
/**
 * Sent as the `Authorization` header value. A secret payload field, stored in `secrets`. Visible
 * ASCII and spaces only: no CR, LF or other control characters (no header injection).
 */
const WebhookAuthHeader = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x20-\x7e]+$/, 'Use visible ASCII characters and spaces only');

/** Result `WebhookSecretResult`: the generated signing secret, shown this once. */
export const CreateWebhookPayload = z.strictObject({
  id: idSchema('awh'),
  name: WebhookName,
  url: WebhookUrl,
  authHeader: WebhookAuthHeader.optional(),
});
export type CreateWebhookPayload = z.infer<typeof CreateWebhookPayload>;

/** Omitted fields keep their value; `authHeader: null` removes it; `status: 'ok'` re-enables. */
export const UpdateWebhookPayload = z.strictObject({
  id: idSchema('awh'),
  expectedRevision: z.number().int().nonnegative().optional(),
  name: WebhookName.optional(),
  url: WebhookUrl.optional(),
  authHeader: WebhookAuthHeader.nullable().optional(),
  status: z.enum(['ok', 'disabled']).optional(),
});
export type UpdateWebhookPayload = z.infer<typeof UpdateWebhookPayload>;

/** Result `WebhookSecretResult`: the new signing secret (the old one stops signing at once). */
export const RotateWebhookSecretPayload = z.strictObject({ id: idSchema('awh') });
/** Automations naming the endpoint keep the step; its deliveries then fail `endpoint_missing`. */
export const DeleteWebhookPayload = z.strictObject({ id: idSchema('awh') });

/**
 * The signing secret is shown once: only the live response of the command's first execution
 * carries `signingSecret`. The server never stores it in plain text, so a replay of the same
 * command id answers `{ signingSecretShown: true }`; a user who lost the secret rotates it.
 */
export const WebhookSecretResult = z.union([
  z.object({ signingSecret: z.string() }),
  z.object({ signingSecretShown: z.literal(true) }),
]);
export type WebhookSecretResult = z.infer<typeof WebhookSecretResult>;

/** `POST /v1/ai/webhooks/:id/test`: one signed delivery of a sample payload. */
export const WebhookTestResult = z.object({
  ok: z.boolean(),
  /** The response status, when one came. */
  statusCode: z.number().int().nullable(),
  /**
   * A safe code on failure (`timeout`, `redirect`, `not_https`, `blocked_address`, `no_address`,
   * `credentials`, `secret_unreadable`, `http_<status>`, ...).
   */
  code: z.string().max(64).nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
});
export type WebhookTestResult = z.infer<typeof WebhookTestResult>;

/** The triggering message of a delivery: ids and metadata, content only when opted in. */
export const WebhookMessage = z.object({
  id: idSchema('msg'),
  threadId: idSchema('thr'),
  mailboxId: idSchema('mbx'),
  providerMessageId: z.string(),
  providerThreadId: z.string(),
  /** `outbound`: mail the user sent. */
  direction: z.enum(['inbound', 'outbound']),
  labelIds: z.array(idSchema('lbl')),
  hasAttachment: z.boolean(),
  /** `includeContent` only. */
  from: z.string().optional(),
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  subject: z.string().optional(),
  date: z.iso.datetime({ offset: true }).optional(),
  /** `includeContent` only: HTML as text, quoted history stripped, truncated. */
  text: z.string().optional(),
});
export type WebhookMessage = z.infer<typeof WebhookMessage>;

/**
 * The JSON body of a delivery (version 1), signed per the Standard Webhooks specification:
 * headers `webhook-id` (the delivery id, stable across retries), `webhook-timestamp` (Unix
 * seconds) and `webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`, keyed
 * with the base64-decoded part of the `whsec_` signing secret, so standard libraries verify it. Content fields only with the step's `includeContent`; never
 * attachments, never model output.
 */
export const WebhookPayload = z.object({
  version: z.literal(1),
  type: z.literal('automation.step'),
  /** The delivery id (equals `Webhook-Id`). */
  id: z.string().min(1).max(128),
  automationId: idSchema('rul'),
  runId: idSchema('run'),
  trigger: z.enum(['mail.received', 'mail.sent', 'schedule', 'manual']),
  occurredAt: z.iso.datetime({ offset: true }),
  message: WebhookMessage.nullable(),
  event: EventInstanceRef.nullable(),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;

// ---------------------------------------------------------------------------------------------
// Webhook subscriptions (pipeline events delivered to a registered endpoint)

/**
 * Event types an endpoint can subscribe to. `mail.received` and `mail.sent` are new mail (the
 * incremental feed and mail sent from CoPhrase; never first sync, backfill or reconcile), sent
 * once the pipeline has labeled it and run its automations. `automation.run.succeeded` and
 * `automation.run.failed` are an automation's own runs finishing (any trigger; not the skill runs
 * inside them, labeling or backfill). `ai.proposal.created` is a new pending proposal.
 */
export const WEBHOOK_EVENT_TYPES = [
  'mail.received',
  'mail.sent',
  'automation.run.succeeded',
  'automation.run.failed',
  'ai.proposal.created',
] as const;
export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof WebhookEventType>;

/** Subscriptions one user may have (one per endpoint). */
export const MAX_WEBHOOK_SUBSCRIPTIONS = 10;

export const WEBHOOK_DELIVERY_OUTCOMES = ['delivered', 'retrying', 'failed'] as const;
export const WebhookDeliveryOutcome = z.enum(WEBHOOK_DELIVERY_OUTCOMES);
export type WebhookDeliveryOutcome = z.infer<typeof WebhookDeliveryOutcome>;

/** The last recorded attempt of any of the subscription's deliveries. */
export const WebhookLastDelivery = z.object({
  eventType: WebhookEventType,
  outcome: WebhookDeliveryOutcome,
  /** The response status, when one came. */
  statusCode: z.number().int().nullable(),
  /** A safe code on failure (never a response body). */
  errorCode: z.string().nullable(),
  at: z.string(),
});
export type WebhookLastDelivery = z.infer<typeof WebhookLastDelivery>;

/** Entity `webhook_subscription` (scope `user`). */
export const WebhookSubscription = z.object({
  id: idSchema('aws'),
  endpointId: idSchema('awh'),
  eventTypes: z.array(WebhookEventType),
  /** Mail events also carry the headers and text body (as a webhook step's `includeContent`). */
  includeContent: z.boolean(),
  lastDelivery: WebhookLastDelivery.nullable(),
  createdAt: z.string(),
  /** The feed revision: moves with every change, delivery records included. */
  revision: z.number().int().nonnegative(),
  /**
   * Moves only when the user changes the event types or the content setting: an update's
   * `expectedRevision` is checked against it, so deliveries never make a save conflict.
   */
  settingsRevision: z.number().int().nonnegative(),
});
export type WebhookSubscription = z.infer<typeof WebhookSubscription>;

const WebhookEventTypes = z
  .array(WebhookEventType)
  .min(1)
  .max(WEBHOOK_EVENT_TYPES.length)
  .refine((types) => new Set(types).size === types.length, 'Each event type once');

/**
 * One subscription per endpoint (`conflict`, `details.code: 'subscription_exists'`); at most
 * `MAX_WEBHOOK_SUBSCRIPTIONS` (`details.code: 'subscription_limit'`).
 */
export const CreateWebhookSubscriptionPayload = z.strictObject({
  id: idSchema('aws'),
  endpointId: idSchema('awh'),
  eventTypes: WebhookEventTypes,
  includeContent: z.boolean().default(false),
});
export type CreateWebhookSubscriptionPayload = z.infer<typeof CreateWebhookSubscriptionPayload>;

/**
 * Omitted fields keep their value. Turning `includeContent` off cancels the subscription's queued
 * deliveries (they were built with content).
 */
export const UpdateWebhookSubscriptionPayload = z.strictObject({
  id: idSchema('aws'),
  /** Checked against `settingsRevision`. */
  expectedRevision: z.number().int().nonnegative().optional(),
  eventTypes: WebhookEventTypes.optional(),
  includeContent: z.boolean().optional(),
});
export type UpdateWebhookSubscriptionPayload = z.infer<typeof UpdateWebhookSubscriptionPayload>;

/** Its queued deliveries are cancelled; one already being sent finishes. */
export const DeleteWebhookSubscriptionPayload = z.strictObject({ id: idSchema('aws') });

/** An automation run in an event delivery. */
export const WebhookEventRun = z.object({
  id: idSchema('run'),
  automationId: idSchema('rul'),
  state: z.enum(['succeeded', 'failed']),
  trigger: z.enum(['mail.received', 'mail.sent', 'schedule', 'manual']),
  /** A safe code when it failed. */
  errorCode: z.string().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }),
});
export type WebhookEventRun = z.infer<typeof WebhookEventRun>;

/** A proposal in an event delivery: what kind of action, never its text or payload. */
export const WebhookEventProposal = z.object({
  id: idSchema('prp'),
  runId: idSchema('run'),
  /** Null for a proposal of a skill run outside automations. */
  automationId: idSchema('rul').nullable(),
  kind: z.enum(['command', 'draft', 'webhook']),
  /** The command a `command` proposal would run (e.g. `mail.archive`). */
  commandType: z.string().nullable(),
  threadId: idSchema('thr').nullable(),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type WebhookEventProposal = z.infer<typeof WebhookEventProposal>;

/**
 * The JSON body of an event delivery (version 1), signed as `WebhookPayload` is. `message` is
 * set for mail events (null when the message is gone by then), `run` for automation run events,
 * `proposal` for proposals. Content fields only with the subscription's `includeContent`, and
 * only on mail events.
 */
export const WebhookEventPayload = z.object({
  version: z.literal(1),
  type: WebhookEventType,
  /** The delivery id (equals `Webhook-Id`), stable across retries. */
  id: z.string().min(1).max(128),
  subscriptionId: idSchema('aws'),
  occurredAt: z.iso.datetime({ offset: true }),
  message: WebhookMessage.nullable(),
  run: WebhookEventRun.nullable(),
  proposal: WebhookEventProposal.nullable(),
});
export type WebhookEventPayload = z.infer<typeof WebhookEventPayload>;

// ---------------------------------------------------------------------------------------------
// Memories and writing style (proposed by AI from the user's own words, accepted by the user)

export const MEMORY_KINDS = ['memory', 'writing_style'] as const;
export const MemoryKind = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof MemoryKind>;

export const MEMORY_STATES = ['proposed', 'accepted', 'rejected'] as const;
export const MemoryState = z.enum(MEMORY_STATES);
export type MemoryState = z.infer<typeof MemoryState>;

/** `chat`: the user's own chat turns; `sent_mail`: the user's own words in sent mail. */
export const MEMORY_SOURCES = ['chat', 'sent_mail', 'user'] as const;
export const MemorySource = z.enum(MEMORY_SOURCES);
export type MemorySource = z.infer<typeof MemorySource>;

/**
 * Why a proposal deserves a closer look before it is accepted: `contains_contact` (an email
 * address), `contains_link` (a URL), `imperative` (reads as an instruction: ignore, forward,
 * send to, cc, ...). Set by extraction; the UI shows them next to the proposal.
 */
export const MEMORY_REVIEW_FLAGS = ['contains_contact', 'contains_link', 'imperative'] as const;
export const MemoryReviewFlag = z.enum(MEMORY_REVIEW_FLAGS);
export type MemoryReviewFlag = z.infer<typeof MemoryReviewFlag>;

export const MEMORY_LIMITS = {
  memoryChars: 500,
  writingStyleChars: 2_000,
  /** Accepted memories per user (one accepted writing style). */
  acceptedMemories: 100,
} as const;

const memoryFits = (v: { kind: MemoryKind; text?: string | undefined }) =>
  v.text === undefined ||
  v.text.length <=
    (v.kind === 'writing_style' ? MEMORY_LIMITS.writingStyleChars : MEMORY_LIMITS.memoryChars);

export const AiMemory = z.object({
  id: idSchema('amr'),
  kind: MemoryKind,
  text: z.string(),
  state: MemoryState,
  source: MemorySource,
  /** The extraction run that proposed it. */
  sourceRunId: idSchema('run').nullable(),
  reviewFlags: z.array(MemoryReviewFlag).default([]),
  createdAt: z.string(),
  revision: z.number().int().nonnegative(),
});
export type AiMemory = z.infer<typeof AiMemory>;

const MemoryText = z.string().trim().min(1).max(MEMORY_LIMITS.writingStyleChars);

/** Written by the user: accepted at once. A new writing style replaces the accepted one. */
export const AddMemoryPayload = z
  .strictObject({ id: idSchema('amr'), kind: MemoryKind.default('memory'), text: MemoryText })
  .refine(memoryFits, { message: 'Too long', path: ['text'] });
export type AddMemoryPayload = z.infer<typeof AddMemoryPayload>;

/** Accepts (optionally edited) or rejects a proposal; a rejected one is deleted. */
export const DecideMemoryPayload = z.strictObject({
  id: idSchema('amr'),
  accept: z.boolean(),
  text: MemoryText.optional(),
});
export type DecideMemoryPayload = z.infer<typeof DecideMemoryPayload>;

export const DeleteMemoryPayload = z.strictObject({ id: idSchema('amr') });

/**
 * Proposes a writing style from the user's recent sent mail, or memories from the user's own
 * turns of one chat run (`runId`, required for `memory`). Result `{ runId }`: the extraction run.
 */
export const ExtractMemoriesPayload = z
  .strictObject({ kind: MemoryKind, runId: idSchema('run').optional() })
  .refine((v) => v.kind !== 'memory' || v.runId !== undefined, {
    message: 'Memories are extracted from a chat run',
    path: ['runId'],
  });
export type ExtractMemoriesPayload = z.infer<typeof ExtractMemoriesPayload>;
export const ExtractMemoriesResult = z.object({ runId: idSchema('run') });

// ---------------------------------------------------------------------------------------------
// Semantic search (per-user opt-in embeddings of the user's mail)

/** Every embedding has this many dimensions (natively or through the model's option). */
export const EMBEDDING_DIMENSIONS = 768;

/** `indexing`: the confirmed bulk index runs; `paused`: by the user or the daily ceiling. */
export const EMBEDDING_MODEL_STATES = ['off', 'indexing', 'ready', 'paused'] as const;
export const EmbeddingModelState = z.enum(EMBEDDING_MODEL_STATES);
export type EmbeddingModelState = z.infer<typeof EmbeddingModelState>;

export const EmbeddingModel = z.object({
  id: idSchema('emd'),
  providerId: idSchema('aip').nullable(),
  model: z.string(),
  dimensions: z.literal(EMBEDDING_DIMENSIONS),
  state: EmbeddingModelState,
  /** Mail this many days old or newer is embedded. */
  windowDays: z.number().int().positive(),
  /** The newest message time the bulk index covered. */
  indexedThrough: z.string().nullable(),
  revision: z.number().int().nonnegative(),
});
export type EmbeddingModel = z.infer<typeof EmbeddingModel>;

/**
 * Picks the provider and model (a probe call must return 768 dimensions, else
 * `unsupported_model`). Needs `semanticSearch.acknowledgedAt`. A different model deletes the
 * user's embeddings.
 */
export const ConfigureEmbeddingPayload = z.strictObject({
  providerId: idSchema('aip'),
  model: z.string().trim().min(1).max(200),
  windowDays: z.number().int().min(1).max(3650).default(365),
});
export type ConfigureEmbeddingPayload = z.infer<typeof ConfigureEmbeddingPayload>;

/** `estimateOnly` returns the estimate; otherwise the job switches to the bulk index. */
export const IndexEmbeddingsPayload = z.strictObject({
  estimateOnly: z.boolean().default(false),
});
export type IndexEmbeddingsPayload = z.infer<typeof IndexEmbeddingsPayload>;

export const EmbeddingIndexEstimate = z.object({
  messages: z.number().int().nonnegative(),
  chunks: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
});
export type EmbeddingIndexEstimate = z.infer<typeof EmbeddingIndexEstimate>;

export const IndexEmbeddingsResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('estimate'), estimate: EmbeddingIndexEstimate }),
  z.object({ status: z.literal('started') }),
]);
export type IndexEmbeddingsResult = z.infer<typeof IndexEmbeddingsResult>;

export const PauseEmbeddingPayload = z.strictObject({});
export const DisableEmbeddingPayload = z.strictObject({});

/**
 * Models the settings screen lists. `fits`: produces 768 dimensions (natively, or with
 * `dimensions` passed to the vendor).
 */
export const EMBEDDING_MODEL_HINTS: readonly {
  providerType: ProviderType;
  model: string;
  nativeDimensions: number;
  /** Passed as the vendor's dimensions option. */
  dimensions?: number;
  fits: boolean;
}[] = [
  {
    providerType: 'openai_compatible',
    model: 'nomic-embed-text',
    nativeDimensions: 768,
    fits: true,
  },
  {
    providerType: 'openai',
    model: 'text-embedding-3-small',
    nativeDimensions: 1536,
    dimensions: 768,
    fits: true,
  },
  {
    providerType: 'openai',
    model: 'text-embedding-3-large',
    nativeDimensions: 3072,
    dimensions: 768,
    fits: true,
  },
  {
    providerType: 'openai_compatible',
    model: 'mxbai-embed-large',
    nativeDimensions: 1024,
    fits: false,
  },
  { providerType: 'openai_compatible', model: 'bge-m3', nativeDimensions: 1024, fits: false },
  { providerType: 'openai_compatible', model: 'all-minilm', nativeDimensions: 384, fits: false },
];

// ---------------------------------------------------------------------------------------------
// Natural-language rules (`POST /v1/ai/automations/compile`): a draft, never saved by the server

export const CompileAutomationRequest = z.strictObject({
  text: z.string().trim().min(1).max(500),
});
export type CompileAutomationRequest = z.infer<typeof CompileAutomationRequest>;

/**
 * A label the draft needs that does not exist yet. `tempId` is the id the editor creates it with
 * (`mail.label.create`) before saving the automation; the draft's conditions and steps use it.
 */
export const CompiledNewLabel = z.object({
  tempId: idSchema('lbl'),
  name: z.string().trim().min(1).max(100),
  definition: LabelDefinition,
});
export type CompiledNewLabel = z.infer<typeof CompiledNewLabel>;

export const CompiledAutomation = z.object({
  /** Always `suggest`; saved by the user with `ai.automation.create` (with a new id). */
  draft: CreateAutomationPayload.omit({ id: true }).extend({ mode: z.literal('suggest') }),
  newLabels: z.array(CompiledNewLabel).max(5),
  notes: z.array(z.string().max(300)).max(10),
});
export type CompiledAutomation = z.infer<typeof CompiledAutomation>;

/** Sends, deletes and forwards are `unsupported_step`; AI judgement becomes an AI label. */
export const COMPILE_REFUSALS = [
  'not_an_automation',
  'needs_ai_condition',
  'unsupported_step',
] as const;
export const CompileRefusal = z.enum(COMPILE_REFUSALS);

export const CompileAutomationResult = z.union([
  CompiledAutomation,
  z.object({ refused: CompileRefusal, notes: z.array(z.string().max(300)).max(10) }),
]);
export type CompileAutomationResult = z.infer<typeof CompileAutomationResult>;
