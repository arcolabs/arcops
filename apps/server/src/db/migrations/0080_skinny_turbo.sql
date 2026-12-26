ALTER TABLE "agent_runs" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "untrusted_touched" boolean DEFAULT false NOT NULL;