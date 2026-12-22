-- Persist sanitized job failure diagnostics directly on tv_jobs so multi-replica
-- pods and restarts serve failure details via indexed PK lookups without in-memory
-- caches or full-text scans over tv_adapt_sources.
ALTER TABLE tv_jobs ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE tv_jobs ADD COLUMN IF NOT EXISTS error_message text;
