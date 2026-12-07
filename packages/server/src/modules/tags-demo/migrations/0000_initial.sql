CREATE SCHEMA "tags_demo";
--> statement-breakpoint
CREATE TABLE "tags_demo"."tags" (
	"note_id" text COLLATE "C" NOT NULL,
	"tag" text NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"revision" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tags_note_id_tag_pk" PRIMARY KEY("note_id","tag"),
	CONSTRAINT "tags_organization_id_typeid_check" CHECK ("tags_demo"."tags"."organization_id" ~ '^org_[0-9a-z]{26}$'),
	CONSTRAINT "tags_tag_check" CHECK (char_length("tags_demo"."tags"."tag") between 1 and 64),
	CONSTRAINT "tags_revision_check" CHECK ("tags_demo"."tags"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "tags_demo"."tags" ADD CONSTRAINT "tags_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "notes_demo"."notes"("id") ON DELETE cascade ON UPDATE no action;