CREATE TABLE "visitor_emails" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"visitor_id" text NOT NULL,
	"email" text NOT NULL,
	"email_hash" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "visitor_emails" ADD CONSTRAINT "visitor_emails_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "visitor_emails_site_visitor_email_uq" ON "visitor_emails" USING btree ("site_id","visitor_id","email");--> statement-breakpoint
CREATE INDEX "idx_visitor_emails_site_email_hash" ON "visitor_emails" USING btree ("site_id","email_hash");--> statement-breakpoint
CREATE INDEX "idx_visitor_emails_site_visitor" ON "visitor_emails" USING btree ("site_id","visitor_id");