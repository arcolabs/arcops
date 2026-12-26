CREATE TABLE "legacy_token_org" (
	"token_user_id" integer PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"migration_run" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_token_org_user_org_uq" UNIQUE("token_user_id","org_id")
);
--> statement-breakpoint
CREATE TABLE "legacy_user_map" (
	"legacy_user_id" integer NOT NULL,
	"better_auth_user_id" text NOT NULL,
	"migration_run" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_created_entities" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"table_name" text NOT NULL,
	"row_id" text NOT NULL,
	"outcome" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_created_entities_run_table_row_uq" UNIQUE("run_id","table_name","row_id"),
	CONSTRAINT "migration_created_entities_table_chk" CHECK (table_name IN ('organization', 'user', 'member', 'legacy_user_map', 'legacy_token_org')),
	CONSTRAINT "migration_created_entities_outcome_chk" CHECK (outcome IN ('created', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "legacy_token_org" ADD CONSTRAINT "legacy_token_org_token_user_id_users_id_fk" FOREIGN KEY ("token_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_token_org" ADD CONSTRAINT "legacy_token_org_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_user_map" ADD CONSTRAINT "legacy_user_map_legacy_user_id_users_id_fk" FOREIGN KEY ("legacy_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_user_map" ADD CONSTRAINT "legacy_user_map_better_auth_user_id_user_id_fk" FOREIGN KEY ("better_auth_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_token_org_run_idx" ON "legacy_token_org" USING btree ("migration_run");--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_user_map_legacy_uq" ON "legacy_user_map" USING btree ("legacy_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_user_map_ba_uq" ON "legacy_user_map" USING btree ("better_auth_user_id");--> statement-breakpoint
CREATE INDEX "legacy_user_map_run" ON "legacy_user_map" USING btree ("migration_run");--> statement-breakpoint
CREATE INDEX "migration_created_entities_run_idx" ON "migration_created_entities" USING btree ("run_id","outcome","table_name");