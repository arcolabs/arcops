ALTER TABLE "stripe_provider_connections" DROP CONSTRAINT "stripe_provider_connections_status_ck";--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" DROP CONSTRAINT "gsc_workspace_connections_status_ck";--> statement-breakpoint
ALTER TABLE "bing_provider_connections" DROP CONSTRAINT "bing_provider_connections_status_ck";--> statement-breakpoint
ALTER TABLE "email_provider_connections" DROP CONSTRAINT "email_provider_connections_status_ck";--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ALTER COLUMN "refresh_token" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD COLUMN "authorization_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD COLUMN "disconnected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "stripe_provider_connections" ADD CONSTRAINT "stripe_provider_connections_status_ck" CHECK ("stripe_provider_connections"."status" IN ('active', 'error', 'reconnect_required', 'disconnecting', 'revocation_failed', 'disconnected'));--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD CONSTRAINT "gsc_site_connections_authorization_version_ck" CHECK ("gsc_site_connections"."authorization_version" >= 1);--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD CONSTRAINT "gsc_site_connections_status_ck" CHECK ("gsc_site_connections"."status" IN ('active', 'disconnecting', 'revocation_failed', 'disconnected'));--> statement-breakpoint
ALTER TABLE "gsc_site_connections" ADD CONSTRAINT "gsc_site_connections_active_credentials_ck" CHECK ("gsc_site_connections"."status" <> 'active' OR "gsc_site_connections"."refresh_token" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" ADD CONSTRAINT "gsc_workspace_connections_status_ck" CHECK ("gsc_workspace_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected'));--> statement-breakpoint
ALTER TABLE "bing_provider_connections" ADD CONSTRAINT "bing_provider_connections_status_ck" CHECK ("bing_provider_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected'));--> statement-breakpoint
ALTER TABLE "email_provider_connections" ADD CONSTRAINT "email_provider_connections_status_ck" CHECK ("email_provider_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected'));