DELETE FROM "notification_endpoints" WHERE "transport" = 'multica';
--> statement-breakpoint
ALTER TABLE "sites" DROP COLUMN "multica_project_id";
