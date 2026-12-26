CREATE TABLE "stripe_account_claim_confirmations" (
	"id" serial PRIMARY KEY NOT NULL,
	"intent_id" integer NOT NULL,
	"org_id" text NOT NULL,
	"candidate_id" integer,
	"role" text NOT NULL,
	"confirmation_hash" text NOT NULL,
	"confirmed_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_claim_confirmations_role_ck" CHECK ("stripe_account_claim_confirmations"."role" IN ('source', 'target', 'candidate', 'platform'))
);
--> statement-breakpoint
ALTER TABLE "stripe_account_claim_intents" ADD COLUMN "source_org_id" text;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_confirmations" ADD CONSTRAINT "stripe_account_claim_confirmations_intent_id_stripe_account_claim_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."stripe_account_claim_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_confirmations" ADD CONSTRAINT "stripe_account_claim_confirmations_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_confirmations" ADD CONSTRAINT "stripe_account_claim_confirmations_candidate_id_stripe_account_claim_candidates_id_fk" FOREIGN KEY ("candidate_id") REFERENCES "public"."stripe_account_claim_candidates"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_claim_confirmations_uid_uq" ON "stripe_account_claim_confirmations" USING btree ("intent_id","org_id","role","candidate_id");--> statement-breakpoint
CREATE INDEX "stripe_claim_confirmations_intent_idx" ON "stripe_account_claim_confirmations" USING btree ("intent_id","role");--> statement-breakpoint
ALTER TABLE "stripe_account_claim_intents" ADD CONSTRAINT "stripe_account_claim_intents_source_org_id_organization_id_fk" FOREIGN KEY ("source_org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_intents" ADD CONSTRAINT "stripe_claim_intents_source_org_ck" CHECK ("stripe_account_claim_intents"."mode" <> 'transfer' OR "stripe_account_claim_intents"."source_org_id" IS NOT NULL);