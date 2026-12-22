CREATE OR REPLACE FUNCTION "library_quota_sync_upload_ticket"() RETURNS trigger AS $$
BEGIN
  UPDATE "library_quota_reservations"
  SET "state" = CASE WHEN NEW."state" = 'committed' THEN 'committed' ELSE 'released' END, "updated_at" = now()
  WHERE "workspace_id" = NEW."workspace_id" AND "state" = 'active'
    AND (
      "request_id" = 'upload:' || NEW."id"::text
      -- A committed project upload still needs its hold until library_copy finishes.
      OR (NEW."state" IN ('failed', 'expired') AND "request_id" = 'project-upload:' || NEW."id"::text)
    );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
