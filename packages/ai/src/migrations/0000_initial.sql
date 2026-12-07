CREATE SCHEMA "ai";
--> statement-breakpoint
CREATE TABLE "ai"."ai_briefs" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"kind" text DEFAULT 'daily' NOT NULL,
	"event_ref" jsonb,
	"rule_id" text COLLATE "C",
	"run_id" text COLLATE "C" NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"content" text NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_briefs_period_check" CHECK ("ai"."ai_briefs"."period_end" >= "ai"."ai_briefs"."period_start"),
	CONSTRAINT "ai_briefs_kind_check" CHECK ("ai"."ai_briefs"."kind" in ('daily', 'meeting_prep')),
	CONSTRAINT "ai_briefs_event_ref_check" CHECK (("ai"."ai_briefs"."kind" = 'meeting_prep') = ("ai"."ai_briefs"."event_ref" is not null)),
	CONSTRAINT "ai_briefs_revision_check" CHECK ("ai"."ai_briefs"."revision" >= 0),
	CONSTRAINT "ai_briefs_id_typeid_check" CHECK ("ai"."ai_briefs"."id" ~ '^brf_[0-9a-z]{26}$'),
	CONSTRAINT "ai_briefs_organization_id_typeid_check" CHECK ("ai"."ai_briefs"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_briefs_user_id_typeid_check" CHECK ("ai"."ai_briefs"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_briefs_rule_id_typeid_check" CHECK ("ai"."ai_briefs"."rule_id" ~ '^rul_[0-9a-z]{26}$'),
	CONSTRAINT "ai_briefs_run_id_typeid_check" CHECK ("ai"."ai_briefs"."run_id" ~ '^run_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_memories" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"state" text DEFAULT 'proposed' NOT NULL,
	"source" text NOT NULL,
	"source_run_id" text COLLATE "C",
	"review_flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_memories_kind_check" CHECK ("ai"."ai_memories"."kind" in ('memory', 'writing_style')),
	CONSTRAINT "ai_memories_state_check" CHECK ("ai"."ai_memories"."state" in ('proposed', 'accepted', 'rejected')),
	CONSTRAINT "ai_memories_source_check" CHECK ("ai"."ai_memories"."source" in ('chat', 'sent_mail', 'user')),
	CONSTRAINT "ai_memories_text_check" CHECK (char_length("ai"."ai_memories"."text") between 1 and (case when "ai"."ai_memories"."kind" = 'writing_style' then 2000 else 500 end)),
	CONSTRAINT "ai_memories_revision_check" CHECK ("ai"."ai_memories"."revision" >= 0),
	CONSTRAINT "ai_memories_id_typeid_check" CHECK ("ai"."ai_memories"."id" ~ '^amr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_memories_organization_id_typeid_check" CHECK ("ai"."ai_memories"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_memories_user_id_typeid_check" CHECK ("ai"."ai_memories"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_memories_source_run_id_typeid_check" CHECK ("ai"."ai_memories"."source_run_id" ~ '^run_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_memory_tombstones" (
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"text_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_memory_tombstones_organization_id_user_id_text_hash_pk" PRIMARY KEY("organization_id","user_id","text_hash")
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_output_reports" (
	"organization_id" text COLLATE "C" NOT NULL,
	"run_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"skill_key" text,
	"reason" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_output_reports_run_id_user_id_pk" PRIMARY KEY("run_id","user_id"),
	CONSTRAINT "ai_output_reports_reason_check" CHECK ("ai"."ai_output_reports"."reason" in ('offensive', 'harmful', 'sexual', 'inaccurate', 'privacy', 'other')),
	CONSTRAINT "ai_output_reports_note_check" CHECK ("ai"."ai_output_reports"."note" is null or char_length("ai"."ai_output_reports"."note") <= 1000),
	CONSTRAINT "ai_output_reports_organization_id_typeid_check" CHECK ("ai"."ai_output_reports"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_output_reports_run_id_typeid_check" CHECK ("ai"."ai_output_reports"."run_id" ~ '^run_[0-9a-z]{26}$'),
	CONSTRAINT "ai_output_reports_user_id_typeid_check" CHECK ("ai"."ai_output_reports"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_proposals" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"run_id" text COLLATE "C" NOT NULL,
	"rule_id" text COLLATE "C",
	"user_id" text COLLATE "C" NOT NULL,
	"action" jsonb NOT NULL,
	"action_hash" text NOT NULL,
	"target_thread_id" text COLLATE "C",
	"target_ref" jsonb,
	"state" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_command_id" text COLLATE "C",
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_proposals_state_check" CHECK ("ai"."ai_proposals"."state" in ('pending', 'accepted', 'rejected', 'expired', 'failed')),
	CONSTRAINT "ai_proposals_revision_check" CHECK ("ai"."ai_proposals"."revision" >= 0),
	CONSTRAINT "ai_proposals_id_typeid_check" CHECK ("ai"."ai_proposals"."id" ~ '^prp_[0-9a-z]{26}$'),
	CONSTRAINT "ai_proposals_organization_id_typeid_check" CHECK ("ai"."ai_proposals"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_proposals_run_id_typeid_check" CHECK ("ai"."ai_proposals"."run_id" ~ '^run_[0-9a-z]{26}$'),
	CONSTRAINT "ai_proposals_rule_id_typeid_check" CHECK ("ai"."ai_proposals"."rule_id" ~ '^rul_[0-9a-z]{26}$'),
	CONSTRAINT "ai_proposals_user_id_typeid_check" CHECK ("ai"."ai_proposals"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_proposals_target_thread_id_typeid_check" CHECK ("ai"."ai_proposals"."target_thread_id" ~ '^thr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_proposals_decided_command_id_typeid_check" CHECK ("ai"."ai_proposals"."decided_command_id" ~ '^cmd_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_providers" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"provider_type" text NOT NULL,
	"display_name" text NOT NULL,
	"base_url" text,
	"secret_id" text COLLATE "C",
	"status" text DEFAULT 'ok' NOT NULL,
	"last_error_code" text,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_providers_owner_type_check" CHECK ("ai"."ai_providers"."owner_type" in ('user', 'organization', 'source')),
	CONSTRAINT "ai_providers_source_check" CHECK ("ai"."ai_providers"."owner_type" <> 'source' or ("ai"."ai_providers"."owner_id" = "ai"."ai_providers"."organization_id" and "ai"."ai_providers"."secret_id" is null)),
	CONSTRAINT "ai_providers_provider_type_check" CHECK ("ai"."ai_providers"."provider_type" in ('openai', 'anthropic', 'openai_compatible') or ("ai"."ai_providers"."owner_type" = 'source' and "ai"."ai_providers"."provider_type" ~ '^[a-z][a-z0-9_]{0,39}$')),
	CONSTRAINT "ai_providers_status_check" CHECK ("ai"."ai_providers"."status" in ('ok', 'auth_failed', 'unreachable')),
	CONSTRAINT "ai_providers_base_url_check" CHECK ("ai"."ai_providers"."provider_type" <> 'openai_compatible' or "ai"."ai_providers"."base_url" is not null),
	CONSTRAINT "ai_providers_revision_check" CHECK ("ai"."ai_providers"."revision" >= 0),
	CONSTRAINT "ai_providers_id_typeid_check" CHECK ("ai"."ai_providers"."id" ~ '^aip_[0-9a-z]{26}$'),
	CONSTRAINT "ai_providers_organization_id_typeid_check" CHECK ("ai"."ai_providers"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_providers_secret_id_typeid_check" CHECK ("ai"."ai_providers"."secret_id" ~ '^sec_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_run_threads" (
	"organization_id" text COLLATE "C" NOT NULL,
	"run_id" text COLLATE "C" NOT NULL,
	"thread_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_run_threads_run_id_thread_id_pk" PRIMARY KEY("run_id","thread_id"),
	CONSTRAINT "ai_run_threads_organization_id_typeid_check" CHECK ("ai"."ai_run_threads"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_run_threads_run_id_typeid_check" CHECK ("ai"."ai_run_threads"."run_id" ~ '^run_[0-9a-z]{26}$'),
	CONSTRAINT "ai_run_threads_thread_id_typeid_check" CHECK ("ai"."ai_run_threads"."thread_id" ~ '^thr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_runs" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"initiator" text NOT NULL,
	"rule_id" text COLLATE "C",
	"skill_key" text,
	"skill_id" text COLLATE "C",
	"task" text,
	"skill_revision" bigint,
	"skill_snapshot" jsonb,
	"tier" text,
	"provider_id" text COLLATE "C",
	"model" text,
	"input_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"label_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"command_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"error_code" text,
	"idempotency_key" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_runs_initiator_check" CHECK ("ai"."ai_runs"."initiator" ~ '^(user|labeling|indexing|mcp|automation:rul_[0-9a-z]{26})$'),
	CONSTRAINT "ai_runs_task_check" CHECK ("ai"."ai_runs"."task" is null or "ai"."ai_runs"."task" in ('compile_rule', 'extract_memories', 'extract_style', 'embed')),
	CONSTRAINT "ai_runs_tier_check" CHECK ("ai"."ai_runs"."tier" is null or "ai"."ai_runs"."tier" in ('classify', 'fast', 'standard', 'strong')),
	CONSTRAINT "ai_runs_state_check" CHECK ("ai"."ai_runs"."state" in ('running', 'waiting_for_approval', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "ai_runs_id_typeid_check" CHECK ("ai"."ai_runs"."id" ~ '^run_[0-9a-z]{26}$'),
	CONSTRAINT "ai_runs_organization_id_typeid_check" CHECK ("ai"."ai_runs"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_runs_user_id_typeid_check" CHECK ("ai"."ai_runs"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_runs_rule_id_typeid_check" CHECK ("ai"."ai_runs"."rule_id" ~ '^rul_[0-9a-z]{26}$'),
	CONSTRAINT "ai_runs_skill_id_typeid_check" CHECK ("ai"."ai_runs"."skill_id" ~ '^skl_[0-9a-z]{26}$'),
	CONSTRAINT "ai_runs_provider_id_typeid_check" CHECK ("ai"."ai_runs"."provider_id" ~ '^aip_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_skills" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"key" text,
	"slug" text,
	"origin" text DEFAULT 'override' NOT NULL,
	"based_on" text,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"prompt" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"confirmed_revision" bigint,
	"source_hash" text,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_skills_owner_type_check" CHECK ("ai"."ai_skills"."owner_type" in ('user', 'organization')),
	CONSTRAINT "ai_skills_revision_check" CHECK ("ai"."ai_skills"."revision" >= 0),
	CONSTRAINT "ai_skills_origin_check" CHECK ("ai"."ai_skills"."origin" in ('override', 'own', 'duplicate', 'imported')),
	CONSTRAINT "ai_skills_key_or_slug_check" CHECK ("ai"."ai_skills"."key" is null or "ai"."ai_skills"."slug" is null),
	CONSTRAINT "ai_skills_key_or_slug_present_check" CHECK ("ai"."ai_skills"."key" is not null or "ai"."ai_skills"."slug" is not null),
	CONSTRAINT "ai_skills_override_check" CHECK (("ai"."ai_skills"."origin" = 'override') = ("ai"."ai_skills"."key" is not null)),
	CONSTRAINT "ai_skills_slug_check" CHECK ("ai"."ai_skills"."slug" is null or "ai"."ai_skills"."slug" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "ai_skills_based_on_check" CHECK ("ai"."ai_skills"."based_on" is null or "ai"."ai_skills"."origin" = 'duplicate'),
	CONSTRAINT "ai_skills_id_typeid_check" CHECK ("ai"."ai_skills"."id" ~ '^skl_[0-9a-z]{26}$'),
	CONSTRAINT "ai_skills_organization_id_typeid_check" CHECK ("ai"."ai_skills"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_state" (
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"paused_reason" text,
	"paused_until" timestamp with time zone,
	"paused_since" timestamp with time zone,
	"pending_since_pause" integer DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_state_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "ai_state_paused_reason_check" CHECK ("ai"."ai_state"."paused_reason" is null or "ai"."ai_state"."paused_reason" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "ai_state_pending_check" CHECK ("ai"."ai_state"."pending_since_pause" >= 0),
	CONSTRAINT "ai_state_revision_check" CHECK ("ai"."ai_state"."revision" >= 0),
	CONSTRAINT "ai_state_organization_id_typeid_check" CHECK ("ai"."ai_state"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_state_user_id_typeid_check" CHECK ("ai"."ai_state"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."ai_usage" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"run_id" text COLLATE "C",
	"user_id" text COLLATE "C" NOT NULL,
	"tier" text NOT NULL,
	"kind" text NOT NULL,
	"provider_id" text COLLATE "C",
	"model" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"request_id" text,
	"outcome" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_usage_tier_check" CHECK ("ai"."ai_usage"."tier" in ('classify', 'fast', 'standard', 'strong', 'embedding')),
	CONSTRAINT "ai_usage_kind_check" CHECK ("ai"."ai_usage"."kind" in ('live', 'backfill', 'preview', 'index')),
	CONSTRAINT "ai_usage_outcome_check" CHECK ("ai"."ai_usage"."outcome" in ('ok', 'error')),
	CONSTRAINT "ai_usage_tokens_check" CHECK ("ai"."ai_usage"."input_tokens" >= 0 and "ai"."ai_usage"."output_tokens" >= 0),
	CONSTRAINT "ai_usage_id_typeid_check" CHECK ("ai"."ai_usage"."id" ~ '^aiu_[0-9a-z]{26}$'),
	CONSTRAINT "ai_usage_organization_id_typeid_check" CHECK ("ai"."ai_usage"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "ai_usage_run_id_typeid_check" CHECK ("ai"."ai_usage"."run_id" ~ '^run_[0-9a-z]{26}$'),
	CONSTRAINT "ai_usage_user_id_typeid_check" CHECK ("ai"."ai_usage"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "ai_usage_provider_id_typeid_check" CHECK ("ai"."ai_usage"."provider_id" ~ '^aip_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."classify_cache" (
	"organization_id" text COLLATE "C" NOT NULL,
	"content_hash" text NOT NULL,
	"label_id" text COLLATE "C" NOT NULL,
	"definition_hash" text NOT NULL,
	"model" text NOT NULL,
	"p" real NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "classify_cache_organization_id_content_hash_label_id_definition_hash_model_pk" PRIMARY KEY("organization_id","content_hash","label_id","definition_hash","model"),
	CONSTRAINT "classify_cache_p_check" CHECK ("ai"."classify_cache"."p" >= 0 and "ai"."classify_cache"."p" <= 1),
	CONSTRAINT "classify_cache_organization_id_typeid_check" CHECK ("ai"."classify_cache"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "classify_cache_label_id_typeid_check" CHECK ("ai"."classify_cache"."label_id" ~ '^lbl_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."embedding_models" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"provider_id" text COLLATE "C",
	"model" text NOT NULL,
	"dimensions" integer DEFAULT 768 NOT NULL,
	"state" text DEFAULT 'off' NOT NULL,
	"window_days" integer DEFAULT 365 NOT NULL,
	"indexed_through" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embedding_models_dimensions_check" CHECK ("ai"."embedding_models"."dimensions" = 768),
	CONSTRAINT "embedding_models_state_check" CHECK ("ai"."embedding_models"."state" in ('off', 'indexing', 'ready', 'paused')),
	CONSTRAINT "embedding_models_window_check" CHECK ("ai"."embedding_models"."window_days" between 1 and 3650),
	CONSTRAINT "embedding_models_revision_check" CHECK ("ai"."embedding_models"."revision" >= 0),
	CONSTRAINT "embedding_models_id_typeid_check" CHECK ("ai"."embedding_models"."id" ~ '^emd_[0-9a-z]{26}$'),
	CONSTRAINT "embedding_models_organization_id_typeid_check" CHECK ("ai"."embedding_models"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "embedding_models_user_id_typeid_check" CHECK ("ai"."embedding_models"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "embedding_models_provider_id_typeid_check" CHECK ("ai"."embedding_models"."provider_id" ~ '^aip_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."embeddings" (
	"organization_id" text COLLATE "C" NOT NULL,
	"model_id" text COLLATE "C" NOT NULL,
	"message_id" text COLLATE "C" NOT NULL,
	"chunk" integer NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"content_hash" text NOT NULL,
	"embedding" vector(768) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embeddings_organization_id_model_id_message_id_chunk_pk" PRIMARY KEY("organization_id","model_id","message_id","chunk"),
	CONSTRAINT "embeddings_chunk_check" CHECK ("ai"."embeddings"."chunk" >= 0),
	CONSTRAINT "embeddings_organization_id_typeid_check" CHECK ("ai"."embeddings"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "embeddings_model_id_typeid_check" CHECK ("ai"."embeddings"."model_id" ~ '^emd_[0-9a-z]{26}$'),
	CONSTRAINT "embeddings_message_id_typeid_check" CHECK ("ai"."embeddings"."message_id" ~ '^msg_[0-9a-z]{26}$'),
	CONSTRAINT "embeddings_mailbox_id_typeid_check" CHECK ("ai"."embeddings"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "embeddings_user_id_typeid_check" CHECK ("ai"."embeddings"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."rules" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"trigger" jsonb NOT NULL,
	"conditions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb NOT NULL,
	"mode" text DEFAULT 'suggest' NOT NULL,
	"preset_key" text,
	"next_run_at" timestamp with time zone,
	"last_succeeded_run_started_at" timestamp with time zone,
	"paused_reason" text,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rules_owner_type_check" CHECK ("ai"."rules"."owner_type" in ('user', 'organization')),
	CONSTRAINT "rules_mode_check" CHECK ("ai"."rules"."mode" in ('suggest', 'auto')),
	CONSTRAINT "rules_preset_key_check" CHECK ("ai"."rules"."preset_key" is null or "ai"."rules"."preset_key" in ('auto_archive', 'follow_up', 'auto_drafts', 'daily_brief', 'meeting_prep')),
	CONSTRAINT "rules_paused_reason_check" CHECK ("ai"."rules"."paused_reason" is null or "ai"."rules"."paused_reason" in ('hourly_cap')),
	CONSTRAINT "rules_revision_check" CHECK ("ai"."rules"."revision" >= 0),
	CONSTRAINT "rules_id_typeid_check" CHECK ("ai"."rules"."id" ~ '^rul_[0-9a-z]{26}$'),
	CONSTRAINT "rules_organization_id_typeid_check" CHECK ("ai"."rules"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."webhook_endpoints" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"signing_secret_id" text COLLATE "C" NOT NULL,
	"auth_secret_id" text COLLATE "C",
	"status" text DEFAULT 'ok' NOT NULL,
	"last_error_code" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_endpoints_status_check" CHECK ("ai"."webhook_endpoints"."status" in ('ok', 'failing', 'disabled')),
	CONSTRAINT "webhook_endpoints_failures_check" CHECK ("ai"."webhook_endpoints"."consecutive_failures" >= 0),
	CONSTRAINT "webhook_endpoints_revision_check" CHECK ("ai"."webhook_endpoints"."revision" >= 0),
	CONSTRAINT "webhook_endpoints_id_typeid_check" CHECK ("ai"."webhook_endpoints"."id" ~ '^awh_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_endpoints_organization_id_typeid_check" CHECK ("ai"."webhook_endpoints"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_endpoints_user_id_typeid_check" CHECK ("ai"."webhook_endpoints"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_endpoints_signing_secret_id_typeid_check" CHECK ("ai"."webhook_endpoints"."signing_secret_id" ~ '^sec_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_endpoints_auth_secret_id_typeid_check" CHECK ("ai"."webhook_endpoints"."auth_secret_id" ~ '^sec_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "ai"."webhook_subscriptions" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"endpoint_id" text COLLATE "C" NOT NULL,
	"event_types" jsonb NOT NULL,
	"include_content" boolean DEFAULT false NOT NULL,
	"last_delivery" jsonb,
	"revision" bigint DEFAULT 0 NOT NULL,
	"settings_revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_subscriptions_event_types_check" CHECK (jsonb_typeof("ai"."webhook_subscriptions"."event_types") = 'array'),
	CONSTRAINT "webhook_subscriptions_revision_check" CHECK ("ai"."webhook_subscriptions"."revision" >= 0),
	CONSTRAINT "webhook_subscriptions_settings_revision_check" CHECK ("ai"."webhook_subscriptions"."settings_revision" >= 0),
	CONSTRAINT "webhook_subscriptions_id_typeid_check" CHECK ("ai"."webhook_subscriptions"."id" ~ '^aws_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_subscriptions_organization_id_typeid_check" CHECK ("ai"."webhook_subscriptions"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_subscriptions_user_id_typeid_check" CHECK ("ai"."webhook_subscriptions"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "webhook_subscriptions_endpoint_id_typeid_check" CHECK ("ai"."webhook_subscriptions"."endpoint_id" ~ '^awh_[0-9a-z]{26}$')
);
--> statement-breakpoint
ALTER TABLE "ai"."ai_briefs" ADD CONSTRAINT "ai_briefs_rule_id_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "ai"."rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_proposals" ADD CONSTRAINT "ai_proposals_run_id_ai_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "ai"."ai_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_proposals" ADD CONSTRAINT "ai_proposals_rule_id_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "ai"."rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_providers" ADD CONSTRAINT "ai_providers_secret_id_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secrets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_run_threads" ADD CONSTRAINT "ai_run_threads_run_id_ai_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "ai"."ai_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_runs" ADD CONSTRAINT "ai_runs_rule_id_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "ai"."rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_runs" ADD CONSTRAINT "ai_runs_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "ai"."ai_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_usage" ADD CONSTRAINT "ai_usage_run_id_ai_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "ai"."ai_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."ai_usage" ADD CONSTRAINT "ai_usage_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "ai"."ai_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."classify_cache" ADD CONSTRAINT "classify_cache_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."embedding_models" ADD CONSTRAINT "embedding_models_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "ai"."ai_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."embeddings" ADD CONSTRAINT "embeddings_model_id_embedding_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "ai"."embedding_models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."embeddings" ADD CONSTRAINT "embeddings_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."embeddings" ADD CONSTRAINT "embeddings_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_signing_secret_id_secrets_id_fk" FOREIGN KEY ("signing_secret_id") REFERENCES "public"."secrets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_auth_secret_id_secrets_id_fk" FOREIGN KEY ("auth_secret_id") REFERENCES "public"."secrets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai"."webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "ai"."webhook_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_briefs_user_period_idx" ON "ai"."ai_briefs" USING btree ("organization_id","user_id","period_end" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_memories_user_state_idx" ON "ai"."ai_memories" USING btree ("organization_id","user_id","state","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_memories_accepted_style_idx" ON "ai"."ai_memories" USING btree ("organization_id","user_id") WHERE "ai"."ai_memories"."kind" = 'writing_style' and "ai"."ai_memories"."state" = 'accepted';--> statement-breakpoint
CREATE INDEX "ai_output_reports_created_idx" ON "ai"."ai_output_reports" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ai_output_reports_user_idx" ON "ai"."ai_output_reports" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "ai_proposals_user_state_idx" ON "ai"."ai_proposals" USING btree ("organization_id","user_id","state","expires_at");--> statement-breakpoint
CREATE INDEX "ai_proposals_run_idx" ON "ai"."ai_proposals" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_proposals_pending_idx" ON "ai"."ai_proposals" USING btree ("rule_id","target_thread_id","action_hash") WHERE "ai"."ai_proposals"."rule_id" is not null and "ai"."ai_proposals"."state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "ai_proposals_pending_run_idx" ON "ai"."ai_proposals" USING btree ("run_id","target_thread_id","action_hash") WHERE "ai"."ai_proposals"."rule_id" is null and "ai"."ai_proposals"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "ai_providers_owner_idx" ON "ai"."ai_providers" USING btree ("organization_id","owner_type","owner_id");--> statement-breakpoint
CREATE INDEX "ai_run_threads_thread_idx" ON "ai"."ai_run_threads" USING btree ("organization_id","thread_id","run_id");--> statement-breakpoint
CREATE INDEX "ai_runs_user_started_idx" ON "ai"."ai_runs" USING btree ("organization_id","user_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_runs_rule_started_idx" ON "ai"."ai_runs" USING btree ("rule_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "ai_runs_idempotency_key_idx" ON "ai"."ai_runs" USING btree ("organization_id","user_id","idempotency_key") WHERE "ai"."ai_runs"."idempotency_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_skills_owner_key_idx" ON "ai"."ai_skills" USING btree ("organization_id","owner_type","owner_id","key") WHERE "ai"."ai_skills"."key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_skills_owner_slug_idx" ON "ai"."ai_skills" USING btree ("organization_id","owner_type","owner_id","slug") WHERE "ai"."ai_skills"."slug" is not null;--> statement-breakpoint
CREATE INDEX "ai_usage_user_created_idx" ON "ai"."ai_usage" USING btree ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_usage_run_idx" ON "ai"."ai_usage" USING btree ("run_id") WHERE "ai"."ai_usage"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "classify_cache_created_idx" ON "ai"."classify_cache" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "embedding_models_user_idx" ON "ai"."embedding_models" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "embeddings_model_mailbox_idx" ON "ai"."embeddings" USING btree ("organization_id","model_id","mailbox_id");--> statement-breakpoint
CREATE INDEX "embeddings_message_idx" ON "ai"."embeddings" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "rules_owner_position_idx" ON "ai"."rules" USING btree ("organization_id","owner_type","owner_id","position");--> statement-breakpoint
CREATE INDEX "rules_next_run_idx" ON "ai"."rules" USING btree ("next_run_at") WHERE "ai"."rules"."next_run_at" is not null;--> statement-breakpoint
CREATE INDEX "webhook_endpoints_user_idx" ON "ai"."webhook_endpoints" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_subscriptions_endpoint_idx" ON "ai"."webhook_subscriptions" USING btree ("endpoint_id");--> statement-breakpoint
CREATE INDEX "webhook_subscriptions_user_idx" ON "ai"."webhook_subscriptions" USING btree ("organization_id","user_id");