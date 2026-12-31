UPDATE "inbox_threads" AS t
   SET "status" = 'closed',
       "snoozed_until" = NULL
  FROM (
    SELECT "id"
      FROM (
        SELECT
          "id",
          ROW_NUMBER() OVER (
            PARTITION BY "site_id", "tg_bot_id", "tg_chat_id", COALESCE("tg_topic_id", 0), "tg_user_id"
            ORDER BY "last_message_at" DESC, "id" DESC
          ) AS rn
        FROM "inbox_threads"
        WHERE "channel" = 'telegram'
          AND "status" IN ('open', 'waiting', 'snoozed')
          AND "tg_user_id" IS NOT NULL
      ) ranked
     WHERE ranked.rn > 1
  ) dup
 WHERE t."id" = dup."id";--> statement-breakpoint
DROP INDEX IF EXISTS "inbox_threads_tg_active_user_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_threads_tg_active_user_uq" ON "inbox_threads" USING btree ("site_id","tg_bot_id","tg_chat_id",COALESCE("tg_topic_id", 0),"tg_user_id") WHERE "inbox_threads"."channel" = 'telegram' AND "inbox_threads"."status" IN ('open', 'waiting', 'snoozed') AND "inbox_threads"."tg_user_id" IS NOT NULL;
