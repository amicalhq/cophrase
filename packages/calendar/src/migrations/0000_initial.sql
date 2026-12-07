CREATE SCHEMA "calendar";
--> statement-breakpoint
CREATE TABLE "calendar"."account_states" (
	"mailbox_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"error_code" text,
	"list_synced_at" timestamp with time zone,
	"list_requested_at" timestamp with time zone,
	"writeback_paused" text,
	"last_op_seq" bigint DEFAULT 0 NOT NULL,
	"purge_requested_at" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_states_status_check" CHECK ("calendar"."account_states"."status" in ('idle', 'syncing', 'error')),
	CONSTRAINT "account_states_writeback_paused_check" CHECK ("calendar"."account_states"."writeback_paused" in ('auth_revoked')),
	CONSTRAINT "account_states_last_op_seq_check" CHECK ("calendar"."account_states"."last_op_seq" >= 0),
	CONSTRAINT "account_states_revision_check" CHECK ("calendar"."account_states"."revision" >= 0),
	CONSTRAINT "account_states_mailbox_id_typeid_check" CHECK ("calendar"."account_states"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "account_states_organization_id_typeid_check" CHECK ("calendar"."account_states"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "calendar"."calendar_preferences" (
	"user_id" text COLLATE "C" NOT NULL,
	"calendar_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"visible" boolean DEFAULT true NOT NULL,
	"color" text,
	"notifications" text DEFAULT 'provider' NOT NULL,
	"include_in_today" boolean DEFAULT true NOT NULL,
	"use_for_availability" boolean NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendar_preferences_user_id_calendar_id_pk" PRIMARY KEY("user_id","calendar_id"),
	CONSTRAINT "calendar_preferences_color_check" CHECK ("calendar"."calendar_preferences"."color" in ('red', 'orange', 'amber', 'yellow', 'lime', 'green', 'teal', 'cyan', 'blue', 'indigo', 'violet', 'pink', 'gray')),
	CONSTRAINT "calendar_preferences_notifications_check" CHECK ("calendar"."calendar_preferences"."notifications" in ('provider', 'off')),
	CONSTRAINT "calendar_preferences_revision_check" CHECK ("calendar"."calendar_preferences"."revision" >= 0),
	CONSTRAINT "calendar_preferences_user_id_typeid_check" CHECK ("calendar"."calendar_preferences"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "calendar_preferences_calendar_id_typeid_check" CHECK ("calendar"."calendar_preferences"."calendar_id" ~ '^cal_[0-9a-z]{26}$'),
	CONSTRAINT "calendar_preferences_organization_id_typeid_check" CHECK ("calendar"."calendar_preferences"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "calendar"."calendars" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"provider_calendar_id" text NOT NULL,
	"name" text NOT NULL,
	"provider_color" text,
	"time_zone" text,
	"access_role" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"conference_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"default_reminders" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'syncing' NOT NULL,
	"error_code" text,
	"sync_cursor" text,
	"page_cursor" text,
	"sync_round" bigint DEFAULT 0 NOT NULL,
	"round_started_at" timestamp with time zone,
	"window_start" timestamp with time zone,
	"window_end" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendars_mailbox_provider_key" UNIQUE("mailbox_id","provider_calendar_id"),
	CONSTRAINT "calendars_access_role_check" CHECK ("calendar"."calendars"."access_role" in ('owner', 'writer', 'reader', 'freeBusyReader')),
	CONSTRAINT "calendars_status_check" CHECK ("calendar"."calendars"."status" in ('syncing', 'ready', 'unavailable', 'error')),
	CONSTRAINT "calendars_conference_types_check" CHECK ("calendar"."calendars"."conference_types" <@ array['meet', 'teams']::text[]),
	CONSTRAINT "calendars_window_check" CHECK (("calendar"."calendars"."window_start" is null) = ("calendar"."calendars"."window_end" is null) and ("calendar"."calendars"."window_start" is null or "calendar"."calendars"."window_start" < "calendar"."calendars"."window_end")),
	CONSTRAINT "calendars_sync_round_check" CHECK ("calendar"."calendars"."sync_round" >= 0),
	CONSTRAINT "calendars_revision_check" CHECK ("calendar"."calendars"."revision" >= 0),
	CONSTRAINT "calendars_id_typeid_check" CHECK ("calendar"."calendars"."id" ~ '^cal_[0-9a-z]{26}$'),
	CONSTRAINT "calendars_organization_id_typeid_check" CHECK ("calendar"."calendars"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "calendars_mailbox_id_typeid_check" CHECK ("calendar"."calendars"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "calendar"."event_ops" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"calendar_id" text COLLATE "C" NOT NULL,
	"event_id" text COLLATE "C" NOT NULL,
	"provider_event_id" text,
	"seq" bigint NOT NULL,
	"command_id" text COLLATE "C",
	"command_at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"instance_key" text,
	"scope" text,
	"fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"base" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"send_updates" text,
	"step" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"lease_token" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_ops_mailbox_seq_key" UNIQUE("mailbox_id","seq"),
	CONSTRAINT "event_ops_kind_check" CHECK ("calendar"."event_ops"."kind" in ('create', 'update', 'delete', 'cancel', 'respond', 'remove', 'split')),
	CONSTRAINT "event_ops_scope_check" CHECK ("calendar"."event_ops"."scope" in ('this', 'following', 'all')),
	CONSTRAINT "event_ops_state_check" CHECK ("calendar"."event_ops"."state" in ('queued', 'in_flight')),
	CONSTRAINT "event_ops_send_updates_check" CHECK ("calendar"."event_ops"."send_updates" in ('all', 'none')),
	CONSTRAINT "event_ops_fields_check" CHECK ("calendar"."event_ops"."fields" <@ array['summary', 'location', 'description', 'start', 'end', 'recurrence', 'attendees', 'reminders', 'visibility', 'transparency', 'conference', 'response']::text[]),
	CONSTRAINT "event_ops_step_check" CHECK ("calendar"."event_ops"."step" between 0 and 2),
	CONSTRAINT "event_ops_attempts_check" CHECK ("calendar"."event_ops"."attempts" >= 0),
	CONSTRAINT "event_ops_id_typeid_check" CHECK ("calendar"."event_ops"."id" ~ '^ceo_[0-9a-z]{26}$'),
	CONSTRAINT "event_ops_organization_id_typeid_check" CHECK ("calendar"."event_ops"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "event_ops_mailbox_id_typeid_check" CHECK ("calendar"."event_ops"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "event_ops_calendar_id_typeid_check" CHECK ("calendar"."event_ops"."calendar_id" ~ '^cal_[0-9a-z]{26}$'),
	CONSTRAINT "event_ops_event_id_typeid_check" CHECK ("calendar"."event_ops"."event_id" ~ '^cev_[0-9a-z]{26}$'),
	CONSTRAINT "event_ops_command_id_typeid_check" CHECK ("calendar"."event_ops"."command_id" ~ '^cmd_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "calendar"."events" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"calendar_id" text COLLATE "C" NOT NULL,
	"kind" text NOT NULL,
	"event_type" text DEFAULT 'default' NOT NULL,
	"provider_event_id" text,
	"ical_uid" text,
	"status" text DEFAULT 'confirmed' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"location" text,
	"description" text,
	"description_type" text,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"start_date" date,
	"end_date" date,
	"time_zone" text,
	"provider_time_zone" text,
	"recurrence" text[],
	"provider_series_id" text,
	"recurring_event_id" text COLLATE "C",
	"original_start_at" timestamp with time zone,
	"original_start_date" date,
	"series_end_at" timestamp with time zone,
	"organizer" jsonb,
	"attendees" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"self_response" text,
	"conference" jsonb,
	"reminders" jsonb DEFAULT '{"useDefault":true,"overrides":[]}'::jsonb NOT NULL,
	"visibility" text DEFAULT 'default' NOT NULL,
	"transparency" text DEFAULT 'opaque' NOT NULL,
	"guests_can_modify" boolean DEFAULT false NOT NULL,
	"provider_draft" boolean DEFAULT false NOT NULL,
	"etag" text,
	"provider_updated_at" timestamp with time zone,
	"client_id" text,
	"transaction_id" text,
	"pending_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"provider_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sync_round" bigint DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_kind_check" CHECK ("calendar"."events"."kind" in ('single', 'master', 'exception', 'occurrence', 'cancelled')),
	CONSTRAINT "events_event_type_check" CHECK ("calendar"."events"."event_type" in ('default', 'focusTime', 'outOfOffice', 'workingLocation', 'birthday', 'fromGmail')),
	CONSTRAINT "events_status_check" CHECK ("calendar"."events"."status" in ('confirmed', 'tentative', 'cancelled')),
	CONSTRAINT "events_description_type_check" CHECK ("calendar"."events"."description_type" in ('html', 'text')),
	CONSTRAINT "events_self_response_check" CHECK ("calendar"."events"."self_response" in ('needsAction', 'accepted', 'tentative', 'declined')),
	CONSTRAINT "events_visibility_check" CHECK ("calendar"."events"."visibility" in ('default', 'public', 'private', 'confidential')),
	CONSTRAINT "events_transparency_check" CHECK ("calendar"."events"."transparency" in ('opaque', 'transparent')),
	CONSTRAINT "events_time_check" CHECK (("calendar"."events"."start_at" is not null and "calendar"."events"."end_at" is not null and "calendar"."events"."start_date" is null and "calendar"."events"."end_date" is null) or ("calendar"."events"."start_at" is null and "calendar"."events"."end_at" is null and "calendar"."events"."start_date" is not null and "calendar"."events"."end_date" is not null)),
	CONSTRAINT "events_original_start_check" CHECK ("calendar"."events"."original_start_at" is null or "calendar"."events"."original_start_date" is null),
	CONSTRAINT "events_pending_fields_check" CHECK ("calendar"."events"."pending_fields" <@ array['summary', 'location', 'description', 'start', 'end', 'recurrence', 'attendees', 'reminders', 'visibility', 'transparency', 'conference', 'response']::text[]),
	CONSTRAINT "events_sync_round_check" CHECK ("calendar"."events"."sync_round" >= 0),
	CONSTRAINT "events_revision_check" CHECK ("calendar"."events"."revision" >= 0),
	CONSTRAINT "events_id_typeid_check" CHECK ("calendar"."events"."id" ~ '^cev_[0-9a-z]{26}$'),
	CONSTRAINT "events_organization_id_typeid_check" CHECK ("calendar"."events"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "events_mailbox_id_typeid_check" CHECK ("calendar"."events"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "events_calendar_id_typeid_check" CHECK ("calendar"."events"."calendar_id" ~ '^cal_[0-9a-z]{26}$'),
	CONSTRAINT "events_recurring_event_id_typeid_check" CHECK ("calendar"."events"."recurring_event_id" ~ '^cev_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "calendar"."invites" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"mailbox_id" text COLLATE "C" NOT NULL,
	"message_id" text COLLATE "C" NOT NULL,
	"state" text NOT NULL,
	"method" text NOT NULL,
	"uid" text,
	"recurrence_id" text,
	"sequence" integer DEFAULT 0 NOT NULL,
	"dtstamp" timestamp with time zone,
	"organizer" jsonb,
	"summary" text,
	"location" text,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"start_date" date,
	"end_date" date,
	"time_zone" text,
	"attendees" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"self_response" text,
	"replied_response" text,
	"verified" boolean DEFAULT false NOT NULL,
	"unverified_reasons" text[] DEFAULT '{}'::text[] NOT NULL,
	"event_id" text COLLATE "C",
	"revision" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invites_message_key" UNIQUE("message_id"),
	CONSTRAINT "invites_state_check" CHECK ("calendar"."invites"."state" in ('parsed', 'unreadable')),
	CONSTRAINT "invites_method_check" CHECK ("calendar"."invites"."method" in ('REQUEST', 'CANCEL', 'REPLY', 'COUNTER', 'PUBLISH')),
	CONSTRAINT "invites_self_response_check" CHECK ("calendar"."invites"."self_response" in ('needsAction', 'accepted', 'tentative', 'declined')),
	CONSTRAINT "invites_replied_response_check" CHECK ("calendar"."invites"."replied_response" in ('accepted', 'tentative', 'declined')),
	CONSTRAINT "invites_sequence_check" CHECK ("calendar"."invites"."sequence" >= 0),
	CONSTRAINT "invites_unverified_reasons_check" CHECK ("calendar"."invites"."unverified_reasons" <@ array['unauthenticated_from', 'organizer_not_sender', 'organizer_mismatch']::text[]),
	CONSTRAINT "invites_revision_check" CHECK ("calendar"."invites"."revision" >= 0),
	CONSTRAINT "invites_id_typeid_check" CHECK ("calendar"."invites"."id" ~ '^civ_[0-9a-z]{26}$'),
	CONSTRAINT "invites_organization_id_typeid_check" CHECK ("calendar"."invites"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "invites_mailbox_id_typeid_check" CHECK ("calendar"."invites"."mailbox_id" ~ '^mbx_[0-9a-z]{26}$'),
	CONSTRAINT "invites_message_id_typeid_check" CHECK ("calendar"."invites"."message_id" ~ '^msg_[0-9a-z]{26}$'),
	CONSTRAINT "invites_event_id_typeid_check" CHECK ("calendar"."invites"."event_id" ~ '^cev_[0-9a-z]{26}$')
);
--> statement-breakpoint
CREATE TABLE "calendar"."reminder_log" (
	"user_id" text COLLATE "C" NOT NULL,
	"event_id" text COLLATE "C" NOT NULL,
	"instance_start" timestamp with time zone NOT NULL,
	"offset_minutes" integer NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"notified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reminder_log_user_id_event_id_instance_start_offset_minutes_pk" PRIMARY KEY("user_id","event_id","instance_start","offset_minutes"),
	CONSTRAINT "reminder_log_offset_check" CHECK ("calendar"."reminder_log"."offset_minutes" >= 0),
	CONSTRAINT "reminder_log_user_id_typeid_check" CHECK ("calendar"."reminder_log"."user_id" ~ '^usr_[0-9a-z]{26}$'),
	CONSTRAINT "reminder_log_event_id_typeid_check" CHECK ("calendar"."reminder_log"."event_id" ~ '^cev_[0-9a-z]{26}$'),
	CONSTRAINT "reminder_log_organization_id_typeid_check" CHECK ("calendar"."reminder_log"."organization_id" ~ '^org_[0-9a-z]{26}$')
);
--> statement-breakpoint
ALTER TABLE "calendar"."account_states" ADD CONSTRAINT "account_states_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."calendar_preferences" ADD CONSTRAINT "calendar_preferences_calendar_id_calendars_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "calendar"."calendars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."calendars" ADD CONSTRAINT "calendars_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."event_ops" ADD CONSTRAINT "event_ops_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."event_ops" ADD CONSTRAINT "event_ops_calendar_id_calendars_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "calendar"."calendars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."event_ops" ADD CONSTRAINT "event_ops_command_id_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."events" ADD CONSTRAINT "events_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."events" ADD CONSTRAINT "events_calendar_id_calendars_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "calendar"."calendars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."invites" ADD CONSTRAINT "invites_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."invites" ADD CONSTRAINT "invites_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."invites" ADD CONSTRAINT "invites_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "calendar"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar"."reminder_log" ADD CONSTRAINT "reminder_log_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "calendar"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_preferences_calendar_idx" ON "calendar"."calendar_preferences" USING btree ("calendar_id");--> statement-breakpoint
CREATE INDEX "calendars_organization_idx" ON "calendar"."calendars" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "event_ops_due_idx" ON "calendar"."event_ops" USING btree ("mailbox_id","due_at","seq") WHERE "calendar"."event_ops"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "event_ops_event_idx" ON "calendar"."event_ops" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "event_ops_calendar_idx" ON "calendar"."event_ops" USING btree ("calendar_id");--> statement-breakpoint
CREATE INDEX "event_ops_command_idx" ON "calendar"."event_ops" USING btree ("command_id");--> statement-breakpoint
CREATE UNIQUE INDEX "events_calendar_provider_key" ON "calendar"."events" USING btree ("calendar_id","provider_event_id") WHERE "calendar"."events"."provider_event_id" is not null;--> statement-breakpoint
CREATE INDEX "events_timed_window_idx" ON "calendar"."events" USING btree ("calendar_id","start_at","end_at") WHERE "calendar"."events"."kind" <> 'master' and "calendar"."events"."start_at" is not null;--> statement-breakpoint
CREATE INDEX "events_date_window_idx" ON "calendar"."events" USING btree ("calendar_id","start_date","end_date") WHERE "calendar"."events"."kind" <> 'master' and "calendar"."events"."start_date" is not null;--> statement-breakpoint
CREATE INDEX "events_series_window_idx" ON "calendar"."events" USING btree ("calendar_id","series_end_at") WHERE "calendar"."events"."kind" = 'master';--> statement-breakpoint
CREATE INDEX "events_series_members_idx" ON "calendar"."events" USING btree ("calendar_id","provider_series_id","original_start_at");--> statement-breakpoint
CREATE INDEX "events_original_window_idx" ON "calendar"."events" USING btree ("calendar_id","original_start_at") WHERE "calendar"."events"."kind" in ('exception', 'cancelled') and "calendar"."events"."original_start_at" is not null;--> statement-breakpoint
CREATE INDEX "events_original_date_window_idx" ON "calendar"."events" USING btree ("calendar_id","original_start_date") WHERE "calendar"."events"."kind" in ('exception', 'cancelled') and "calendar"."events"."original_start_date" is not null;--> statement-breakpoint
CREATE INDEX "events_recurring_idx" ON "calendar"."events" USING btree ("recurring_event_id");--> statement-breakpoint
CREATE INDEX "events_ical_uid_idx" ON "calendar"."events" USING btree ("mailbox_id","ical_uid");--> statement-breakpoint
CREATE INDEX "events_client_id_idx" ON "calendar"."events" USING btree ("calendar_id","client_id") WHERE "calendar"."events"."client_id" is not null;--> statement-breakpoint
CREATE INDEX "events_pending_idx" ON "calendar"."events" USING btree ("mailbox_id") WHERE cardinality("calendar"."events"."pending_fields") > 0;--> statement-breakpoint
CREATE INDEX "events_sync_round_idx" ON "calendar"."events" USING btree ("calendar_id","sync_round");--> statement-breakpoint
CREATE INDEX "invites_mailbox_uid_idx" ON "calendar"."invites" USING btree ("mailbox_id","uid");--> statement-breakpoint
CREATE INDEX "invites_event_idx" ON "calendar"."invites" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "reminder_log_notified_idx" ON "calendar"."reminder_log" USING btree ("notified_at");