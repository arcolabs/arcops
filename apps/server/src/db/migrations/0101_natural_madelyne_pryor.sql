CREATE TABLE "employee_inbox_states" (
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"subject_key" text NOT NULL,
	"read_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_inbox_states_pk" PRIMARY KEY("org_id","user_id","subject_key"),
	CONSTRAINT "employee_inbox_states_subject_key_ck" CHECK ("employee_inbox_states"."subject_key" ~ '^(work|alert|report):.+$'),
	CONSTRAINT "employee_inbox_states_subject_key_len_ck" CHECK (length("employee_inbox_states"."subject_key") BETWEEN 8 AND 200)
);
--> statement-breakpoint
ALTER TABLE "employee_inbox_states" ADD CONSTRAINT "employee_inbox_states_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_inbox_states" ADD CONSTRAINT "employee_inbox_states_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_inbox_states" ADD CONSTRAINT "employee_inbox_states_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "employee_inbox_states_user_idx" ON "employee_inbox_states" USING btree ("org_id","user_id","updated_at");
--> statement-breakpoint
-- Existing thread read cursors become Inbox read cursors so Work does not
-- all appear unread on the first load of the new Inbox.
INSERT INTO "employee_inbox_states" ("org_id", "user_id", "site_id", "subject_key", "read_at", "updated_at")
SELECT state.org_id,
       state.user_id,
       state.site_id,
       'work:' || card.work_card_uid,
       state.last_read_at,
       now()
FROM employee_thread_read_states state
JOIN growth_work_cards card
  ON card.site_id = state.site_id
 AND card.thread_id = state.thread_id
WHERE length('work:' || card.work_card_uid) BETWEEN 8 AND 200
ON CONFLICT ("org_id", "user_id", "subject_key") DO NOTHING;