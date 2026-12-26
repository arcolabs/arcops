CREATE TABLE "gsc_oauth_sessions" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"site_id" integer,
	"redirect_uri" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gsc_oauth_sessions" ADD CONSTRAINT "gsc_oauth_sessions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_oauth_sessions" ADD CONSTRAINT "gsc_oauth_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_oauth_sessions" ADD CONSTRAINT "gsc_oauth_sessions_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gsc_oauth_sessions_expiry_idx" ON "gsc_oauth_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "gsc_oauth_sessions_org_idx" ON "gsc_oauth_sessions" USING btree ("org_id");