-- Hand-written: pgvector, for module tables that store embeddings.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "members" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp NOT NULL,
	CONSTRAINT "members_id_typeid_check" CHECK ("members"."id" ~ '^mem_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"created_at" timestamp NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug"),
	CONSTRAINT "organizations_id_typeid_check" CHECK ("organizations"."id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_id_typeid_check" CHECK ("users"."id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "account_removals" (
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"member_id" text COLLATE "C",
	"requested_by" text NOT NULL,
	"ends_account" boolean NOT NULL,
	"step" text DEFAULT 'unlink_mailboxes' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"error_code" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_removals_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "account_removals_user_id_typeid_check" CHECK ("account_removals"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "account_removals_organization_id_typeid_check" CHECK ("account_removals"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "account_removals_step_check" CHECK ("account_removals"."step" in ('unlink_mailboxes', 'purge_data', 'delete_user')),
	CONSTRAINT "account_removals_status_check" CHECK ("account_removals"."status" in ('running', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "blobs" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"mime_type" text NOT NULL,
	"kind" text DEFAULT 'owned' NOT NULL,
	"storage_key" text NOT NULL,
	"created_by" text COLLATE "C",
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blobs_kind_check" CHECK ("blobs"."kind" in ('owned', 'cache')),
	CONSTRAINT "blobs_size_check" CHECK ("blobs"."size" >= 0),
	CONSTRAINT "blobs_sha256_check" CHECK ("blobs"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "blobs_id_typeid_check" CHECK ("blobs"."id" ~ '^blb_[0-9a-z]{26}$'),
	CONSTRAINT "blobs_organization_id_typeid_check" CHECK ("blobs"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "blobs_created_by_typeid_check" CHECK ("blobs"."created_by" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "change_log_state" (
	"organization_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"pruned_through_seq" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "change_log_state_organization_id_typeid_check" CHECK ("change_log_state"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "changes" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" text NOT NULL,
	"op" text NOT NULL,
	"revision" bigint NOT NULL,
	"command_id" text COLLATE "C",
	"actor" text NOT NULL,
	"data" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "changes_scope_type_check" CHECK ("changes"."scope_type" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "changes_op_check" CHECK ("changes"."op" in ('upsert', 'delete')),
	CONSTRAINT "changes_organization_id_typeid_check" CHECK ("changes"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "changes_command_id_typeid_check" CHECK ("changes"."command_id" ~ '^cmd_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "command_id_keys" (
	"organization_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"key" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "command_id_keys_organization_id_typeid_check" CHECK ("command_id_keys"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "commands" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"actor" text NOT NULL,
	"type" text NOT NULL,
	"payload_hash" text NOT NULL,
	"result" jsonb,
	"status" text NOT NULL,
	"origin" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commands_status_check" CHECK ("commands"."status" in ('applied', 'rejected')),
	CONSTRAINT "commands_id_typeid_check" CHECK ("commands"."id" ~ '^cmd_[0-9a-z]{26}$'),
	CONSTRAINT "commands_organization_id_typeid_check" CHECK ("commands"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "commands_origin_check" CHECK ("commands"."origin" is null or "commands"."origin" ~ '^(run:run|automation:rul)_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "data_exports" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"progress" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"manifest" jsonb,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "data_exports_state_check" CHECK ("data_exports"."state" in ('running', 'done', 'failed')),
	CONSTRAINT "data_exports_id_typeid_check" CHECK ("data_exports"."id" ~ '^[a-z0-9_]{16,64}$'),
	CONSTRAINT "data_exports_organization_id_typeid_check" CHECK ("data_exports"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "data_exports_user_id_typeid_check" CHECK ("data_exports"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "domain_events" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"type" text NOT NULL,
	"key" text NOT NULL,
	"subject" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domain_events_state_check" CHECK ("domain_events"."state" in ('pending', 'done', 'skipped')),
	CONSTRAINT "domain_events_type_check" CHECK ("domain_events"."type" ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$'),
	CONSTRAINT "domain_events_attempts_check" CHECK ("domain_events"."attempts" >= 0),
	CONSTRAINT "domain_events_id_typeid_check" CHECK ("domain_events"."id" ~ '^evt_[0-9a-z]{26}$'),
	CONSTRAINT "domain_events_organization_id_typeid_check" CHECK ("domain_events"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "feature_flag_overrides" (
	"key" text NOT NULL,
	"organization_id" text COLLATE "C",
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "feature_flag_overrides_key_organization_unique" UNIQUE NULLS NOT DISTINCT("key","organization_id"),
	CONSTRAINT "feature_flag_overrides_organization_id_typeid_check" CHECK ("feature_flag_overrides"."organization_id" is null or "feature_flag_overrides"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "feature_flag_overrides_key_check" CHECK (char_length("feature_flag_overrides"."key") between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C",
	"kind" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"lease_owner" text,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_status_check" CHECK ("jobs"."status" in ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "jobs_attempts_check" CHECK ("jobs"."attempts" >= 0 and "jobs"."max_attempts" >= 1),
	CONSTRAINT "jobs_id_typeid_check" CHECK ("jobs"."id" ~ '^job_[0-9a-z]{26}$'),
	CONSTRAINT "jobs_organization_id_typeid_check" CHECK ("jobs"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"data" jsonb NOT NULL,
	"claimed_by" text,
	"dismissed_at" timestamp with time zone,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_id_typeid_check" CHECK ("notifications"."id" ~ '^ntf_[0-9a-z]{26}$'),
	CONSTRAINT "notifications_organization_id_typeid_check" CHECK ("notifications"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "notifications_user_id_typeid_check" CHECK ("notifications"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "organization_keys" (
	"organization_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"wrapped_key" "bytea" NOT NULL,
	"master_key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_keys_organization_id_typeid_check" CHECK ("organization_keys"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "organization_keys_versions_check" CHECK ("organization_keys"."generation" >= 1 and "organization_keys"."master_key_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "organization_settings" (
	"organization_id" text COLLATE "C" NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_settings_organization_id_key_pk" PRIMARY KEY("organization_id","key"),
	CONSTRAINT "organization_settings_organization_id_typeid_check" CHECK ("organization_settings"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "personal_workspaces" (
	"user_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personal_workspaces_user_id_typeid_check" CHECK ("personal_workspaces"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "personal_workspaces_organization_id_typeid_check" CHECK ("personal_workspaces"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "public_avatars" (
	"key" text COLLATE "C" PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"origin" text NOT NULL,
	"image_sha256" text,
	"mime_type" text,
	"source" text,
	"rdap" text,
	"registered_at" timestamp with time zone,
	"bimi_found" boolean,
	"icon_found" boolean,
	"checked_at" timestamp with time zone,
	"next_check_at" timestamp with time zone NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"misses" integer DEFAULT 0 NOT NULL,
	"last_requested_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "public_avatars_key_check" CHECK ("public_avatars"."key" ~ '^(domain:[a-z0-9.-]{1,253}|gravatar:[0-9a-f]{64})$'),
	CONSTRAINT "public_avatars_status_check" CHECK ("public_avatars"."status" in ('pending', 'found', 'none', 'error')),
	CONSTRAINT "public_avatars_origin_check" CHECK ("public_avatars"."origin" in ('self', 'upstream')),
	CONSTRAINT "public_avatars_source_check" CHECK ("public_avatars"."source" is null or "public_avatars"."source" in ('bimi', 'website_icon', 'gravatar')),
	CONSTRAINT "public_avatars_rdap_check" CHECK ("public_avatars"."rdap" is null or "public_avatars"."rdap" in ('dated', 'unknown')),
	CONSTRAINT "public_avatars_mime_type_check" CHECK ("public_avatars"."mime_type" is null or "public_avatars"."mime_type" in ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml')),
	CONSTRAINT "public_avatars_image_check" CHECK ("public_avatars"."image_sha256" is null or "public_avatars"."image_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "public_avatars_found_check" CHECK ("public_avatars"."status" <> 'found' or ("public_avatars"."image_sha256" is not null and "public_avatars"."mime_type" is not null)),
	CONSTRAINT "public_avatars_counts_check" CHECK ("public_avatars"."failures" >= 0 and "public_avatars"."misses" >= 0)
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner" text NOT NULL,
	"kind" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secrets_owner_check" CHECK ("secrets"."owner" ~ '^(usr|org)_[0-9a-z]{26}$'),
	CONSTRAINT "secrets_id_typeid_check" CHECK ("secrets"."id" ~ '^sec_[0-9a-z]{26}$'),
	CONSTRAINT "secrets_organization_id_typeid_check" CHECK ("secrets"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"part_size" integer NOT NULL,
	"received_parts" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"storage_key" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"blob_id" text COLLATE "C",
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uploads_state_check" CHECK ("uploads"."state" in ('pending', 'complete')),
	CONSTRAINT "uploads_size_check" CHECK ("uploads"."size" > 0 and "uploads"."part_size" > 0),
	CONSTRAINT "uploads_sha256_check" CHECK ("uploads"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "uploads_blob_check" CHECK (("uploads"."state" = 'complete') = ("uploads"."blob_id" is not null)),
	CONSTRAINT "uploads_id_typeid_check" CHECK ("uploads"."id" ~ '^upl_[0-9a-z]{26}$'),
	CONSTRAINT "uploads_organization_id_typeid_check" CHECK ("uploads"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "uploads_user_id_typeid_check" CHECK ("uploads"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "uploads_blob_id_typeid_check" CHECK ("uploads"."blob_id" ~ '^blb_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "user_settings" (
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_settings_organization_id_user_id_key_pk" PRIMARY KEY("organization_id","user_id","key"),
	CONSTRAINT "user_settings_organization_id_typeid_check" CHECK ("user_settings"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "user_settings_user_id_typeid_check" CHECK ("user_settings"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "members_organizationId_idx" ON "members" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "members_userId_idx" ON "members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "blobs_organization_sha256_idx" ON "blobs" USING btree ("organization_id","sha256");--> statement-breakpoint
CREATE INDEX "blobs_created_at_idx" ON "blobs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "blobs_expires_at_idx" ON "blobs" USING btree ("expires_at") WHERE "blobs"."expires_at" is not null;--> statement-breakpoint
CREATE INDEX "changes_organization_seq_idx" ON "changes" USING btree ("organization_id","seq");--> statement-breakpoint
CREATE INDEX "changes_created_at_idx" ON "changes" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "commands_organization_created_idx" ON "commands" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "commands_organization_origin_idx" ON "commands" USING btree ("organization_id","origin") WHERE "commands"."origin" is not null;--> statement-breakpoint
CREATE INDEX "data_exports_user_idx" ON "data_exports" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "data_exports_expires_at_idx" ON "data_exports" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "domain_events_key_state_idx" ON "domain_events" USING btree ("key","state","id");--> statement-breakpoint
CREATE INDEX "domain_events_settled_idx" ON "domain_events" USING btree ("updated_at") WHERE "domain_events"."state" <> 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_queued_key_idx" ON "jobs" USING btree ("kind","key") WHERE "jobs"."status" = 'queued' and "jobs"."key" is not null;--> statement-breakpoint
CREATE INDEX "jobs_due_idx" ON "jobs" USING btree ("kind","run_at") WHERE "jobs"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "jobs_lease_idx" ON "jobs" USING btree ("lease_expires_at") WHERE "jobs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "notifications_user_created_idx" ON "notifications" USING btree ("organization_id","user_id","id");--> statement-breakpoint
CREATE INDEX "notifications_created_at_idx" ON "notifications" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "organization_keys_master_key_version_idx" ON "organization_keys" USING btree ("master_key_version");--> statement-breakpoint
CREATE UNIQUE INDEX "personal_workspaces_organization_idx" ON "personal_workspaces" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "public_avatars_next_check_idx" ON "public_avatars" USING btree ("next_check_at");--> statement-breakpoint
CREATE INDEX "public_avatars_image_idx" ON "public_avatars" USING btree ("image_sha256");--> statement-breakpoint
CREATE INDEX "secrets_organization_owner_idx" ON "secrets" USING btree ("organization_id","owner");--> statement-breakpoint
CREATE INDEX "uploads_user_pending_idx" ON "uploads" USING btree ("organization_id","user_id") WHERE "uploads"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "uploads_expires_at_idx" ON "uploads" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "user_settings_user_key_idx" ON "user_settings" USING btree ("user_id","key");