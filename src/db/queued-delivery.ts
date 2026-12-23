import { and, eq, isNull, sql } from 'drizzle-orm';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import type { Database } from './client.ts';
import { asUpdate } from './helpers.ts';
import type { Logger } from '../infra/logger.ts';
import { jobs } from './schema/jobs.ts';

export type RecoverableDelivery = 'export_render' | 'upload_commit' | 'url_fetch' | 'loudness_normalize' | 'freeze_frame';

// Enable on API and workers only after every consumer enforces queuedDeliveryWhere.
// Before rollback, disable on both and drain outstanding deliveries with guarded consumers.
export function exportIngestRecoveryEnabled(): boolean {
  return runtimeEnv.raw('exportIngestRecovery') === '1';
}

/** Admission can SELECT this predicate after a lost reply. Only the worker's UPDATE consumes the claim. */
export function queuedDeliveryWhere(name: RecoverableDelivery, job: { jobId: string; workspaceId: string }) {
  const op = sql`${jobs.inputPayload}->>'operation'`;
  const kind = sql`${jobs.inputPayload}->>'kind'`;
  const upload = name === 'upload_commit';
  // Old project imports use kind, library imports use operation. Every supplied marker must agree.
  const operation = upload || name === 'url_fetch'
    ? sql`(${jobs.stage} in ('queued', ${upload ? 'probing' : 'downloading'})
        and (${op} is not null or ${kind} is not null)
        and (${op} is null or ${op} = ${name})
        and (${kind} is null or ${kind} = ${upload ? 'upload_ticket' : 'url'}))`
    : and(eq(jobs.stage, name === 'export_render' ? 'queued' : name), isNull(op), isNull(kind));
  return and(
    eq(jobs.workspaceId, job.workspaceId), eq(jobs.id, job.jobId),
    eq(jobs.kind, name === 'export_render' ? 'export_render' : 'media_ingest'),
    eq(jobs.state, 'queued'), isNull(jobs.deletedAt), isNull(jobs.terminalAt), operation,
  );
}

// Renew only the current claim. A crashed worker stops renewing, while long downloads and renders
// stay fresh even when their progress is unchanged or the Redis primary has changed.
export function renewDeliveryClaim(db: Database, logger: Logger, jobId: string, claimToken: string) {
  let pending = false;
  let failures = 0;
  let lastSuccess = Date.now();
  return setInterval(async () => {
    if (pending) return;
    pending = true;
    try {
      await db.update(jobs).set(asUpdate(jobs, { updatedAt: sql`now()` }))
        .where(and(eq(jobs.id, jobId), eq(jobs.claimToken, claimToken), eq(jobs.state, 'running'), isNull(jobs.deletedAt)));
      lastSuccess = Date.now();
      failures = 0;
    } catch {
      logger.warn('Delivery heartbeat failed', { jobId, failures: ++failures, lastSuccess });
    } finally {
      pending = false;
    }
  }, 60_000).unref();
}
