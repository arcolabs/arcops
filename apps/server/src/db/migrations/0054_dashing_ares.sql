CREATE TABLE "site_git_sources" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repository_url" text NOT NULL,
	"default_ref" text NOT NULL,
	"ref_type" text DEFAULT 'branch' NOT NULL,
	"verification_commands" jsonb NOT NULL,
	"page_mappings" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_git_sources_repository_len_ck" CHECK (length("site_git_sources"."repository_url") BETWEEN 1 AND 500),
	CONSTRAINT "site_git_sources_ref_len_ck" CHECK (length("site_git_sources"."default_ref") BETWEEN 1 AND 200),
	CONSTRAINT "site_git_sources_ref_type_ck" CHECK ("site_git_sources"."ref_type" IN ('branch', 'commit')),
	CONSTRAINT "site_git_sources_commands_array_ck" CHECK (jsonb_typeof("site_git_sources"."verification_commands") = 'array'),
	CONSTRAINT "site_git_sources_pages_array_ck" CHECK (jsonb_typeof("site_git_sources"."page_mappings") = 'array')
);
--> statement-breakpoint
ALTER TABLE "site_git_sources" ADD CONSTRAINT "site_git_sources_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;