CREATE SCHEMA "notes_demo";
--> statement-breakpoint
CREATE TABLE "notes_demo"."notes" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"text" text NOT NULL,
	"revision" bigint NOT NULL,
	"created_by_command" text COLLATE "C",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "notes_id_typeid_check" CHECK ("notes_demo"."notes"."id" ~ '^dmn_[0-9a-z]{26}$'),
	CONSTRAINT "notes_organization_id_typeid_check" CHECK ("notes_demo"."notes"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "notes_revision_check" CHECK ("notes_demo"."notes"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "notes_demo"."notes" ADD CONSTRAINT "notes_created_by_command_commands_id_fk" FOREIGN KEY ("created_by_command") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notes_organization_id_idx" ON "notes_demo"."notes" USING btree ("organization_id","id");