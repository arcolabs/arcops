CREATE TABLE "translation_executor_presence" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	CONSTRAINT "translation_executor_presence_singleton_ck" CHECK ("translation_executor_presence"."id" = 1),
	CONSTRAINT "translation_executor_presence_state_ck" CHECK (("translation_executor_presence"."state" = 'ready' AND "translation_executor_presence"."reason" IS NULL) OR ("translation_executor_presence"."state" = 'blocked' AND "translation_executor_presence"."reason" IS NOT NULL AND "translation_executor_presence"."reason" IN ('quota_exhausted','quota_unavailable','provider_auth','provider_unavailable','executor_unavailable')))
);
