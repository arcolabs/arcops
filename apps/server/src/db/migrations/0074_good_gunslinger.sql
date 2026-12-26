CREATE TABLE "workspace_feature_grants" (
	"grant_uid" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"feature_key" text NOT NULL,
	"reason" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoke_reason" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_feature_grants_reason_ck" CHECK (char_length("workspace_feature_grants"."reason") BETWEEN 1 AND 500),
	CONSTRAINT "workspace_feature_grants_feature_key_ck" CHECK (char_length("workspace_feature_grants"."feature_key") BETWEEN 1 AND 100),
	CONSTRAINT "workspace_feature_grants_actor_ck" CHECK (char_length("workspace_feature_grants"."created_by") BETWEEN 1 AND 200),
	CONSTRAINT "workspace_feature_grants_period_ck" CHECK ("workspace_feature_grants"."expires_at" > "workspace_feature_grants"."starts_at"),
	CONSTRAINT "workspace_feature_grants_revoke_ck" CHECK ((
      "workspace_feature_grants"."revoked_at" IS NULL
      AND "workspace_feature_grants"."revoked_by" IS NULL
      AND "workspace_feature_grants"."revoke_reason" IS NULL
    ) OR (
      "workspace_feature_grants"."revoked_at" IS NOT NULL
      AND "workspace_feature_grants"."revoked_at" >= "workspace_feature_grants"."created_at"
      AND "workspace_feature_grants"."revoked_by" IS NOT NULL
      AND "workspace_feature_grants"."revoke_reason" IS NOT NULL
      AND char_length("workspace_feature_grants"."revoked_by") BETWEEN 1 AND 200
      AND char_length("workspace_feature_grants"."revoke_reason") BETWEEN 1 AND 500
    ))
);
--> statement-breakpoint
ALTER TABLE "workspace_feature_grants" ADD CONSTRAINT "workspace_feature_grants_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_feature_grant_uid_uq" ON "workspace_feature_grants" USING btree ("grant_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_feature_grants_open_uq" ON "workspace_feature_grants" USING btree ("org_id","feature_key") WHERE "workspace_feature_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_feature_grants_lookup" ON "workspace_feature_grants" USING btree ("org_id","feature_key","revoked_at");