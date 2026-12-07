CREATE SCHEMA "module_b";
--> statement-breakpoint
CREATE TABLE "module_b"."item_tags" (
	"item_id" text COLLATE "C" NOT NULL,
	"tag" text NOT NULL,
	CONSTRAINT "item_tags_item_id_tag_pk" PRIMARY KEY("item_id","tag")
);
--> statement-breakpoint
ALTER TABLE "module_b"."item_tags" ADD CONSTRAINT "item_tags_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "module_a"."items"("id") ON DELETE cascade ON UPDATE no action;