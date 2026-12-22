ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "visibility" varchar(16) DEFAULT 'team' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint WHERE conname = 'chk_projects_visibility'
	) THEN
		ALTER TABLE "projects" ADD CONSTRAINT "chk_projects_visibility" CHECK ("projects"."visibility" IN ('private', 'team'));
	END IF;
END $$;
--> statement-breakpoint
UPDATE "projects" AS p
SET "visibility" = 'private'
FROM "workspaces" AS w
WHERE p."workspace_id" = w."id"
	AND w."workspace_type" <> 'team'
	AND p."visibility" <> 'private';
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "owner_user_id" uuid;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "visibility" varchar(16) DEFAULT 'team' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint WHERE conname = 'assets_owner_user_id_users_id_fk'
	) THEN
		ALTER TABLE "assets" ADD CONSTRAINT "assets_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint WHERE conname = 'chk_assets_visibility'
	) THEN
		ALTER TABLE "assets" ADD CONSTRAINT "chk_assets_visibility" CHECK ("assets"."visibility" IN ('private', 'team'));
	END IF;
END $$;
--> statement-breakpoint
UPDATE "assets" AS a
SET "visibility" = 'private'
FROM "workspaces" AS w
WHERE a."workspace_id" = w."id"
	AND w."workspace_type" <> 'team'
	AND a."visibility" <> 'private';
--> statement-breakpoint
-- Historical games were isolated per (workspace_id, user_id); keep the DB default 'private' so
-- legacy team games and writes from older rolling-deploy pods never leak to teammates (OPEND-8266 review #10).
-- New app code explicitly writes visibility = 'team' for newly created team-workspace games.
ALTER TABLE "games" ADD COLUMN IF NOT EXISTS "visibility" varchar(16) DEFAULT 'private' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint WHERE conname = 'chk_games_visibility'
	) THEN
		ALTER TABLE "games" ADD CONSTRAINT "chk_games_visibility" CHECK ("games"."visibility" IN ('private', 'team'));
	END IF;
END $$;
--> statement-breakpoint
UPDATE "games" AS g
SET "visibility" = 'private'
FROM "workspaces" AS w
WHERE g."workspace_id" = w."id"
	AND w."workspace_type" <> 'team'
	AND g."visibility" <> 'private';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_games_workspace_visibility" ON "games" USING btree ("workspace_id","visibility","game_id");
