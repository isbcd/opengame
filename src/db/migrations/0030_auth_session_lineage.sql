-- Writers can reach workspace foreign keys in different orders. A failed attempt releases every partial lock.
DO $lock$
DECLARE
  deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE assets, asset_versions, upload_tickets IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      IF to_regclass('public.library_quota_ledger') IS NOT NULL THEN
        LOCK TABLE library_quota_ledger IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      END IF;
      IF to_regclass('public.library_quota_reservations') IS NOT NULL THEN
        LOCK TABLE library_quota_reservations IN ACCESS EXCLUSIVE MODE NOWAIT;
      END IF;
      LOCK TABLE auth_sessions IN ACCESS EXCLUSIVE MODE NOWAIT;
      LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      LOCK TABLE workspaces IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() >= deadline THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.025);
  END LOOP;
END;
$lock$;
--> statement-breakpoint
-- Merged-site sign-in lineage: a merged-host session handed off from an application-host session records that root
-- session's id (and the root records its own), so either side's sign-out revokes both. Additive and nullable; only
-- written while APP_MERGED_SITE_ORIGIN is set. Rolling back the code leaves the column unused.
ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "lineage_root" uuid;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_auth_sessions_lineage_root" ON "auth_sessions" USING btree ("lineage_root") WHERE "lineage_root" IS NOT NULL;
