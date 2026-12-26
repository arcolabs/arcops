CREATE TABLE "site_authority_placements" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "site_authority_placements_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"placement_key" text NOT NULL,
	"kind" text NOT NULL,
	"source_domain" text NOT NULL,
	"title" text NOT NULL,
	"listing_url" text,
	"target_urls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'submitted' NOT NULL,
	"link_rel" text DEFAULT 'unknown' NOT NULL,
	"directory_id" integer,
	"utm_campaign_id" integer,
	"notes" text,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_authority_placements_kind_chk" CHECK ("site_authority_placements"."kind" IN ('registry', 'article', 'directory')),
	CONSTRAINT "site_authority_placements_status_chk" CHECK ("site_authority_placements"."status" IN ('submitted', 'live', 'lost', 'rejected')),
	CONSTRAINT "site_authority_placements_link_rel_chk" CHECK ("site_authority_placements"."link_rel" IN ('dofollow', 'nofollow', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD CONSTRAINT "site_authority_placements_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD CONSTRAINT "site_authority_placements_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD CONSTRAINT "site_authority_placements_directory_id_directories_id_fk" FOREIGN KEY ("directory_id") REFERENCES "public"."directories"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD CONSTRAINT "site_authority_placements_utm_campaign_id_campaigns_id_fk" FOREIGN KEY ("utm_campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "site_authority_placements_site_key_uq" ON "site_authority_placements" USING btree ("site_id","placement_key");--> statement-breakpoint
CREATE INDEX "site_authority_placements_org_site_idx" ON "site_authority_placements" USING btree ("org_id","site_id");--> statement-breakpoint
INSERT INTO "directories" ("slug", "name", "homepage_url", "submission_url", "category", "source", "is_active", "notes")
VALUES
  ('saashub', 'SaaSHub', 'https://www.saashub.com', 'https://www.saashub.com/submit', 'SaaS', 'manual', true, 'Verified free comparison & alternatives directory (DR 584, no mandatory badge).'),
  ('toolverto', 'Toolverto', 'https://toolverto.com', 'https://toolverto.com/en/submit-tool', 'AI', 'manual', true, 'Verified free Dofollow AI directory (Rank 144, no mandatory badge).'),
  ('aitoolbox-fyi', 'AI Toolbox', 'https://aitoolbox.fyi', 'https://aitoolbox.fyi/en/submit-tool', 'AI', 'manual', true, 'Verified $0 free Dofollow AI directory (Rank 142, no mandatory badge).'),
  ('poweredbyai', 'PoweredbyAI', 'https://poweredbyai.app', 'https://poweredbyai.app/submit-tool', 'AI', 'curated', true, 'Verified free Dofollow AI directory (DR 305, no mandatory badge).'),
  ('toolifai', 'Toolify / Toolifai', 'https://www.toolifai.com', 'https://www.toolifai.com/submit', 'AI', 'manual', true, 'Verified free Dofollow AI directory (DR 325, no mandatory badge).'),
  ('bytaskai', 'ByTask AI', 'https://bytaskai.com', 'https://bytaskai.com/submit', 'AI', 'manual', true, 'Verified free Dofollow AI directory (Rank 51, no mandatory badge).'),
  ('agentifact', 'Agentifact', 'https://agentifact.com', 'https://agentifact.com/submit', 'AI', 'manual', true, 'Verified free Dofollow Agent & MCP directory (Rank 144, no mandatory badge).'),
  ('deepyard', 'DeepYard', 'https://deepyard.dev', 'https://deepyard.dev/submit', 'DevTools', 'manual', true, 'Verified free Dofollow Agent & DevTools directory (Rank 120, no mandatory badge).'),
  ('goodaitools', 'Good AI Tools', 'https://goodaitools.com', 'https://goodaitools.com/submit', 'AI', 'manual', false, 'Blacklisted: forces mandatory reciprocal footer badge on target site.'),
  ('productwing', 'ProductWing', 'https://productwing.com', 'https://productwing.com/submit', 'SaaS', 'manual', false, 'Blacklisted: forces mandatory reciprocal footer badge on target site.'),
  ('askaiforit', 'Ask AI For It', 'https://askaiforit.com', 'https://askaiforit.com/submit', 'AI', 'manual', false, 'Blacklisted: forces mandatory reciprocal footer badge on target site.')
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name",
  "homepage_url" = EXCLUDED."homepage_url",
  "submission_url" = EXCLUDED."submission_url",
  "category" = EXCLUDED."category",
  "is_active" = EXCLUDED."is_active",
  "notes" = EXCLUDED."notes",
  "updated_at" = now();--> statement-breakpoint
INSERT INTO "site_authority_placements" (
  "org_id",
  "site_id",
  "placement_key",
  "kind",
  "source_domain",
  "title",
  "listing_url",
  "target_urls",
  "status",
  "link_rel",
  "directory_id",
  "utm_campaign_id",
  "notes",
  "submitted_at",
  "created_at",
  "updated_at"
)
SELECT
  s."org_id",
  sds."site_id",
  'directory:' || regexp_replace(lower(regexp_replace(d."homepage_url", '^https?://(www\.)?', '')), '/.*$', ''),
  'directory',
  regexp_replace(lower(regexp_replace(d."homepage_url", '^https?://(www\.)?', '')), '/.*$', ''),
  d."name",
  sds."listing_url",
  jsonb_build_array('https://' || s."domain"),
  CASE
    WHEN sds."status" IN ('submitted', 'live', 'rejected') THEN sds."status"
    ELSE 'submitted'
  END,
  'unknown',
  sds."directory_id",
  sds."utm_campaign_id",
  sds."notes",
  COALESCE(sds."submitted_at", sds."created_at", now()),
  COALESCE(sds."created_at", now()),
  COALESCE(sds."updated_at", now())
FROM "site_directory_submissions" sds
INNER JOIN "sites" s ON s."id" = sds."site_id" AND s."org_id" IS NOT NULL
INNER JOIN "directories" d ON d."id" = sds."directory_id"
WHERE sds."status" IN ('submitted', 'live', 'rejected')
ON CONFLICT ("site_id", "placement_key") DO NOTHING;