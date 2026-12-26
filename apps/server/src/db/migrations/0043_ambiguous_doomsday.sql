ALTER TABLE "sites" ADD COLUMN "stripe_secret_key_ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "stripe_secret_key_credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "stripe_webhook_secret_ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "stripe_webhook_secret_credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "lark_webhook_url_ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "lark_webhook_url_credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "cf_email_token_ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "cf_email_token_credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "site_integrations" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "site_integrations" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "stripe_provider_connections" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_connections" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "gsc_connections" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "bing_oauth_sessions" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "bing_oauth_sessions" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "bing_provider_connections" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "notification_endpoints" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "notification_endpoints" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_provider_connections" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_stripe_secret_key_version_ck" CHECK ("sites"."stripe_secret_key_credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_stripe_webhook_secret_version_ck" CHECK ("sites"."stripe_webhook_secret_credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_lark_webhook_url_version_ck" CHECK ("sites"."lark_webhook_url_credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_cf_email_token_version_ck" CHECK ("sites"."cf_email_token_credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "site_integrations" ADD CONSTRAINT "site_integrations_credential_version_ck" CHECK ("site_integrations"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "app_settings" ADD CONSTRAINT "app_settings_credential_version_ck" CHECK ("app_settings"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "gsc_connections" ADD CONSTRAINT "gsc_connections_credential_version_ck" CHECK ("gsc_connections"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD CONSTRAINT "gsc_site_connections_credential_version_ck" CHECK ("gsc_site_connections"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" ADD CONSTRAINT "gsc_workspace_connections_credential_version_ck" CHECK ("gsc_workspace_connections"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "bing_oauth_sessions" ADD CONSTRAINT "bing_oauth_sessions_credential_version_ck" CHECK ("bing_oauth_sessions"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "notification_endpoints" ADD CONSTRAINT "notification_endpoints_credential_version_ck" CHECK ("notification_endpoints"."credential_version" >= 1);--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD CONSTRAINT "email_oauth_sessions_credential_version_ck" CHECK ("email_oauth_sessions"."credential_version" >= 1);