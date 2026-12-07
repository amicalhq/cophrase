CREATE SCHEMA "mail";
--> statement-breakpoint
CREATE TABLE "mail"."app_label_assignments" (
	"label_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"provider_message_id" text NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"assigned_by" text NOT NULL,
	"run_id" text COLLATE "C",
	"confidence" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_label_assignments_label_id_mailbox_id_provider_message_id_pk" PRIMARY KEY("label_id","mailbox_id","provider_message_id"),
	CONSTRAINT "app_label_assignments_assigned_by_check" CHECK ("mail"."app_label_assignments"."assigned_by" in ('user', 'rule', 'ai')),
	CONSTRAINT "app_label_assignments_confidence_check" CHECK ("mail"."app_label_assignments"."confidence" is null or ("mail"."app_label_assignments"."confidence" >= 0 and "mail"."app_label_assignments"."confidence" <= 1)),
	CONSTRAINT "app_label_assignments_ai_run_check" CHECK ("mail"."app_label_assignments"."assigned_by" <> 'ai' or "mail"."app_label_assignments"."run_id" is not null),
	CONSTRAINT "app_label_assignments_label_id_typeid_check" CHECK ("mail"."app_label_assignments"."label_id" ~ '^lbl_[0-9a-z]{26}$'),
	CONSTRAINT "app_label_assignments_mailbox_id_typeid_check" CHECK ("mail"."app_label_assignments"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "app_label_assignments_organization_id_typeid_check" CHECK ("mail"."app_label_assignments"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "app_label_assignments_run_id_typeid_check" CHECK ("mail"."app_label_assignments"."run_id" ~ '^run_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."attachments" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"message_id" text COLLATE "C" NOT NULL,
	"provider_ref" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size" integer DEFAULT 0 NOT NULL,
	"content_id" text,
	"inline" boolean DEFAULT false NOT NULL,
	"blob_cache_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attachments_message_provider_ref_key" UNIQUE("message_id","provider_ref"),
	CONSTRAINT "attachments_size_check" CHECK ("mail"."attachments"."size" >= 0),
	CONSTRAINT "attachments_id_typeid_check" CHECK ("mail"."attachments"."id" ~ '^att_[0-9a-z]{26}$'),
	CONSTRAINT "attachments_organization_id_typeid_check" CHECK ("mail"."attachments"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "attachments_mailbox_id_typeid_check" CHECK ("mail"."attachments"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "attachments_message_id_typeid_check" CHECK ("mail"."attachments"."message_id" ~ '^msg_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."avatar_addresses" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"kind" text,
	"source" text,
	"blob_id" text COLLATE "C",
	"photo_mailbox_id" text COLLATE "C",
	"image_sha256" text,
	"mime_type" text,
	"provider_version" text,
	"checked_switches" text[] DEFAULT '{}'::text[] NOT NULL,
	"auth_message_id" text COLLATE "C",
	"last_seen_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"misses" integer DEFAULT 0 NOT NULL,
	"visible" boolean DEFAULT false NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "avatar_addresses_key" UNIQUE("organization_id","user_id","key"),
	CONSTRAINT "avatar_addresses_key_check" CHECK ("mail"."avatar_addresses"."key" = lower("mail"."avatar_addresses"."key")),
	CONSTRAINT "avatar_addresses_status_check" CHECK ("mail"."avatar_addresses"."status" in ('pending', 'found', 'none', 'error')),
	CONSTRAINT "avatar_addresses_kind_check" CHECK ("mail"."avatar_addresses"."kind" in ('person', 'public', 'brand')),
	CONSTRAINT "avatar_addresses_source_check" CHECK ("mail"."avatar_addresses"."source" in ('own_account', 'contact', 'other_contact', 'directory', 'gravatar', 'brand')),
	CONSTRAINT "avatar_addresses_found_check" CHECK ("mail"."avatar_addresses"."status" <> 'found' or ("mail"."avatar_addresses"."kind" is not null and "mail"."avatar_addresses"."image_sha256" is not null)),
	CONSTRAINT "avatar_addresses_failures_check" CHECK ("mail"."avatar_addresses"."failures" >= 0 and "mail"."avatar_addresses"."misses" >= 0),
	CONSTRAINT "avatar_addresses_revision_check" CHECK ("mail"."avatar_addresses"."revision" >= 0),
	CONSTRAINT "avatar_addresses_id_typeid_check" CHECK ("mail"."avatar_addresses"."id" ~ '^ava_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_addresses_organization_id_typeid_check" CHECK ("mail"."avatar_addresses"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_addresses_user_id_typeid_check" CHECK ("mail"."avatar_addresses"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_addresses_blob_id_typeid_check" CHECK ("mail"."avatar_addresses"."blob_id" ~ '^blb_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_addresses_photo_mailbox_id_typeid_check" CHECK ("mail"."avatar_addresses"."photo_mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_addresses_auth_message_id_typeid_check" CHECK ("mail"."avatar_addresses"."auth_message_id" ~ '^msg_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."avatar_mailbox_state" (
	"mailbox_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"sync_cursor" text,
	"page_cursor" text,
	"generation" integer DEFAULT 0 NOT NULL,
	"next_index_at" timestamp with time zone DEFAULT now() NOT NULL,
	"backoff_until" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "avatar_mailbox_state_failures_check" CHECK ("mail"."avatar_mailbox_state"."failures" >= 0),
	CONSTRAINT "avatar_mailbox_state_mailbox_id_typeid_check" CHECK ("mail"."avatar_mailbox_state"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_mailbox_state_organization_id_typeid_check" CHECK ("mail"."avatar_mailbox_state"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."avatar_photo_index" (
	"mailbox_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"address" text NOT NULL,
	"entry_id" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"ref" text NOT NULL,
	"version" text NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "avatar_photo_index_mailbox_id_address_entry_id_pk" PRIMARY KEY("mailbox_id","address","entry_id"),
	CONSTRAINT "avatar_photo_index_address_check" CHECK ("mail"."avatar_photo_index"."address" = lower("mail"."avatar_photo_index"."address")),
	CONSTRAINT "avatar_photo_index_source_check" CHECK ("mail"."avatar_photo_index"."source" in ('own_account', 'contact', 'other_contact', 'directory')),
	CONSTRAINT "avatar_photo_index_mailbox_id_typeid_check" CHECK ("mail"."avatar_photo_index"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_photo_index_organization_id_typeid_check" CHECK ("mail"."avatar_photo_index"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_photo_index_user_id_typeid_check" CHECK ("mail"."avatar_photo_index"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."avatar_users" (
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"switches" text[] DEFAULT '{}'::text[] NOT NULL,
	"backfilled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "avatar_users_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "avatar_users_organization_id_typeid_check" CHECK ("mail"."avatar_users"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "avatar_users_user_id_typeid_check" CHECK ("mail"."avatar_users"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."contact_addresses" (
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"address" text NOT NULL,
	"contact_id" text COLLATE "C",
	"sent_count" integer DEFAULT 0 NOT NULL,
	"last_sent_at" timestamp with time zone,
	"display_name" text,
	"received_count" integer DEFAULT 0 NOT NULL,
	"last_received_at" timestamp with time zone,
	"hidden_at" timestamp with time zone,
	"saved_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_addresses_organization_id_user_id_address_pk" PRIMARY KEY("organization_id","user_id","address"),
	CONSTRAINT "contact_addresses_address_check" CHECK ("mail"."contact_addresses"."address" = lower("mail"."contact_addresses"."address")),
	CONSTRAINT "contact_addresses_sent_count_check" CHECK ("mail"."contact_addresses"."sent_count" >= 0),
	CONSTRAINT "contact_addresses_received_count_check" CHECK ("mail"."contact_addresses"."received_count" >= 0),
	CONSTRAINT "contact_addresses_organization_id_typeid_check" CHECK ("mail"."contact_addresses"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "contact_addresses_user_id_typeid_check" CHECK ("mail"."contact_addresses"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "contact_addresses_contact_id_typeid_check" CHECK ("mail"."contact_addresses"."contact_id" ~ '^cnt_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."draft_attachments" (
	"draft_id" text COLLATE "C" NOT NULL,
	"position" integer NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"blob_id" text COLLATE "C" NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size" bigint NOT NULL,
	"inline" boolean DEFAULT false NOT NULL,
	"content_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "draft_attachments_draft_id_position_pk" PRIMARY KEY("draft_id","position"),
	CONSTRAINT "draft_attachments_size_check" CHECK ("mail"."draft_attachments"."size" >= 0),
	CONSTRAINT "draft_attachments_position_check" CHECK ("mail"."draft_attachments"."position" >= 0),
	CONSTRAINT "draft_attachments_draft_id_typeid_check" CHECK ("mail"."draft_attachments"."draft_id" ~ '^drf_[0-9a-z]{26}$'),
	CONSTRAINT "draft_attachments_organization_id_typeid_check" CHECK ("mail"."draft_attachments"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "draft_attachments_blob_id_typeid_check" CHECK ("mail"."draft_attachments"."blob_id" ~ '^blb_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."drafts" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"kind" text NOT NULL,
	"alias_id" text COLLATE "C",
	"from_address" jsonb,
	"addresses" jsonb DEFAULT '{"to":[],"cc":[],"bcc":[]}'::jsonb NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"body_doc" jsonb,
	"body_html" text DEFAULT '' NOT NULL,
	"body_text" text DEFAULT '' NOT NULL,
	"parent_mailbox_id" text COLLATE "C",
	"parent_provider_message_id" text,
	"parent_provider_thread_id" text,
	"quote_mailbox_id" text COLLATE "C",
	"quote_provider_message_id" text,
	"quote_provider_thread_id" text,
	"quote_mode" text,
	"rfc_message_id" text NOT NULL,
	"in_reply_to" text,
	"references" text[] DEFAULT '{}'::text[] NOT NULL,
	"signature_id" text COLLATE "C",
	"state" text DEFAULT 'editing' NOT NULL,
	"send_at" timestamp with time zone,
	"scheduled" boolean DEFAULT false NOT NULL,
	"send_requested_by" text COLLATE "C",
	"send_options" jsonb,
	"send_started_at" timestamp with time zone,
	"send_lease_token" text,
	"send_claimed_at" timestamp with time zone,
	"send_attempts" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"last_error_code" text,
	"remind_at" timestamp with time zone,
	"failure_code" text,
	"failed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"sent_provider_message_id" text,
	"sent_provider_thread_id" text,
	"sent_rfc_message_id" text,
	"provider_draft_id" text,
	"provider_ref" jsonb,
	"provider_message_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"provider_version" text,
	"pushed_revision" bigint,
	"pushed_at" timestamp with time zone,
	"save_started_at" timestamp with time zone,
	"save_revision" bigint,
	"edited_revision" bigint DEFAULT 0 NOT NULL,
	"provider_sync" text DEFAULT 'pending' NOT NULL,
	"notice" text,
	"notice_code" text,
	"discarded_at" timestamp with time zone,
	"moved_to_id" text COLLATE "C",
	"created_by" text DEFAULT 'user' NOT NULL,
	"ai_run_id" text,
	"ai_original" jsonb,
	"ical_event" jsonb,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drafts_kind_check" CHECK ("mail"."drafts"."kind" in ('new', 'reply', 'reply_all', 'forward')),
	CONSTRAINT "drafts_created_by_check" CHECK ("mail"."drafts"."created_by" in ('user', 'ai', 'template', 'provider')),
	CONSTRAINT "drafts_state_check" CHECK ("mail"."drafts"."state" in ('editing', 'queued', 'sending', 'sent', 'failed')),
	CONSTRAINT "drafts_provider_sync_check" CHECK ("mail"."drafts"."provider_sync" in ('pending', 'synced', 'local_only')),
	CONSTRAINT "drafts_notice_check" CHECK ("mail"."drafts"."notice" in ('provider_copy', 'deleted_at_provider', 'save_refused')),
	CONSTRAINT "drafts_quote_mode_check" CHECK ("mail"."drafts"."quote_mode" in ('collapsed', 'omitted')),
	CONSTRAINT "drafts_parent_check" CHECK (("mail"."drafts"."parent_mailbox_id" is null) = ("mail"."drafts"."parent_provider_message_id" is null)
        and ("mail"."drafts"."parent_mailbox_id" is null) = ("mail"."drafts"."parent_provider_thread_id" is null)),
	CONSTRAINT "drafts_quote_check" CHECK (("mail"."drafts"."quote_mailbox_id" is null) = ("mail"."drafts"."quote_provider_message_id" is null)
        and ("mail"."drafts"."quote_mailbox_id" is null) = ("mail"."drafts"."quote_provider_thread_id" is null)
        and ("mail"."drafts"."quote_mailbox_id" is null) = ("mail"."drafts"."quote_mode" is null)),
	CONSTRAINT "drafts_queued_check" CHECK ("mail"."drafts"."state" not in ('queued', 'sending') or "mail"."drafts"."send_at" is not null),
	CONSTRAINT "drafts_send_attempts_check" CHECK ("mail"."drafts"."send_attempts" >= 0),
	CONSTRAINT "drafts_moved_to_check" CHECK ("mail"."drafts"."moved_to_id" is null or "mail"."drafts"."discarded_at" is not null),
	CONSTRAINT "drafts_revision_check" CHECK ("mail"."drafts"."revision" >= 0),
	CONSTRAINT "drafts_id_typeid_check" CHECK ("mail"."drafts"."id" ~ '^drf_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_organization_id_typeid_check" CHECK ("mail"."drafts"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_user_id_typeid_check" CHECK ("mail"."drafts"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_mailbox_id_typeid_check" CHECK ("mail"."drafts"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_alias_id_typeid_check" CHECK ("mail"."drafts"."alias_id" ~ '^sas_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_parent_mailbox_id_typeid_check" CHECK ("mail"."drafts"."parent_mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_quote_mailbox_id_typeid_check" CHECK ("mail"."drafts"."quote_mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "drafts_signature_id_typeid_check" CHECK ("mail"."drafts"."signature_id" ~ '^sig_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."label_mirrors" (
	"label_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"provider_label_id" text COLLATE "C",
	"provider_ref" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "label_mirrors_label_id_mailbox_id_pk" PRIMARY KEY("label_id","mailbox_id"),
	CONSTRAINT "label_mirrors_status_check" CHECK ("mail"."label_mirrors"."status" in ('pending', 'active', 'error')),
	CONSTRAINT "label_mirrors_label_id_typeid_check" CHECK ("mail"."label_mirrors"."label_id" ~ '^lbl_[0-9a-z]{26}$'),
	CONSTRAINT "label_mirrors_mailbox_id_typeid_check" CHECK ("mail"."label_mirrors"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "label_mirrors_organization_id_typeid_check" CHECK ("mail"."label_mirrors"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "label_mirrors_provider_label_id_typeid_check" CHECK ("mail"."label_mirrors"."provider_label_id" ~ '^lbl_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."labels" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"mailbox_id" text COLLATE "C",
	"source" text NOT NULL,
	"type" text NOT NULL,
	"system_id" text,
	"is_folder" boolean DEFAULT false NOT NULL,
	"name" text NOT NULL,
	"parent_id" text COLLATE "C",
	"color" text,
	"definition" jsonb,
	"sync_to_provider" boolean DEFAULT false NOT NULL,
	"provider_id" text,
	"uidvalidity" text,
	"total_count" integer DEFAULT 0 NOT NULL,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "labels_mailbox_provider_id_key" UNIQUE("mailbox_id","provider_id"),
	CONSTRAINT "labels_owner_type_check" CHECK ("mail"."labels"."owner_type" in ('mailbox', 'user', 'organization')),
	CONSTRAINT "labels_source_check" CHECK ("mail"."labels"."source" in ('provider', 'app')),
	CONSTRAINT "labels_type_check" CHECK ("mail"."labels"."type" in ('system', 'user')),
	CONSTRAINT "labels_provider_shape_check" CHECK ("mail"."labels"."source" <> 'provider' or ("mail"."labels"."mailbox_id" is not null and "mail"."labels"."provider_id" is not null and "mail"."labels"."owner_type" = 'mailbox')),
	CONSTRAINT "labels_counts_check" CHECK ("mail"."labels"."total_count" >= 0 and "mail"."labels"."unread_count" >= 0),
	CONSTRAINT "labels_revision_check" CHECK ("mail"."labels"."revision" >= 0),
	CONSTRAINT "labels_definition_check" CHECK ("mail"."labels"."source" = 'app' or "mail"."labels"."definition" is null),
	CONSTRAINT "labels_owner_id_check" CHECK (("mail"."labels"."owner_type" = 'mailbox' and "mail"."labels"."owner_id" ~ '^mbx_[0-9a-z]{26}$' and "mail"."labels"."owner_id" = "mail"."labels"."mailbox_id")
        or ("mail"."labels"."owner_type" = 'user' and "mail"."labels"."owner_id" ~ '^usr_[0-9a-z]{26}$')
        or ("mail"."labels"."owner_type" = 'organization' and "mail"."labels"."owner_id" ~ '^org_[0-9a-z]{26}$')),
	CONSTRAINT "labels_id_typeid_check" CHECK ("mail"."labels"."id" ~ '^lbl_[0-9a-z]{26}$'),
	CONSTRAINT "labels_organization_id_typeid_check" CHECK ("mail"."labels"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "labels_mailbox_id_typeid_check" CHECK ("mail"."labels"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "labels_parent_id_typeid_check" CHECK ("mail"."labels"."parent_id" ~ '^lbl_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."mailbox_preferences" (
	"user_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"display_name" text,
	"color" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"include_in_unified" boolean DEFAULT true NOT NULL,
	"notification_policy" jsonb,
	"default_send_as_alias_id" text COLLATE "C",
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_preferences_user_id_mailbox_id_pk" PRIMARY KEY("user_id","mailbox_id"),
	CONSTRAINT "mailbox_preferences_color_check" CHECK ("mail"."mailbox_preferences"."color" ~ '^#[0-9a-fA-F]{6}$'),
	CONSTRAINT "mailbox_preferences_revision_check" CHECK ("mail"."mailbox_preferences"."revision" >= 0),
	CONSTRAINT "mailbox_preferences_user_id_typeid_check" CHECK ("mail"."mailbox_preferences"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "mailbox_preferences_mailbox_id_typeid_check" CHECK ("mail"."mailbox_preferences"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "mailbox_preferences_organization_id_typeid_check" CHECK ("mail"."mailbox_preferences"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "mailbox_preferences_default_send_as_alias_id_typeid_check" CHECK ("mail"."mailbox_preferences"."default_send_as_alias_id" ~ '^sas_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."mailboxes" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_type" text NOT NULL,
	"owner_user_id" text COLLATE "C",
	"provider" text NOT NULL,
	"address" text NOT NULL,
	"provider_account_id" text,
	"account_key" text GENERATED ALWAYS AS (coalesce(provider_account_id, lower(address))) STORED NOT NULL,
	"display_name" text,
	"status" text DEFAULT 'connecting' NOT NULL,
	"services" text[] DEFAULT '{mail}'::text[] NOT NULL,
	"capabilities" jsonb NOT NULL,
	"auth_method" text NOT NULL,
	"credential_broker" text DEFAULT 'self' NOT NULL,
	"oauth_client_id" text,
	"credential_ref" text,
	"provider_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sync_target_since" timestamp with time zone DEFAULT now() - interval '365 days' NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"reconnect_required_since" timestamp with time zone,
	"reconnect_notice_at" timestamp with time zone,
	"purge_notice_at" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailboxes_owner_type_check" CHECK ("mail"."mailboxes"."owner_type" in ('user', 'organization')),
	CONSTRAINT "mailboxes_owner_user_check" CHECK (("mail"."mailboxes"."owner_type" = 'user') = ("mail"."mailboxes"."owner_user_id" is not null)),
	CONSTRAINT "mailboxes_provider_check" CHECK ("mail"."mailboxes"."provider" in ('gmail', 'microsoft', 'imap')),
	CONSTRAINT "mailboxes_status_check" CHECK ("mail"."mailboxes"."status" in ('connecting', 'syncing', 'ready', 'reconnect_required', 'error', 'removing')),
	CONSTRAINT "mailboxes_auth_method_check" CHECK ("mail"."mailboxes"."auth_method" in ('oauth', 'password', 'app_password')),
	CONSTRAINT "mailboxes_revision_check" CHECK ("mail"."mailboxes"."revision" >= 0),
	CONSTRAINT "mailboxes_id_typeid_check" CHECK ("mail"."mailboxes"."id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "mailboxes_organization_id_typeid_check" CHECK ("mail"."mailboxes"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "mailboxes_owner_user_id_typeid_check" CHECK ("mail"."mailboxes"."owner_user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."message_bodies" (
	"message_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"html" text,
	"text" text,
	"content_hash" text NOT NULL,
	"search_subject" text DEFAULT '' NOT NULL,
	"search_from" text DEFAULT '' NOT NULL,
	"search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple'::regconfig, "search_subject"), 'A') || setweight(to_tsvector('simple'::regconfig, "search_from"), 'B') || to_tsvector('simple'::regconfig, left(coalesce("text", ''), 200000))) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_bodies_message_id_typeid_check" CHECK ("mail"."message_bodies"."message_id" ~ '^msg_[0-9a-z]{26}$'),
	CONSTRAINT "message_bodies_organization_id_typeid_check" CHECK ("mail"."message_bodies"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "message_bodies_mailbox_id_typeid_check" CHECK ("mail"."message_bodies"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."message_labels" (
	"message_id" text COLLATE "C" NOT NULL,
	"label_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"uid" bigint,
	"provider_state" text DEFAULT 'synced' NOT NULL,
	"applied_by_command_id" text COLLATE "C",
	"assigned_by" text DEFAULT 'provider' NOT NULL,
	"run_id" text COLLATE "C",
	"confidence" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_labels_message_id_label_id_pk" PRIMARY KEY("message_id","label_id"),
	CONSTRAINT "message_labels_confidence_check" CHECK ("mail"."message_labels"."confidence" is null or ("mail"."message_labels"."confidence" >= 0 and "mail"."message_labels"."confidence" <= 1)),
	CONSTRAINT "message_labels_ai_run_check" CHECK ("mail"."message_labels"."assigned_by" <> 'ai' or "mail"."message_labels"."run_id" is not null),
	CONSTRAINT "message_labels_provider_state_check" CHECK ("mail"."message_labels"."provider_state" in ('synced', 'pending_add', 'pending_remove', 'failed')),
	CONSTRAINT "message_labels_assigned_by_check" CHECK ("mail"."message_labels"."assigned_by" in ('provider', 'user', 'rule', 'ai')),
	CONSTRAINT "message_labels_message_id_typeid_check" CHECK ("mail"."message_labels"."message_id" ~ '^msg_[0-9a-z]{26}$'),
	CONSTRAINT "message_labels_label_id_typeid_check" CHECK ("mail"."message_labels"."label_id" ~ '^lbl_[0-9a-z]{26}$'),
	CONSTRAINT "message_labels_mailbox_id_typeid_check" CHECK ("mail"."message_labels"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "message_labels_applied_by_command_id_typeid_check" CHECK ("mail"."message_labels"."applied_by_command_id" ~ '^cmd_[0-9a-z]{26}$'),
	CONSTRAINT "message_labels_run_id_typeid_check" CHECK ("mail"."message_labels"."run_id" ~ '^run_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."messages" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"thread_id" text COLLATE "C",
	"provider_message_id" text NOT NULL,
	"provider_thread_id" text NOT NULL,
	"rfc_message_id" text,
	"in_reply_to" text,
	"references" text[] DEFAULT '{}'::text[] NOT NULL,
	"addresses" jsonb NOT NULL,
	"search_from" text DEFAULT '' NOT NULL,
	"search_to" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"internal_date" timestamp with time zone NOT NULL,
	"unread" boolean DEFAULT false NOT NULL,
	"starred" boolean DEFAULT false NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"unread_provider_state" text DEFAULT 'synced' NOT NULL,
	"unread_applied_by_command_id" text COLLATE "C",
	"starred_provider_state" text DEFAULT 'synced' NOT NULL,
	"starred_applied_by_command_id" text COLLATE "C",
	"list_id" text,
	"unsubscribe" jsonb,
	"from_authenticated" boolean,
	"calendar_method" text,
	"has_attachments" boolean DEFAULT false NOT NULL,
	"size" integer,
	"provider_version" text,
	"outside_window" boolean DEFAULT false NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "messages_mailbox_provider_message_key" UNIQUE("mailbox_id","provider_message_id"),
	CONSTRAINT "messages_unread_state_check" CHECK ("mail"."messages"."unread_provider_state" in ('synced', 'pending', 'failed')),
	CONSTRAINT "messages_starred_state_check" CHECK ("mail"."messages"."starred_provider_state" in ('synced', 'pending', 'failed')),
	CONSTRAINT "messages_revision_check" CHECK ("mail"."messages"."revision" >= 0),
	CONSTRAINT "messages_calendar_method_check" CHECK ("mail"."messages"."calendar_method" in ('REQUEST', 'CANCEL', 'REPLY', 'COUNTER', 'PUBLISH')),
	CONSTRAINT "messages_id_typeid_check" CHECK ("mail"."messages"."id" ~ '^msg_[0-9a-z]{26}$'),
	CONSTRAINT "messages_organization_id_typeid_check" CHECK ("mail"."messages"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "messages_mailbox_id_typeid_check" CHECK ("mail"."messages"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "messages_thread_id_typeid_check" CHECK ("mail"."messages"."thread_id" ~ '^thr_[0-9a-z]{26}$'),
	CONSTRAINT "messages_unread_applied_by_command_id_typeid_check" CHECK ("mail"."messages"."unread_applied_by_command_id" ~ '^cmd_[0-9a-z]{26}$'),
	CONSTRAINT "messages_starred_applied_by_command_id_typeid_check" CHECK ("mail"."messages"."starred_applied_by_command_id" ~ '^cmd_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."provider_subscriptions" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"resource" text NOT NULL,
	"kind" text NOT NULL,
	"target" text DEFAULT '' NOT NULL,
	"external_id" text,
	"provider_resource_id" text,
	"secret_hash" text,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"last_sequence" numeric(30, 0),
	"last_notified_at" timestamp with time zone,
	"error_code" text,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_subscriptions_key" UNIQUE("mailbox_id","resource","target"),
	CONSTRAINT "provider_subscriptions_resource_check" CHECK ("mail"."provider_subscriptions"."resource" in ('mail', 'calendar')),
	CONSTRAINT "provider_subscriptions_kind_check" CHECK ("mail"."provider_subscriptions"."kind" in ('gmail_watch', 'graph', 'google_channel')),
	CONSTRAINT "provider_subscriptions_status_check" CHECK ("mail"."provider_subscriptions"."status" in ('active', 'failed', 'lapsed')),
	CONSTRAINT "provider_subscriptions_active_check" CHECK ("mail"."provider_subscriptions"."status" <> 'active' or ("mail"."provider_subscriptions"."external_id" is not null and "mail"."provider_subscriptions"."expires_at" is not null)),
	CONSTRAINT "provider_subscriptions_failure_count_check" CHECK ("mail"."provider_subscriptions"."failure_count" >= 0),
	CONSTRAINT "provider_subscriptions_id_typeid_check" CHECK ("mail"."provider_subscriptions"."id" ~ '^psb_[0-9a-z]{26}$'),
	CONSTRAINT "provider_subscriptions_organization_id_typeid_check" CHECK ("mail"."provider_subscriptions"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "provider_subscriptions_mailbox_id_typeid_check" CHECK ("mail"."provider_subscriptions"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."push_validations" (
	"id" text PRIMARY KEY NOT NULL,
	"echoes" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "push_validations_echoes_check" CHECK ("mail"."push_validations"."echoes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "mail"."send_as_aliases" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"address" text NOT NULL,
	"display_name" text,
	"reply_to" text,
	"signature_html" text,
	"is_primary" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"source" text DEFAULT 'provider' NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"default_signature_id" text COLLATE "C",
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "send_as_aliases_mailbox_address_key" UNIQUE("mailbox_id","address"),
	CONSTRAINT "send_as_aliases_source_check" CHECK ("mail"."send_as_aliases"."source" in ('provider', 'user')),
	CONSTRAINT "send_as_aliases_revision_check" CHECK ("mail"."send_as_aliases"."revision" >= 0),
	CONSTRAINT "send_as_aliases_id_typeid_check" CHECK ("mail"."send_as_aliases"."id" ~ '^sas_[0-9a-z]{26}$'),
	CONSTRAINT "send_as_aliases_organization_id_typeid_check" CHECK ("mail"."send_as_aliases"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "send_as_aliases_mailbox_id_typeid_check" CHECK ("mail"."send_as_aliases"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "send_as_aliases_default_signature_id_typeid_check" CHECK ("mail"."send_as_aliases"."default_signature_id" ~ '^sig_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."sender_preferences" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"match_type" text NOT NULL,
	"match_value" text NOT NULL,
	"screener" text,
	"priority" text,
	"remote_images" text,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sender_preferences_match_key" UNIQUE("organization_id","user_id","match_type","match_value"),
	CONSTRAINT "sender_preferences_match_type_check" CHECK ("mail"."sender_preferences"."match_type" in ('address', 'domain')),
	CONSTRAINT "sender_preferences_match_value_check" CHECK ("mail"."sender_preferences"."match_value" = lower("mail"."sender_preferences"."match_value")),
	CONSTRAINT "sender_preferences_screener_check" CHECK ("mail"."sender_preferences"."screener" in ('allow', 'block')),
	CONSTRAINT "sender_preferences_priority_check" CHECK ("mail"."sender_preferences"."priority" in ('vip', 'normal', 'low')),
	CONSTRAINT "sender_preferences_remote_images_check" CHECK ("mail"."sender_preferences"."remote_images" in ('allow', 'block')),
	CONSTRAINT "sender_preferences_revision_check" CHECK ("mail"."sender_preferences"."revision" >= 0),
	CONSTRAINT "sender_preferences_id_typeid_check" CHECK ("mail"."sender_preferences"."id" ~ '^spr_[0-9a-z]{26}$'),
	CONSTRAINT "sender_preferences_organization_id_typeid_check" CHECK ("mail"."sender_preferences"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "sender_preferences_user_id_typeid_check" CHECK ("mail"."sender_preferences"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."signatures" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"name" text NOT NULL,
	"source" text DEFAULT 'user' NOT NULL,
	"alias_id" text COLLATE "C",
	"doc" jsonb,
	"html" text DEFAULT '' NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signatures_source_check" CHECK ("mail"."signatures"."source" in ('user', 'provider')),
	CONSTRAINT "signatures_alias_source_check" CHECK (("mail"."signatures"."source" = 'provider') = ("mail"."signatures"."alias_id" is not null)),
	CONSTRAINT "signatures_revision_check" CHECK ("mail"."signatures"."revision" >= 0),
	CONSTRAINT "signatures_id_typeid_check" CHECK ("mail"."signatures"."id" ~ '^sig_[0-9a-z]{26}$'),
	CONSTRAINT "signatures_organization_id_typeid_check" CHECK ("mail"."signatures"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "signatures_user_id_typeid_check" CHECK ("mail"."signatures"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "signatures_alias_id_typeid_check" CHECK ("mail"."signatures"."alias_id" ~ '^sas_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."sync_states" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"resource" text NOT NULL,
	"folder_id" text COLLATE "C",
	"cursor" text,
	"uidvalidity" text,
	"uidnext" bigint,
	"highest_modseq" numeric(20, 0),
	"metadata_since" timestamp with time zone,
	"bodies_since" timestamp with time zone,
	"metadata_complete" boolean DEFAULT false NOT NULL,
	"bodies_complete" boolean DEFAULT false NOT NULL,
	"backfill_state" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"last_synced_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_states_key" UNIQUE NULLS NOT DISTINCT("mailbox_id","resource","folder_id"),
	CONSTRAINT "sync_states_resource_check" CHECK ("mail"."sync_states"."resource" in ('mail', 'calendar')),
	CONSTRAINT "sync_states_status_check" CHECK ("mail"."sync_states"."status" in ('pending', 'backfilling', 'incremental', 'reconciling', 'paused', 'error')),
	CONSTRAINT "sync_states_failure_count_check" CHECK ("mail"."sync_states"."failure_count" >= 0),
	CONSTRAINT "sync_states_id_typeid_check" CHECK ("mail"."sync_states"."id" ~ '^syn_[0-9a-z]{26}$'),
	CONSTRAINT "sync_states_organization_id_typeid_check" CHECK ("mail"."sync_states"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "sync_states_mailbox_id_typeid_check" CHECK ("mail"."sync_states"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "sync_states_folder_id_typeid_check" CHECK ("mail"."sync_states"."folder_id" ~ '^lbl_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."templates" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"name" text NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"doc" jsonb,
	"html" text DEFAULT '' NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "templates_visibility_check" CHECK ("mail"."templates"."visibility" in ('private', 'organization')),
	CONSTRAINT "templates_revision_check" CHECK ("mail"."templates"."revision" >= 0),
	CONSTRAINT "templates_id_typeid_check" CHECK ("mail"."templates"."id" ~ '^tpl_[0-9a-z]{26}$'),
	CONSTRAINT "templates_organization_id_typeid_check" CHECK ("mail"."templates"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "templates_user_id_typeid_check" CHECK ("mail"."templates"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."thread_labels" (
	"thread_id" text COLLATE "C" NOT NULL,
	"label_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"system_id" text,
	"last_message_at" timestamp with time zone NOT NULL,
	"woke_at" timestamp with time zone,
	"sort_at" timestamp with time zone GENERATED ALWAYS AS (greatest(last_message_at, woke_at)) STORED NOT NULL,
	"unread" boolean NOT NULL,
	CONSTRAINT "thread_labels_thread_id_label_id_pk" PRIMARY KEY("thread_id","label_id"),
	CONSTRAINT "thread_labels_thread_id_typeid_check" CHECK ("mail"."thread_labels"."thread_id" ~ '^thr_[0-9a-z]{26}$'),
	CONSTRAINT "thread_labels_label_id_typeid_check" CHECK ("mail"."thread_labels"."label_id" ~ '^lbl_[0-9a-z]{26}$'),
	CONSTRAINT "thread_labels_organization_id_typeid_check" CHECK ("mail"."thread_labels"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "thread_labels_mailbox_id_typeid_check" CHECK ("mail"."thread_labels"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."thread_states" (
	"user_id" text COLLATE "C" NOT NULL,
	"thread_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"snoozed_until" timestamp with time zone,
	"woke_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"screen" text,
	"held_since" timestamp with time zone,
	"remind_at" timestamp with time zone,
	"remind_if_no_reply" boolean DEFAULT true NOT NULL,
	"remind_after_message_id" text COLLATE "C",
	"remind_set_by" text DEFAULT 'user' NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_states_user_id_thread_id_pk" PRIMARY KEY("user_id","thread_id"),
	CONSTRAINT "thread_states_screen_check" CHECK ("mail"."thread_states"."screen" in ('pending', 'blocked')),
	CONSTRAINT "thread_states_remind_set_by_check" CHECK ("mail"."thread_states"."remind_set_by" in ('user', 'ai')),
	CONSTRAINT "thread_states_revision_check" CHECK ("mail"."thread_states"."revision" >= 0),
	CONSTRAINT "thread_states_user_id_typeid_check" CHECK ("mail"."thread_states"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "thread_states_thread_id_typeid_check" CHECK ("mail"."thread_states"."thread_id" ~ '^thr_[0-9a-z]{26}$'),
	CONSTRAINT "thread_states_organization_id_typeid_check" CHECK ("mail"."thread_states"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "thread_states_mailbox_id_typeid_check" CHECK ("mail"."thread_states"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "thread_states_remind_after_message_id_typeid_check" CHECK ("mail"."thread_states"."remind_after_message_id" ~ '^msg_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."threads" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"provider_thread_id" text NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"participants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"last_message_at" timestamp with time zone NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"starred" boolean DEFAULT false NOT NULL,
	"has_attachments" boolean DEFAULT false NOT NULL,
	"label_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"in_all" boolean DEFAULT true NOT NULL,
	"last_sender_authenticated" boolean DEFAULT false NOT NULL,
	"woke_at" timestamp with time zone,
	"sort_at" timestamp with time zone GENERATED ALWAYS AS (greatest(last_message_at, woke_at)) STORED NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "threads_mailbox_provider_thread_key" UNIQUE("mailbox_id","provider_thread_id"),
	CONSTRAINT "threads_counts_check" CHECK ("mail"."threads"."message_count" >= 0 and "mail"."threads"."unread_count" >= 0),
	CONSTRAINT "threads_revision_check" CHECK ("mail"."threads"."revision" >= 0),
	CONSTRAINT "threads_id_typeid_check" CHECK ("mail"."threads"."id" ~ '^thr_[0-9a-z]{26}$'),
	CONSTRAINT "threads_organization_id_typeid_check" CHECK ("mail"."threads"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "threads_mailbox_id_typeid_check" CHECK ("mail"."threads"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."triage_effects" (
	"command_id" text COLLATE "C" NOT NULL,
	"undo_group_id" text COLLATE "C",
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"thread_id" text COLLATE "C" NOT NULL,
	"message_id" text COLLATE "C",
	"attribute" text NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "triage_effects_key" UNIQUE NULLS NOT DISTINCT("command_id","thread_id","attribute","message_id"),
	CONSTRAINT "triage_effects_attribute_check" CHECK (attribute ~ '^(unread|starred|folder|snooze|done|screen|label:lbl_[0-9a-z]{26})$'),
	CONSTRAINT "triage_effects_command_id_typeid_check" CHECK ("mail"."triage_effects"."command_id" ~ '^cmd_[0-9a-z]{26}$'),
	CONSTRAINT "triage_effects_undo_group_id_typeid_check" CHECK ("mail"."triage_effects"."undo_group_id" ~ '^udg_[0-9a-z]{26}$'),
	CONSTRAINT "triage_effects_organization_id_typeid_check" CHECK ("mail"."triage_effects"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "triage_effects_user_id_typeid_check" CHECK ("mail"."triage_effects"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "triage_effects_mailbox_id_typeid_check" CHECK ("mail"."triage_effects"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "triage_effects_thread_id_typeid_check" CHECK ("mail"."triage_effects"."thread_id" ~ '^thr_[0-9a-z]{26}$'),
	CONSTRAINT "triage_effects_message_id_typeid_check" CHECK ("mail"."triage_effects"."message_id" ~ '^msg_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."unsubscribes" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"message_id" text COLLATE "C",
	"list_id" text,
	"method" text NOT NULL,
	"host" text,
	"status" text NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unsubscribes_method_check" CHECK ("mail"."unsubscribes"."method" in ('one_click', 'browser', 'mailto')),
	CONSTRAINT "unsubscribes_status_check" CHECK ("mail"."unsubscribes"."status" in ('requested', 'confirmed', 'failed', 'unknown')),
	CONSTRAINT "unsubscribes_id_typeid_check" CHECK ("mail"."unsubscribes"."id" ~ '^uns_[0-9a-z]{26}$'),
	CONSTRAINT "unsubscribes_organization_id_typeid_check" CHECK ("mail"."unsubscribes"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "unsubscribes_user_id_typeid_check" CHECK ("mail"."unsubscribes"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "unsubscribes_mailbox_id_typeid_check" CHECK ("mail"."unsubscribes"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "unsubscribes_message_id_typeid_check" CHECK ("mail"."unsubscribes"."message_id" ~ '^msg_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."views" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"name" text NOT NULL,
	"icon" text,
	"color" text,
	"query" jsonb NOT NULL,
	"group_by" text DEFAULT 'none' NOT NULL,
	"preset_key" text,
	"mailbox_ids" text[],
	"hidden" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "views_group_by_check" CHECK ("mail"."views"."group_by" in ('none', 'sender', 'domain', 'date')),
	CONSTRAINT "views_color_check" CHECK ("mail"."views"."color" ~ '^#[0-9a-fA-F]{6}$'),
	CONSTRAINT "views_revision_check" CHECK ("mail"."views"."revision" >= 0),
	CONSTRAINT "views_id_typeid_check" CHECK ("mail"."views"."id" ~ '^vw_[0-9a-z]{26}$'),
	CONSTRAINT "views_organization_id_typeid_check" CHECK ("mail"."views"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "views_user_id_typeid_check" CHECK ("mail"."views"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."writeback_ops" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"seq" bigint NOT NULL,
	"command_id" text COLLATE "C",
	"command_at" timestamp with time zone NOT NULL,
	"message_id" text COLLATE "C" NOT NULL,
	"kind" text NOT NULL,
	"attribute" text NOT NULL,
	"value" boolean,
	"label_id" text COLLATE "C",
	"from_label_id" text COLLATE "C",
	"pin_uidvalidity" text,
	"pin_uid" bigint,
	"pin_rfc_message_id" text,
	"bound_uidvalidity" text,
	"bound_uidnext" bigint,
	"state" text DEFAULT 'queued' NOT NULL,
	"lease_token" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "writeback_ops_mailbox_seq_key" UNIQUE("mailbox_id","seq"),
	CONSTRAINT "writeback_ops_kind_check" CHECK ("mail"."writeback_ops"."kind" in ('set_flag', 'add_label', 'remove_label', 'move', 'trash', 'untrash', 'settle')),
	CONSTRAINT "writeback_ops_state_check" CHECK ("mail"."writeback_ops"."state" in ('queued', 'in_flight')),
	CONSTRAINT "writeback_ops_attribute_check" CHECK ("mail"."writeback_ops"."attribute" ~ '^(unread|starred|folder|label:lbl_[0-9a-z]{26})$'),
	CONSTRAINT "writeback_ops_attempts_check" CHECK ("mail"."writeback_ops"."attempts" >= 0),
	CONSTRAINT "writeback_ops_id_typeid_check" CHECK ("mail"."writeback_ops"."id" ~ '^wbo_[0-9a-z]{26}$'),
	CONSTRAINT "writeback_ops_organization_id_typeid_check" CHECK ("mail"."writeback_ops"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "writeback_ops_mailbox_id_typeid_check" CHECK ("mail"."writeback_ops"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "writeback_ops_command_id_typeid_check" CHECK ("mail"."writeback_ops"."command_id" ~ '^cmd_[0-9a-z]{26}$'),
	CONSTRAINT "writeback_ops_message_id_typeid_check" CHECK ("mail"."writeback_ops"."message_id" ~ '^msg_[0-9a-z]{26}$'),
	CONSTRAINT "writeback_ops_label_id_typeid_check" CHECK ("mail"."writeback_ops"."label_id" ~ '^lbl_[0-9a-z]{26}$'),
	CONSTRAINT "writeback_ops_from_label_id_typeid_check" CHECK ("mail"."writeback_ops"."from_label_id" ~ '^lbl_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."oauth_clients" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_user_id" text COLLATE "C" NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_ref" text COLLATE "C",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_clients_owner_client_key" UNIQUE("organization_id","owner_user_id","provider","client_id"),
	CONSTRAINT "oauth_clients_provider_check" CHECK ("mail"."oauth_clients"."provider" in ('gmail', 'microsoft')),
	CONSTRAINT "oauth_clients_kind_check" CHECK ("mail"."oauth_clients"."kind" in ('desktop', 'web')),
	CONSTRAINT "oauth_clients_id_typeid_check" CHECK ("mail"."oauth_clients"."id" ~ '^oac_[0-9a-z]{26}$'),
	CONSTRAINT "oauth_clients_organization_id_typeid_check" CHECK ("mail"."oauth_clients"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "oauth_clients_owner_user_id_typeid_check" CHECK ("mail"."oauth_clients"."owner_user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "oauth_clients_client_secret_ref_typeid_check" CHECK ("mail"."oauth_clients"."client_secret_ref" ~ '^sec_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "mail"."oauth_flows" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"provider" text NOT NULL,
	"oauth_client_id" text NOT NULL,
	"client_kind" text NOT NULL,
	"state_hash" text NOT NULL,
	"code_verifier" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"return_to" text DEFAULT 'app' NOT NULL,
	"mailbox_id" text COLLATE "C",
	"expected_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "oauth_flows_state_hash_key" UNIQUE("state_hash"),
	CONSTRAINT "oauth_flows_provider_check" CHECK ("mail"."oauth_flows"."provider" in ('gmail', 'microsoft')),
	CONSTRAINT "oauth_flows_client_kind_check" CHECK ("mail"."oauth_flows"."client_kind" in ('desktop', 'web')),
	CONSTRAINT "oauth_flows_return_to_check" CHECK ("mail"."oauth_flows"."return_to" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "oauth_flows_id_typeid_check" CHECK ("mail"."oauth_flows"."id" ~ '^oaf_[0-9a-z]{26}$'),
	CONSTRAINT "oauth_flows_organization_id_typeid_check" CHECK ("mail"."oauth_flows"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "oauth_flows_user_id_typeid_check" CHECK ("mail"."oauth_flows"."user_id" ~ '^usr_[0-9a-z]{26}$')
);
--> statement-breakpoint
ALTER TABLE "mail"."app_label_assignments" ADD CONSTRAINT "app_label_assignments_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."app_label_assignments" ADD CONSTRAINT "app_label_assignments_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."attachments" ADD CONSTRAINT "attachments_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."avatar_mailbox_state" ADD CONSTRAINT "avatar_mailbox_state_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."avatar_photo_index" ADD CONSTRAINT "avatar_photo_index_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."draft_attachments" ADD CONSTRAINT "draft_attachments_draft_id_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "mail"."drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."drafts" ADD CONSTRAINT "drafts_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."drafts" ADD CONSTRAINT "drafts_alias_id_send_as_aliases_id_fk" FOREIGN KEY ("alias_id") REFERENCES "mail"."send_as_aliases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."drafts" ADD CONSTRAINT "drafts_signature_id_signatures_id_fk" FOREIGN KEY ("signature_id") REFERENCES "mail"."signatures"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."drafts" ADD CONSTRAINT "drafts_moved_to_id_drafts_id_fk" FOREIGN KEY ("moved_to_id") REFERENCES "mail"."drafts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."label_mirrors" ADD CONSTRAINT "label_mirrors_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."label_mirrors" ADD CONSTRAINT "label_mirrors_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."label_mirrors" ADD CONSTRAINT "label_mirrors_provider_label_id_labels_id_fk" FOREIGN KEY ("provider_label_id") REFERENCES "mail"."labels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."labels" ADD CONSTRAINT "labels_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."labels" ADD CONSTRAINT "labels_parent_id_labels_id_fk" FOREIGN KEY ("parent_id") REFERENCES "mail"."labels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."mailbox_preferences" ADD CONSTRAINT "mailbox_preferences_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."message_bodies" ADD CONSTRAINT "message_bodies_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."message_labels" ADD CONSTRAINT "message_labels_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."message_labels" ADD CONSTRAINT "message_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."message_labels" ADD CONSTRAINT "message_labels_applied_by_command_id_commands_id_fk" FOREIGN KEY ("applied_by_command_id") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."messages" ADD CONSTRAINT "messages_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."messages" ADD CONSTRAINT "messages_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "mail"."threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."messages" ADD CONSTRAINT "messages_unread_applied_by_command_id_commands_id_fk" FOREIGN KEY ("unread_applied_by_command_id") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."messages" ADD CONSTRAINT "messages_starred_applied_by_command_id_commands_id_fk" FOREIGN KEY ("starred_applied_by_command_id") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."provider_subscriptions" ADD CONSTRAINT "provider_subscriptions_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."send_as_aliases" ADD CONSTRAINT "send_as_aliases_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."send_as_aliases" ADD CONSTRAINT "send_as_aliases_default_signature_id_signatures_id_fk" FOREIGN KEY ("default_signature_id") REFERENCES "mail"."signatures"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."signatures" ADD CONSTRAINT "signatures_alias_id_send_as_aliases_id_fk" FOREIGN KEY ("alias_id") REFERENCES "mail"."send_as_aliases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."sync_states" ADD CONSTRAINT "sync_states_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."sync_states" ADD CONSTRAINT "sync_states_folder_id_labels_id_fk" FOREIGN KEY ("folder_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."thread_labels" ADD CONSTRAINT "thread_labels_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "mail"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."thread_labels" ADD CONSTRAINT "thread_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."thread_states" ADD CONSTRAINT "thread_states_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "mail"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."thread_states" ADD CONSTRAINT "thread_states_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."thread_states" ADD CONSTRAINT "thread_states_remind_after_message_id_messages_id_fk" FOREIGN KEY ("remind_after_message_id") REFERENCES "mail"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."threads" ADD CONSTRAINT "threads_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."triage_effects" ADD CONSTRAINT "triage_effects_command_id_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."commands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."triage_effects" ADD CONSTRAINT "triage_effects_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."triage_effects" ADD CONSTRAINT "triage_effects_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "mail"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."triage_effects" ADD CONSTRAINT "triage_effects_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."unsubscribes" ADD CONSTRAINT "unsubscribes_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."unsubscribes" ADD CONSTRAINT "unsubscribes_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."writeback_ops" ADD CONSTRAINT "writeback_ops_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."writeback_ops" ADD CONSTRAINT "writeback_ops_command_id_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."writeback_ops" ADD CONSTRAINT "writeback_ops_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."writeback_ops" ADD CONSTRAINT "writeback_ops_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."writeback_ops" ADD CONSTRAINT "writeback_ops_from_label_id_labels_id_fk" FOREIGN KEY ("from_label_id") REFERENCES "mail"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."oauth_flows" ADD CONSTRAINT "oauth_flows_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_label_assignments_mailbox_idx" ON "mail"."app_label_assignments" USING btree ("organization_id","mailbox_id","provider_message_id");--> statement-breakpoint
CREATE INDEX "attachments_message_content_id_idx" ON "mail"."attachments" USING btree ("message_id","content_id") WHERE "mail"."attachments"."content_id" is not null;--> statement-breakpoint
CREATE INDEX "avatar_addresses_due_idx" ON "mail"."avatar_addresses" USING btree ("organization_id","next_check_at");--> statement-breakpoint
CREATE INDEX "avatar_addresses_visible_idx" ON "mail"."avatar_addresses" USING btree ("organization_id","user_id","id") WHERE "mail"."avatar_addresses"."visible";--> statement-breakpoint
CREATE INDEX "avatar_addresses_photo_mailbox_idx" ON "mail"."avatar_addresses" USING btree ("organization_id","photo_mailbox_id") WHERE "mail"."avatar_addresses"."photo_mailbox_id" is not null;--> statement-breakpoint
CREATE INDEX "avatar_addresses_seen_idx" ON "mail"."avatar_addresses" USING btree ("organization_id","user_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "avatar_addresses_blob_idx" ON "mail"."avatar_addresses" USING btree ("organization_id","blob_id") WHERE "mail"."avatar_addresses"."blob_id" is not null;--> statement-breakpoint
CREATE INDEX "avatar_photo_index_user_idx" ON "mail"."avatar_photo_index" USING btree ("organization_id","user_id","address");--> statement-breakpoint
CREATE INDEX "avatar_photo_index_entry_idx" ON "mail"."avatar_photo_index" USING btree ("mailbox_id","entry_id");--> statement-breakpoint
CREATE INDEX "draft_attachments_blob_idx" ON "mail"."draft_attachments" USING btree ("organization_id","blob_id");--> statement-breakpoint
CREATE INDEX "drafts_user_idx" ON "mail"."drafts" USING btree ("organization_id","user_id","id");--> statement-breakpoint
CREATE INDEX "drafts_due_idx" ON "mail"."drafts" USING btree ("mailbox_id","send_at") WHERE "mail"."drafts"."state" in ('queued', 'sending');--> statement-breakpoint
CREATE INDEX "drafts_push_idx" ON "mail"."drafts" USING btree ("mailbox_id") WHERE "mail"."drafts"."provider_sync" = 'pending' or "mail"."drafts"."discarded_at" is not null;--> statement-breakpoint
CREATE INDEX "drafts_parent_thread_idx" ON "mail"."drafts" USING btree ("mailbox_id","parent_provider_thread_id") WHERE "mail"."drafts"."parent_provider_thread_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "drafts_provider_draft_idx" ON "mail"."drafts" USING btree ("mailbox_id","provider_draft_id") WHERE "mail"."drafts"."provider_draft_id" is not null;--> statement-breakpoint
CREATE INDEX "drafts_provider_message_ids_idx" ON "mail"."drafts" USING gin ("provider_message_ids");--> statement-breakpoint
CREATE INDEX "drafts_moved_to_idx" ON "mail"."drafts" USING btree ("moved_to_id") WHERE "mail"."drafts"."moved_to_id" is not null;--> statement-breakpoint
CREATE INDEX "drafts_rfc_message_idx" ON "mail"."drafts" USING btree ("mailbox_id","rfc_message_id");--> statement-breakpoint
CREATE INDEX "drafts_sent_rfc_message_idx" ON "mail"."drafts" USING btree ("mailbox_id","sent_rfc_message_id") WHERE "mail"."drafts"."sent_rfc_message_id" is not null;--> statement-breakpoint
CREATE INDEX "labels_owner_idx" ON "mail"."labels" USING btree ("organization_id","owner_type","owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "labels_mailbox_system_idx" ON "mail"."labels" USING btree ("mailbox_id","system_id") WHERE "mail"."labels"."system_id" is not null;--> statement-breakpoint
CREATE INDEX "mailbox_preferences_mailbox_idx" ON "mail"."mailbox_preferences" USING btree ("mailbox_id");--> statement-breakpoint
CREATE INDEX "mailboxes_owner_user_idx" ON "mail"."mailboxes" USING btree ("organization_id","owner_user_id");--> statement-breakpoint
CREATE INDEX "mailboxes_account_key_idx" ON "mail"."mailboxes" USING btree ("owner_user_id","provider","account_key");--> statement-breakpoint
CREATE INDEX "mailboxes_reconnect_required_idx" ON "mail"."mailboxes" USING btree ("reconnect_required_since") WHERE "mail"."mailboxes"."status" = 'reconnect_required';--> statement-breakpoint
CREATE INDEX "message_bodies_search_idx" ON "mail"."message_bodies" USING gin ("search_vector") WITH (fastupdate=true,gin_pending_list_limit=64);--> statement-breakpoint
CREATE INDEX "message_labels_label_idx" ON "mail"."message_labels" USING btree ("label_id","message_id");--> statement-breakpoint
CREATE INDEX "message_labels_label_uid_idx" ON "mail"."message_labels" USING btree ("label_id","uid") WHERE "mail"."message_labels"."uid" is not null;--> statement-breakpoint
CREATE INDEX "messages_thread_idx" ON "mail"."messages" USING btree ("thread_id","internal_date");--> statement-breakpoint
CREATE INDEX "messages_mailbox_date_idx" ON "mail"."messages" USING btree ("mailbox_id","internal_date" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."messages"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "messages_mailbox_rfc_idx" ON "mail"."messages" USING btree ("mailbox_id","rfc_message_id");--> statement-breakpoint
CREATE INDEX "messages_from_email_idx" ON "mail"."messages" USING btree ("organization_id",lower("addresses" -> 'from' ->> 'email'),"internal_date") WHERE "mail"."messages"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "provider_subscriptions_external_idx" ON "mail"."provider_subscriptions" USING btree ("kind","external_id");--> statement-breakpoint
CREATE INDEX "provider_subscriptions_organization_idx" ON "mail"."provider_subscriptions" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "push_validations_expires_idx" ON "mail"."push_validations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "send_as_aliases_organization_idx" ON "mail"."send_as_aliases" USING btree ("organization_id","mailbox_id");--> statement-breakpoint
CREATE INDEX "signatures_user_idx" ON "mail"."signatures" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "signatures_alias_idx" ON "mail"."signatures" USING btree ("alias_id") WHERE "mail"."signatures"."alias_id" is not null;--> statement-breakpoint
CREATE INDEX "templates_user_idx" ON "mail"."templates" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "templates_shared_idx" ON "mail"."templates" USING btree ("organization_id") WHERE "mail"."templates"."visibility" = 'organization';--> statement-breakpoint
CREATE INDEX "thread_labels_label_sort_idx" ON "mail"."thread_labels" USING btree ("label_id","sort_at" DESC NULLS FIRST,"thread_id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "thread_labels_label_unread_sort_idx" ON "mail"."thread_labels" USING btree ("label_id","sort_at" DESC NULLS FIRST,"thread_id" DESC NULLS FIRST) WHERE "mail"."thread_labels"."unread";--> statement-breakpoint
CREATE INDEX "thread_labels_org_system_sort_idx" ON "mail"."thread_labels" USING btree ("organization_id","system_id","sort_at" DESC NULLS FIRST,"thread_id" DESC NULLS FIRST) WHERE "mail"."thread_labels"."system_id" is not null;--> statement-breakpoint
CREATE INDEX "thread_states_snoozed_idx" ON "mail"."thread_states" USING btree ("organization_id","snoozed_until") WHERE "mail"."thread_states"."snoozed_until" is not null;--> statement-breakpoint
CREATE INDEX "thread_states_hidden_idx" ON "mail"."thread_states" USING btree ("user_id","thread_id") WHERE "mail"."thread_states"."snoozed_until" is not null or "mail"."thread_states"."screen" is not null;--> statement-breakpoint
CREATE INDEX "thread_states_held_idx" ON "mail"."thread_states" USING btree ("user_id","held_since") WHERE "mail"."thread_states"."held_since" is not null;--> statement-breakpoint
CREATE INDEX "thread_states_remind_idx" ON "mail"."thread_states" USING btree ("organization_id","remind_at") WHERE "mail"."thread_states"."remind_at" is not null;--> statement-breakpoint
CREATE INDEX "thread_states_thread_idx" ON "mail"."thread_states" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "threads_mailbox_all_sort_idx" ON "mail"."threads" USING btree ("mailbox_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all";--> statement-breakpoint
CREATE INDEX "threads_org_all_sort_idx" ON "mail"."threads" USING btree ("organization_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all";--> statement-breakpoint
CREATE INDEX "threads_mailbox_starred_sort_idx" ON "mail"."threads" USING btree ("mailbox_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all" and "mail"."threads"."starred";--> statement-breakpoint
CREATE INDEX "threads_org_starred_sort_idx" ON "mail"."threads" USING btree ("organization_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all" and "mail"."threads"."starred";--> statement-breakpoint
CREATE INDEX "threads_mailbox_unread_sort_idx" ON "mail"."threads" USING btree ("mailbox_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all" and "mail"."threads"."unread_count" > 0;--> statement-breakpoint
CREATE INDEX "threads_org_unread_sort_idx" ON "mail"."threads" USING btree ("organization_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all" and "mail"."threads"."unread_count" > 0;--> statement-breakpoint
CREATE INDEX "threads_mailbox_attachments_sort_idx" ON "mail"."threads" USING btree ("mailbox_id","sort_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "mail"."threads"."in_all" and "mail"."threads"."has_attachments";--> statement-breakpoint
CREATE INDEX "triage_effects_undo_group_idx" ON "mail"."triage_effects" USING btree ("undo_group_id") WHERE "mail"."triage_effects"."undo_group_id" is not null;--> statement-breakpoint
CREATE INDEX "triage_effects_message_idx" ON "mail"."triage_effects" USING btree ("message_id","attribute");--> statement-breakpoint
CREATE INDEX "triage_effects_created_idx" ON "mail"."triage_effects" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "unsubscribes_user_list_idx" ON "mail"."unsubscribes" USING btree ("user_id","list_id");--> statement-breakpoint
CREATE UNIQUE INDEX "views_user_preset_idx" ON "mail"."views" USING btree ("user_id","preset_key",coalesce("mailbox_ids"[1], '')) WHERE "mail"."views"."preset_key" is not null;--> statement-breakpoint
CREATE INDEX "views_user_idx" ON "mail"."views" USING btree ("organization_id","user_id","position");--> statement-breakpoint
CREATE INDEX "views_user_organization_idx" ON "mail"."views" USING btree ("user_id","organization_id");--> statement-breakpoint
CREATE INDEX "views_mailbox_ids_idx" ON "mail"."views" USING gin ("mailbox_ids");--> statement-breakpoint
CREATE INDEX "writeback_ops_due_idx" ON "mail"."writeback_ops" USING btree ("mailbox_id","due_at","seq") WHERE "mail"."writeback_ops"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "writeback_ops_message_attribute_idx" ON "mail"."writeback_ops" USING btree ("message_id","attribute");--> statement-breakpoint
CREATE INDEX "writeback_ops_command_idx" ON "mail"."writeback_ops" USING btree ("command_id");--> statement-breakpoint
CREATE INDEX "oauth_flows_expires_idx" ON "mail"."oauth_flows" USING btree ("expires_at");--> statement-breakpoint
-- Written by hand (drizzle-kit does not generate functions or triggers): a `privacy` settings
-- write makes the workspace's queued avatar job due now, so a switch takes effect at once (the job
-- keeps one queued successor per workspace).
CREATE FUNCTION "mail"."avatars_privacy_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "public"."jobs" SET "run_at" = now(), "updated_at" = now()
  WHERE "kind" = 'mail.avatars' AND "status" = 'queued'
    AND "payload"->>'organizationId' = NEW."organization_id" AND "run_at" > now();
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "user_settings_avatars_privacy" AFTER INSERT OR UPDATE ON "public"."user_settings"
FOR EACH ROW WHEN (NEW."key" = 'privacy') EXECUTE FUNCTION "mail"."avatars_privacy_changed"();
