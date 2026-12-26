CREATE TABLE "platform_billing_customers" (
	"org_id" text PRIMARY KEY NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"billing_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_billing_customers_org_customer_uq" UNIQUE("org_id","stripe_customer_id")
);
--> statement-breakpoint
CREATE TABLE "platform_billing_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"stripe_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"event_created_at" timestamp with time zone NOT NULL,
	"livemode" boolean NOT NULL,
	"status" text DEFAULT 'processing' NOT NULL,
	"org_id" text,
	"site_id" integer,
	"stripe_subscription_id" text,
	"payload_json" jsonb,
	"error_code" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "platform_billing_events_status_ck" CHECK ("platform_billing_events"."status" IN ('processing', 'processed', 'ignored', 'failed')),
	CONSTRAINT "platform_billing_events_attempts_ck" CHECK ("platform_billing_events"."attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "platform_product_entitlements" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"plan_code" text DEFAULT 'growth_monthly' NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"stripe_subscription_id" text,
	"stripe_price_id" text,
	"subscription_status" text DEFAULT 'none' NOT NULL,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"past_due_at" timestamp with time zone,
	"grace_until" timestamp with time zone,
	"checkout_attempt" integer DEFAULT 0 NOT NULL,
	"pending_checkout_session_id" text,
	"pending_checkout_expires_at" timestamp with time zone,
	"last_stripe_event_id" text,
	"last_stripe_event_created_at" timestamp with time zone,
	"last_reconciled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_product_entitlements_plan_ck" CHECK ("platform_product_entitlements"."plan_code" = 'growth_monthly'),
	CONSTRAINT "platform_product_entitlements_checkout_attempt_ck" CHECK ("platform_product_entitlements"."checkout_attempt" >= 0),
	CONSTRAINT "platform_product_entitlements_status_ck" CHECK ("platform_product_entitlements"."subscription_status" IN (
      'none', 'trialing', 'active', 'past_due', 'canceled', 'unpaid',
      'incomplete', 'incomplete_expired', 'paused'
    )),
	CONSTRAINT "platform_product_entitlements_period_ck" CHECK ((
      "platform_product_entitlements"."current_period_start" IS NULL AND "platform_product_entitlements"."current_period_end" IS NULL
    ) OR (
      "platform_product_entitlements"."current_period_start" IS NOT NULL
      AND "platform_product_entitlements"."current_period_end" IS NOT NULL
      AND "platform_product_entitlements"."current_period_end" > "platform_product_entitlements"."current_period_start"
    )),
	CONSTRAINT "platform_product_entitlements_grace_ck" CHECK ((
      "platform_product_entitlements"."subscription_status" = 'past_due'
      AND "platform_product_entitlements"."past_due_at" IS NOT NULL
      AND "platform_product_entitlements"."grace_until" IS NOT NULL
      AND "platform_product_entitlements"."grace_until" > "platform_product_entitlements"."past_due_at"
    ) OR (
      "platform_product_entitlements"."subscription_status" <> 'past_due'
      AND "platform_product_entitlements"."past_due_at" IS NULL
      AND "platform_product_entitlements"."grace_until" IS NULL
    )),
	CONSTRAINT "platform_product_entitlements_pending_checkout_ck" CHECK (("platform_product_entitlements"."pending_checkout_session_id" IS NULL) = ("platform_product_entitlements"."pending_checkout_expires_at" IS NULL)),
	CONSTRAINT "platform_product_entitlements_subscription_ck" CHECK ((
      "platform_product_entitlements"."subscription_status" = 'none' AND "platform_product_entitlements"."stripe_subscription_id" IS NULL
    ) OR (
      "platform_product_entitlements"."subscription_status" <> 'none' AND "platform_product_entitlements"."stripe_subscription_id" IS NOT NULL
    ))
);
--> statement-breakpoint
ALTER TABLE "platform_billing_customers" ADD CONSTRAINT "platform_billing_customers_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_billing_events" ADD CONSTRAINT "platform_billing_events_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_product_entitlements" ADD CONSTRAINT "platform_product_entitlements_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_product_entitlements" ADD CONSTRAINT "platform_product_entitlements_customer_fk" FOREIGN KEY ("org_id","stripe_customer_id") REFERENCES "public"."platform_billing_customers"("org_id","stripe_customer_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_billing_customers_stripe_customer_uq" ON "platform_billing_customers" USING btree ("stripe_customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_billing_events_stripe_event_uq" ON "platform_billing_events" USING btree ("stripe_event_id");--> statement-breakpoint
CREATE INDEX "idx_platform_billing_events_received" ON "platform_billing_events" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "idx_platform_billing_events_site_received" ON "platform_billing_events" USING btree ("site_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_product_entitlements_subscription_uq" ON "platform_product_entitlements" USING btree ("stripe_subscription_id") WHERE "platform_product_entitlements"."stripe_subscription_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_platform_product_entitlements_org" ON "platform_product_entitlements" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_platform_product_entitlements_status" ON "platform_product_entitlements" USING btree ("subscription_status");