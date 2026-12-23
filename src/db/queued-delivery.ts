import { and, eq, isNull, sql } from 'drizzle-orm';
import { jobs } from './schema/jobs.ts';

export type RecoverableDelivery = 'export_render' | 'upload_commit' | 'url_fetch' | 'loudness_normalize' | 'freeze_frame';

/** Admission can SELECT this predicate after a lost reply. Only the worker's UPDATE consumes the claim. */
export function queuedDeliveryWhere(name: RecoverableDelivery, job: { jobId: string; workspaceId: string }) {
  const operation = name === 'upload_commit' || name === 'url_fetch'
    ? sql`(${jobs.inputPayload}->>'operation' = ${name}
        or ${jobs.inputPayload}->>'kind' = ${name === 'upload_commit' ? 'upload_ticket' : 'url'})`
    : name === 'export_render' ? undefined : eq(jobs.stage, name);
  return and(
    eq(jobs.workspaceId, job.workspaceId), eq(jobs.id, job.jobId),
    eq(jobs.kind, name === 'export_render' ? 'export_render' : 'media_ingest'),
    eq(jobs.state, 'queued'), isNull(jobs.deletedAt), isNull(jobs.terminalAt), operation,
  );
}
