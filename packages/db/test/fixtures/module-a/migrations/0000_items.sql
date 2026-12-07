CREATE SCHEMA "module_a";
--> statement-breakpoint
CREATE TABLE "module_a"."items" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"command_id" text COLLATE "C",
	"title" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "module_a"."items" ADD CONSTRAINT "items_command_id_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."commands"("id") ON DELETE set null ON UPDATE no action;