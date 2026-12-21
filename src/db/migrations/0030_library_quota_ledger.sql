CREATE TABLE IF NOT EXISTS "library_quota_ledger" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "asset_id" uuid,
  "asset_version_id" uuid,
  "size_bytes" bigint NOT NULL,
  "state" varchar(16) NOT NULL,
  "shelf_project_id" text,
  "shelf_path" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_library_quota_ledger_state" CHECK ("state" IN ('active', 'trash', 'pending_delete', 'released')),
  CONSTRAINT "chk_library_quota_ledger_size_nonneg" CHECK ("size_bytes" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_library_quota_ledger_version" ON "library_quota_ledger" ("asset_version_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_library_quota_ledger_workspace_state" ON "library_quota_ledger" ("workspace_id", "state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_library_quota_ledger_asset" ON "library_quota_ledger" ("workspace_id", "asset_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "library_quota_reservations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "request_id" varchar(160) NOT NULL,
  "size_bytes" bigint NOT NULL,
  "state" varchar(16) DEFAULT 'held' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_library_quota_reservations_state" CHECK ("state" IN ('held', 'committed', 'released')),
  CONSTRAINT "chk_library_quota_reservations_size_nonneg" CHECK ("size_bytes" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_library_quota_reservations_request" ON "library_quota_reservations" ("workspace_id", "request_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_library_quota_reservations_held" ON "library_quota_reservations" ("workspace_id", "state", "expires_at");
--> statement-breakpoint
-- Backfill: every existing library version is counted once; trashed assets count as `trash`.
INSERT INTO "library_quota_ledger" ("workspace_id", "asset_id", "asset_version_id", "size_bytes", "state", "shelf_project_id", "shelf_path")
SELECT av."workspace_id", av."asset_id", av."id", av."size_bytes",
       CASE WHEN a."trashed" THEN 'trash' ELSE 'active' END,
       av."shelf_project_id", av."shelf_path"
FROM "asset_versions" av
JOIN "assets" a ON a."id" = av."asset_id"
ON CONFLICT ("asset_version_id") DO NOTHING;
