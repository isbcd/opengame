-- A failed attempt must release every partial lock before retrying, regardless of writer order.
DO $lock$
DECLARE
  deadline timestamptz := clock_timestamp() + interval '5 seconds';
  target text;
BEGIN
  LOOP
    BEGIN
      FOREACH target IN ARRAY ARRAY['assets', 'asset_versions', 'upload_tickets', 'library_quota_ledger', 'workspaces'] LOOP
        IF to_regclass('public.' || target) IS NOT NULL THEN
          EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE NOWAIT', target);
        END IF;
      END LOOP;
      FOREACH target IN ARRAY ARRAY['library_quota_reservations'] LOOP
        IF to_regclass('public.' || target) IS NOT NULL THEN
          EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE NOWAIT', target);
        END IF;
      END LOOP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() >= deadline THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.010);
  END LOOP;
END;
$lock$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "library_quota_sync_upload_ticket"() RETURNS trigger AS $$
BEGIN
  UPDATE "library_quota_reservations"
  SET "state" = CASE WHEN NEW."state" = 'committed' THEN 'committed' ELSE 'released' END, "updated_at" = now()
  WHERE "workspace_id" = NEW."workspace_id" AND "state" = 'active'
    AND (
      "request_id" = 'upload:' || NEW."id"::text
      -- A committed project upload still needs its hold until library_copy finishes.
      OR (OLD."state" <> 'committed' AND NEW."state" IN ('failed', 'expired') AND "request_id" = 'project-upload:' || NEW."id"::text)
    );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
-- A pre-cutover writer may have finished under the old trigger while the lock group retried.
UPDATE "library_quota_reservations" r
SET "state" = 'released', "updated_at" = now()
FROM "upload_tickets" t
WHERE r."state" = 'active'
  AND r."workspace_id" = t."workspace_id"
  AND r."request_id" = 'project-upload:' || t."id"::text
  AND t."state" IN ('failed', 'expired');
