ALTER TABLE "issue_actions" ADD COLUMN "site_id" integer;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD COLUMN "inbox_thread_id" integer;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD COLUMN "context_node_id" integer;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD CONSTRAINT "issue_actions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD CONSTRAINT "issue_actions_inbox_thread_id_inbox_threads_id_fk" FOREIGN KEY ("inbox_thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_actions_site" ON "issue_actions" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_agent_actions_inbox_thread" ON "issue_actions" USING btree ("inbox_thread_id");--> statement-breakpoint
CREATE INDEX "idx_agent_actions_context_node" ON "issue_actions" USING btree ("context_node_id");