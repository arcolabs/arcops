CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"password_hash" text,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "sites" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"domain" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stripe_secret_key" text,
	"stripe_webhook_secret" text,
	"allowed_origins" text,
	"archived_at" timestamp with time zone,
	"stripe_backfill_status" text,
	"stripe_backfill_progress" integer DEFAULT 0,
	"stripe_backfill_cursor" jsonb,
	"stripe_last_reconciled_at" timestamp with time zone,
	CONSTRAINT "sites_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
CREATE TABLE "daily_stats" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"visitors" integer DEFAULT 0,
	"sessions" integer DEFAULT 0,
	"page_views" integer DEFAULT 0,
	"bounces" integer DEFAULT 0,
	"avg_duration" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"session_id" text NOT NULL,
	"visitor_id" text NOT NULL,
	"name" text NOT NULL,
	"props" jsonb,
	"pathname" text,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_views" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"session_id" text NOT NULL,
	"visitor_id" text NOT NULL,
	"pathname" text NOT NULL,
	"hostname" text,
	"querystring" text,
	"referrer" text,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"visitor_id" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_activity" timestamp with time zone DEFAULT now() NOT NULL,
	"entry_page" text,
	"exit_page" text,
	"referrer" text,
	"referrer_domain" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"country" text,
	"city" text,
	"continent" text,
	"browser" text,
	"browser_version" text,
	"os" text,
	"os_version" text,
	"device_type" text,
	"screen_width" integer,
	"screen_height" integer,
	"page_count" integer DEFAULT 1,
	"is_bounce" boolean DEFAULT true,
	"duration" integer DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "stripe_charges" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"stripe_charge_id" text NOT NULL,
	"stripe_payment_intent_id" text,
	"stripe_invoice_id" text,
	"stripe_customer_id" text,
	"amount_cents" integer NOT NULL,
	"currency" text DEFAULT 'usd',
	"product_type" text,
	"status" text,
	"captured_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_stripe_event_id" text,
	CONSTRAINT "stripe_charges_stripe_charge_id_unique" UNIQUE("stripe_charge_id")
);
--> statement-breakpoint
CREATE TABLE "stripe_customers" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"email" text,
	"email_hash" text,
	"first_visitor_id" text,
	"first_session_id" text,
	"first_utm_source" text,
	"first_utm_medium" text,
	"first_utm_campaign" text,
	"first_referrer_domain" text,
	"first_landing_path" text,
	"last_utm_source" text,
	"last_utm_medium" text,
	"last_utm_campaign" text,
	"last_referrer_domain" text,
	"last_landing_path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_stripe_event_id" text
);
--> statement-breakpoint
CREATE TABLE "stripe_invoices" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"stripe_invoice_id" text NOT NULL,
	"stripe_customer_id" text,
	"stripe_subscription_id" text,
	"stripe_payment_intent_id" text,
	"amount_paid_cents" integer,
	"amount_due_cents" integer,
	"status" text,
	"billing_reason" text,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_stripe_event_id" text,
	CONSTRAINT "stripe_invoices_stripe_invoice_id_unique" UNIQUE("stripe_invoice_id")
);
--> statement-breakpoint
CREATE TABLE "stripe_refunds" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"stripe_refund_id" text NOT NULL,
	"stripe_charge_id" text,
	"amount_cents" integer NOT NULL,
	"kind" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_stripe_event_id" text,
	CONSTRAINT "stripe_refunds_stripe_refund_id_unique" UNIQUE("stripe_refund_id")
);
--> statement-breakpoint
CREATE TABLE "stripe_subscriptions" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"stripe_subscription_id" text NOT NULL,
	"stripe_customer_id" text,
	"status" text,
	"plan_amount_cents" integer,
	"plan_interval" text,
	"plan_interval_count" integer,
	"mrr_cents" integer,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"started_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"trial_end" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_stripe_event_id" text,
	CONSTRAINT "stripe_subscriptions_stripe_subscription_id_unique" UNIQUE("stripe_subscription_id")
);
--> statement-breakpoint
CREATE TABLE "stripe_webhook_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"stripe_event_id" text NOT NULL,
	"event_type" text,
	"status" text,
	"payload_json" jsonb,
	"error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "stripe_webhook_events_stripe_event_id_unique" UNIQUE("stripe_event_id")
);
--> statement-breakpoint
CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_connections" (
	"id" integer PRIMARY KEY NOT NULL,
	"google_email" text,
	"refresh_token" text NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	CONSTRAINT "gsc_connections_singleton" CHECK ("gsc_connections"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "gsc_daily" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"query" text NOT NULL,
	"page" text,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0,
	"position" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_daily_countries" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"country" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0,
	"position" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_daily_devices" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"device" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0,
	"position" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_daily_pages" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"page" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0,
	"position" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_daily_query_page" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"query" text NOT NULL,
	"page" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0,
	"position" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_daily_totals" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0,
	"position" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_page_trends" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"page" text NOT NULL,
	"clicks_28d" integer DEFAULT 0,
	"clicks_prev_28d" integer DEFAULT 0,
	"delta_clicks" integer DEFAULT 0,
	"impressions_28d" integer DEFAULT 0,
	"impressions_prev_28d" integer DEFAULT 0,
	"position_28d" real DEFAULT 0,
	"position_prev_28d" real DEFAULT 0,
	"delta_position" real DEFAULT 0,
	"ctr_28d" real DEFAULT 0,
	"status" text,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "gsc_site_links" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"gsc_property" text NOT NULL,
	"status" text DEFAULT 'active',
	"last_sync_at" timestamp with time zone,
	"last_error" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_trends" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"query" text NOT NULL,
	"clicks_28d" integer DEFAULT 0,
	"clicks_prev_28d" integer DEFAULT 0,
	"delta_clicks" integer DEFAULT 0,
	"impressions_28d" integer DEFAULT 0,
	"impressions_prev_28d" integer DEFAULT 0,
	"position_28d" real DEFAULT 0,
	"position_prev_28d" real DEFAULT 0,
	"delta_position" real DEFAULT 0,
	"ctr_28d" real DEFAULT 0,
	"status" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"label" text NOT NULL,
	"destination" text NOT NULL,
	"utm_source" text NOT NULL,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "funnels" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"label" text NOT NULL,
	"steps" jsonb NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "inbox_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"thread_id" integer NOT NULL,
	"site_id" integer NOT NULL,
	"external_id" text,
	"direction" text NOT NULL,
	"from_email" text NOT NULL,
	"from_name" text,
	"to_emails_json" jsonb NOT NULL,
	"cc_emails_json" jsonb,
	"subject" text,
	"snippet" text,
	"received_at" timestamp with time zone NOT NULL,
	"sent_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"body_text" text,
	"body_html" text,
	"attachments_json" jsonb,
	CONSTRAINT "inbox_messages_external_id_unique" UNIQUE("external_id")
);
--> statement-breakpoint
CREATE TABLE "inbox_receiving_domains" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"domain" text NOT NULL,
	"resend_domain_id" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_receiving_domains_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
CREATE TABLE "inbox_threads" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"subject" text,
	"participant_emails_json" jsonb,
	"status" text DEFAULT 'open' NOT NULL,
	"last_message_at" timestamp with time zone NOT NULL,
	"assignee_email" text,
	"unread_for_ops" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"snoozed_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"user_email" text,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_stats" ADD CONSTRAINT "daily_stats_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_views" ADD CONSTRAINT "page_views_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_views" ADD CONSTRAINT "page_views_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_charges" ADD CONSTRAINT "stripe_charges_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD CONSTRAINT "stripe_customers_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_invoices" ADD CONSTRAINT "stripe_invoices_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_refunds" ADD CONSTRAINT "stripe_refunds_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_subscriptions" ADD CONSTRAINT "stripe_subscriptions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_webhook_events" ADD CONSTRAINT "stripe_webhook_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily" ADD CONSTRAINT "gsc_daily_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily_countries" ADD CONSTRAINT "gsc_daily_countries_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily_devices" ADD CONSTRAINT "gsc_daily_devices_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily_pages" ADD CONSTRAINT "gsc_daily_pages_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily_query_page" ADD CONSTRAINT "gsc_daily_query_page_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily_totals" ADD CONSTRAINT "gsc_daily_totals_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_page_trends" ADD CONSTRAINT "gsc_page_trends_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD CONSTRAINT "gsc_site_links_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_trends" ADD CONSTRAINT "gsc_trends_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funnels" ADD CONSTRAINT "funnels_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_thread_id_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_receiving_domains" ADD CONSTRAINT "inbox_receiving_domains_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "daily_stats_site_date_uq" ON "daily_stats" USING btree ("site_id","date");--> statement-breakpoint
CREATE INDEX "idx_daily_stats_site_date" ON "daily_stats" USING btree ("site_id","date");--> statement-breakpoint
CREATE INDEX "idx_events_site_timestamp" ON "events" USING btree ("site_id","timestamp");--> statement-breakpoint
CREATE INDEX "idx_events_site_visitor" ON "events" USING btree ("site_id","visitor_id","timestamp");--> statement-breakpoint
CREATE INDEX "idx_events_site_name" ON "events" USING btree ("site_id","name");--> statement-breakpoint
CREATE INDEX "idx_page_views_site_time" ON "page_views" USING btree ("site_id","timestamp");--> statement-breakpoint
CREATE INDEX "idx_page_views_session" ON "page_views" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_page_views_pathname" ON "page_views" USING btree ("site_id","pathname");--> statement-breakpoint
CREATE INDEX "idx_sessions_site_started" ON "sessions" USING btree ("site_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_sessions_visitor" ON "sessions" USING btree ("visitor_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_referrer" ON "sessions" USING btree ("site_id","referrer_domain");--> statement-breakpoint
CREATE INDEX "idx_sessions_utm" ON "sessions" USING btree ("site_id","utm_source","utm_medium","utm_campaign");--> statement-breakpoint
CREATE INDEX "idx_sessions_country" ON "sessions" USING btree ("site_id","country");--> statement-breakpoint
CREATE INDEX "idx_sessions_browser" ON "sessions" USING btree ("site_id","browser");--> statement-breakpoint
CREATE INDEX "idx_sessions_os" ON "sessions" USING btree ("site_id","os");--> statement-breakpoint
CREATE INDEX "idx_sessions_site_last_activity" ON "sessions" USING btree ("site_id","last_activity");--> statement-breakpoint
CREATE INDEX "idx_charges_site_captured" ON "stripe_charges" USING btree ("site_id","captured_at");--> statement-breakpoint
CREATE INDEX "idx_charges_site_type_captured" ON "stripe_charges" USING btree ("site_id","product_type","captured_at");--> statement-breakpoint
CREATE INDEX "idx_charges_site_customer" ON "stripe_charges" USING btree ("site_id","stripe_customer_id");--> statement-breakpoint
CREATE INDEX "idx_charges_invoice" ON "stripe_charges" USING btree ("stripe_invoice_id");--> statement-breakpoint
CREATE INDEX "idx_charges_site_status_captured" ON "stripe_charges" USING btree ("site_id","status","captured_at");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_customers_site_customer_uq" ON "stripe_customers" USING btree ("site_id","stripe_customer_id");--> statement-breakpoint
CREATE INDEX "idx_customers_site_email_hash" ON "stripe_customers" USING btree ("site_id","email_hash");--> statement-breakpoint
CREATE INDEX "idx_invoices_site_paid" ON "stripe_invoices" USING btree ("site_id","paid_at");--> statement-breakpoint
CREATE INDEX "idx_invoices_subscription" ON "stripe_invoices" USING btree ("stripe_subscription_id");--> statement-breakpoint
CREATE INDEX "idx_invoices_site_pi" ON "stripe_invoices" USING btree ("site_id","stripe_payment_intent_id");--> statement-breakpoint
CREATE INDEX "idx_refunds_charge" ON "stripe_refunds" USING btree ("stripe_charge_id");--> statement-breakpoint
CREATE INDEX "idx_subscriptions_site_status" ON "stripe_subscriptions" USING btree ("site_id","status");--> statement-breakpoint
CREATE INDEX "idx_subscriptions_customer" ON "stripe_subscriptions" USING btree ("stripe_customer_id");--> statement-breakpoint
CREATE INDEX "idx_webhook_events_site_received" ON "stripe_webhook_events" USING btree ("site_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_site_date_query_page_uq" ON "gsc_daily" USING btree ("site_id","date","query","page");--> statement-breakpoint
CREATE INDEX "idx_gsc_daily_site_date" ON "gsc_daily" USING btree ("site_id","date");--> statement-breakpoint
CREATE INDEX "idx_gsc_daily_site_query" ON "gsc_daily" USING btree ("site_id","query");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_countries_site_date_country_uq" ON "gsc_daily_countries" USING btree ("site_id","date","country");--> statement-breakpoint
CREATE INDEX "idx_gsc_countries_site_date" ON "gsc_daily_countries" USING btree ("site_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_devices_site_date_device_uq" ON "gsc_daily_devices" USING btree ("site_id","date","device");--> statement-breakpoint
CREATE INDEX "idx_gsc_devices_site_date" ON "gsc_daily_devices" USING btree ("site_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_pages_site_date_page_uq" ON "gsc_daily_pages" USING btree ("site_id","date","page");--> statement-breakpoint
CREATE INDEX "idx_gsc_pages_site_date" ON "gsc_daily_pages" USING btree ("site_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_qp_site_date_query_page_uq" ON "gsc_daily_query_page" USING btree ("site_id","date","query","page");--> statement-breakpoint
CREATE INDEX "idx_gsc_qp_site_page_date" ON "gsc_daily_query_page" USING btree ("site_id","page","date");--> statement-breakpoint
CREATE INDEX "idx_gsc_qp_site_query_date" ON "gsc_daily_query_page" USING btree ("site_id","query","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_totals_site_date_uq" ON "gsc_daily_totals" USING btree ("site_id","date");--> statement-breakpoint
CREATE INDEX "idx_gsc_totals_site_date" ON "gsc_daily_totals" USING btree ("site_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_page_trends_site_page_uq" ON "gsc_page_trends" USING btree ("site_id","page");--> statement-breakpoint
CREATE INDEX "idx_gsc_page_trends_site_status" ON "gsc_page_trends" USING btree ("site_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_trends_site_query_uq" ON "gsc_trends" USING btree ("site_id","query");--> statement-breakpoint
CREATE INDEX "idx_gsc_trends_site_status" ON "gsc_trends" USING btree ("site_id","status");--> statement-breakpoint
CREATE INDEX "idx_campaigns_site" ON "campaigns" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_campaigns_utm" ON "campaigns" USING btree ("site_id","utm_source","utm_medium","utm_campaign");--> statement-breakpoint
CREATE INDEX "idx_funnels_site" ON "funnels" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_inbox_messages_thread" ON "inbox_messages" USING btree ("thread_id","received_at");--> statement-breakpoint
CREATE INDEX "idx_inbox_messages_site" ON "inbox_messages" USING btree ("site_id","received_at");--> statement-breakpoint
CREATE INDEX "idx_inbox_rd_site" ON "inbox_receiving_domains" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_inbox_threads_site_status" ON "inbox_threads" USING btree ("site_id","status","last_message_at");--> statement-breakpoint
CREATE INDEX "idx_inbox_threads_snoozed" ON "inbox_threads" USING btree ("status","snoozed_until");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_created" ON "audit_logs" USING btree ("created_at");