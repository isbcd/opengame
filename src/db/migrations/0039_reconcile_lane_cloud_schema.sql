-- Reconcile cloud/opendesign schema migrations (0035_workspace_resource_visibility and
-- 0036_reconcile_workflow_apps) for existing lane/opend-8148-od-channels databases.
-- Prior lane builds applied 0035_channels (1798617600000) and 0036_personal_agent (1798704000000)
-- directly after 0034_workflow_apps, advancing Drizzle's watermark to 1798704000000 so
-- 0035_workspace_resource_visibility and 0036_reconcile_workflow_apps would otherwise be skipped.
-- Every statement below is idempotent and rolling-deploy-safe.
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "visibility" varchar(16) DEFAULT 'team' NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "owner_member_id" varchar(128);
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
ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "owner_member_id" varchar(128);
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
UPDATE "assets" AS a
SET "owner_user_id" = w."owner_user_id"
FROM "workspaces" AS w
WHERE a."workspace_id" = w."id"
	AND w."workspace_type" <> 'team'
	AND a."owner_user_id" IS NULL
	AND w."owner_user_id" IS NOT NULL;
--> statement-breakpoint
UPDATE "assets" AS a
SET "owner_user_id" = src."user_id"
FROM (
	SELECT DISTINCT ON (av."asset_id")
		av."asset_id",
		ut."user_id"
	FROM "asset_versions" AS av
	JOIN "upload_tickets" AS ut
		ON ut."workspace_id" = av."workspace_id"
		AND (ut."target_asset_id" = av."asset_id" OR (ut."result_payload"->>'assetId') = av."asset_id"::text)
	WHERE ut."user_id" IS NOT NULL
	ORDER BY av."asset_id", av."created_at" ASC
) AS src
WHERE a."id" = src."asset_id"
	AND a."owner_user_id" IS NULL;
--> statement-breakpoint
UPDATE "assets" AS a
SET "owner_user_id" = src."owner_user_id"
FROM (
	SELECT DISTINCT ON (av."asset_id")
		av."asset_id",
		p."owner_user_id"
	FROM "asset_versions" AS av
	JOIN "projects" AS p
		ON p."workspace_id" = av."workspace_id"
		AND p."id" = av."source_project_id"
	WHERE p."owner_user_id" IS NOT NULL
	ORDER BY av."asset_id", av."created_at" ASC
) AS src
WHERE a."id" = src."asset_id"
	AND a."owner_user_id" IS NULL;
--> statement-breakpoint
UPDATE "assets" AS a
SET "owner_user_id" = src."user_id"
FROM (
	SELECT DISTINCT ON (av."asset_id")
		av."asset_id",
		g."user_id"
	FROM "asset_versions" AS av
	JOIN (
		SELECT "workspace_id", "game_id", MIN("user_id"::text)::uuid AS "user_id"
		FROM "games"
		GROUP BY "workspace_id", "game_id"
		HAVING COUNT(DISTINCT "user_id") = 1
	) AS g
		ON g."workspace_id" = av."workspace_id"
		AND g."game_id" = av."source_game_id"
	WHERE av."source_game_id" IS NOT NULL
	ORDER BY av."asset_id", av."created_at" ASC
) AS src
WHERE a."id" = src."asset_id"
	AND a."owner_user_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN IF NOT EXISTS "visibility" varchar(16) DEFAULT 'private' NOT NULL;
--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN IF NOT EXISTS "owner_member_id" varchar(128);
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
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_games_workspace_game_team" ON "games" USING btree ("workspace_id","game_id") WHERE "visibility" = 'team';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_apps" (
	"slug" varchar(80) PRIMARY KEY NOT NULL,
	"workspace_id" uuid REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"created_by_user_id" uuid REFERENCES "public"."users"("id") ON DELETE set null,
	"name" varchar(200) NOT NULL,
	"headline" varchar(300) NOT NULL DEFAULT '',
	"subtitle" text NOT NULL DEFAULT '',
	"category" varchar(80) NOT NULL DEFAULT 'Custom App',
	"ui_mode" varchar(32) NOT NULL DEFAULT 'schema_form',
	"orchestrator_kind" varchar(32) NOT NULL DEFAULT 'atomic_chain',
	"design_share_slug" varchar(128),
	"config" jsonb NOT NULL DEFAULT '{}'::jsonb,
	"visibility" varchar(32) NOT NULL DEFAULT 'unlisted_link',
	"published" boolean NOT NULL DEFAULT true,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_workflow_apps_workspace" ON "workflow_apps" USING btree ("workspace_id", "updated_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_app_runs" (
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"run_id" varchar(64) NOT NULL,
	"batch_id" varchar(64) NOT NULL,
	"app_slug" varchar(80) NOT NULL,
	"title" varchar(200) NOT NULL,
	"mode" varchar(32) NOT NULL DEFAULT 'auto',
	"status" varchar(32) NOT NULL DEFAULT 'queued',
	"current_step" varchar(64) NOT NULL DEFAULT 'queued',
	"input" jsonb NOT NULL DEFAULT '{}'::jsonb,
	"state" jsonb NOT NULL DEFAULT '{}'::jsonb,
	"actor_snapshot" jsonb,
	"error_message" text,
	"credits_charged" integer NOT NULL DEFAULT 0,
	"lease_owner" varchar(128),
	"lease_until" timestamp with time zone,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pk_workflow_app_runs" PRIMARY KEY("workspace_id", "run_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_workflow_app_runs_owner_app" ON "workflow_app_runs" USING btree ("workspace_id", "user_id", "app_slug", "created_at_ms");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_workflow_app_runs_worker_poll" ON "workflow_app_runs" USING btree ("status", "lease_until", "updated_at_ms");
