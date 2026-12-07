-- Hand-written: TypeID prefix CHECKs (typeIdCheckSql).
ALTER TABLE "module_a"."items" ADD CONSTRAINT "items_id_typeid_check" CHECK ("id" ~ '^dmn_[0-9a-z]{26}$');
--> statement-breakpoint
ALTER TABLE "module_a"."items" ADD CONSTRAINT "items_organization_id_typeid_check" CHECK ("organization_id" ~ '^org_[0-9a-z]{26}$');
