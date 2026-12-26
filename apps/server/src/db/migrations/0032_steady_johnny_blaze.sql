CREATE TABLE "account_deletion_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"idempotency_key_hash" text NOT NULL,
	"better_auth_user_id" text NOT NULL,
	"workspace_ids" jsonb NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "account_deletion_requests_state_chk" CHECK ("account_deletion_requests"."state" IN ('processing', 'completed'))
);
--> statement-breakpoint
ALTER TABLE "invitation" DROP CONSTRAINT "invitation_inviter_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "invitation" DROP CONSTRAINT "invitation_invited_by_user_id_fk";
--> statement-breakpoint
ALTER TABLE "invitation" DROP CONSTRAINT "invitation_used_by_user_id_fk";
--> statement-breakpoint
ALTER TABLE "inbox_drafts" ALTER COLUMN "author_user_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "account_deletion_requests_idempotency_uq" ON "account_deletion_requests" USING btree ("idempotency_key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "account_deletion_requests_subject_uq" ON "account_deletion_requests" USING btree ("better_auth_user_id");--> statement-breakpoint
CREATE INDEX "account_deletion_requests_created_idx" ON "account_deletion_requests" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_invited_by_user_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_used_by_user_id_fk" FOREIGN KEY ("used_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE FUNCTION "assert_workspace_has_owner"() RETURNS trigger AS $$
BEGIN
	IF TG_OP <> 'INSERT'
		AND EXISTS (SELECT 1 FROM organization WHERE id = OLD.organization_id)
		AND NOT EXISTS (
			SELECT 1 FROM member
			WHERE organization_id = OLD.organization_id AND role = 'owner'
		) THEN
		RAISE EXCEPTION 'workspace % must retain an owner', OLD.organization_id
			USING ERRCODE = '23514';
	END IF;

	IF TG_OP <> 'DELETE'
		AND EXISTS (SELECT 1 FROM organization WHERE id = NEW.organization_id)
		AND NOT EXISTS (
			SELECT 1 FROM member
			WHERE organization_id = NEW.organization_id AND role = 'owner'
		) THEN
		RAISE EXCEPTION 'workspace % must retain an owner', NEW.organization_id
			USING ERRCODE = '23514';
	END IF;

	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "member_workspace_owner_guard"
AFTER INSERT OR UPDATE OR DELETE ON "member"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "assert_workspace_has_owner"();
