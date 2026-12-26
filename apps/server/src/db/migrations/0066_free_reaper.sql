CREATE TABLE "platform_product_access_grants" (
	"grant_uid" text PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"org_id" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoke_reason" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_product_access_grants_kind_ck" CHECK ("platform_product_access_grants"."kind" IN ('internal', 'complimentary')),
	CONSTRAINT "platform_product_access_grants_reason_ck" CHECK (char_length("platform_product_access_grants"."reason") BETWEEN 1 AND 500),
	CONSTRAINT "platform_product_access_grants_actor_ck" CHECK (char_length("platform_product_access_grants"."created_by") BETWEEN 1 AND 200),
	CONSTRAINT "platform_product_access_grants_period_ck" CHECK ("platform_product_access_grants"."expires_at" > "platform_product_access_grants"."starts_at"),
	CONSTRAINT "platform_product_access_grants_revoke_ck" CHECK ((
      "platform_product_access_grants"."revoked_at" IS NULL
      AND "platform_product_access_grants"."revoked_by" IS NULL
      AND "platform_product_access_grants"."revoke_reason" IS NULL
    ) OR (
      "platform_product_access_grants"."revoked_at" IS NOT NULL
      AND "platform_product_access_grants"."revoked_at" >= "platform_product_access_grants"."created_at"
      AND "platform_product_access_grants"."revoked_by" IS NOT NULL
      AND "platform_product_access_grants"."revoke_reason" IS NOT NULL
      AND char_length("platform_product_access_grants"."revoked_by") BETWEEN 1 AND 200
      AND char_length("platform_product_access_grants"."revoke_reason") BETWEEN 1 AND 500
    ))
);
--> statement-breakpoint
ALTER TABLE "platform_product_access_grants" ADD CONSTRAINT "platform_product_access_grants_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_product_access_grants_open_site_uq" ON "platform_product_access_grants" USING btree ("site_id") WHERE "platform_product_access_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_platform_product_access_grants_org" ON "platform_product_access_grants" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_platform_product_access_grants_site_period" ON "platform_product_access_grants" USING btree ("site_id","starts_at","expires_at");