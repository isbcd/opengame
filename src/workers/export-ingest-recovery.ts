import { and, eq, inArray, sql } from 'drizzle-orm';
import { isUuid } from '../../shared/project-validation.ts';
import type { JobProgressEvent, ProjectEvent } from '../contracts/events.ts';
import { exportRenderPayloadSchema, mediaIngestJobSchemas } from '../contracts/jobs.ts';
import { asUpdate } from '../db/helpers.ts';
import type { RecoverableDelivery } from '../db/queued-delivery.ts';
import type { DbTransaction } from '../db/client.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { idempotencyReceipts, jobs } from '../db/schema/jobs.ts';
import { defaultMediaIngestPriority } from '../infra/queues.ts';
import { settleLibraryCopyReservation } from '../services/library-quota-ledger.ts';

type Row = Pick<typeof jobs.$inferSelect,
  'id' | 'state' | 'kind' | 'workspaceId' | 'projectId' | 'versionId' | 'revision' | 'workId' | 'requestId' | 'stage' | 'inputPayload'>;

function ingestName(row: Omit<Row, 'state'>): Exclude<RecoverableDelivery, 'export_render'> | undefined {
  if (row.stage === 'freeze_frame' || row.stage === 'loudness_normalize') return row.stage;
  const { operation, kind } = row.inputPayload;
  if (operation === 'upload_commit' || kind === 'upload_ticket') return 'upload_commit';
  if (operation === 'url_fetch' || kind === 'url') return 'url_fetch';
}

export function restoreDelivery(row: Omit<Row, 'state'>) {
  const identity = { jobId: row.id, workspaceId: row.workspaceId };
  const input = row.inputPayload;
  if (row.kind === 'export_render') {
    const parsed = exportRenderPayloadSchema.safeParse({
      ...input, ...identity, projectId: row.projectId, versionId: row.versionId,
      revision: row.revision, workId: row.workId ?? undefined,
    });
    if (parsed.success) return { name: 'export_render' as const, data: parsed.data, priority: 1 };
    return;
  }

  const name = ingestName(row);
  if (!name) return;
  const projectImport = input.kind === 'upload_ticket' || input.kind === 'url';
  if (projectImport && (!row.projectId || !input.targetPath)) return;
  if (input.targetProjectId && input.targetProjectId !== row.projectId) return;
  if (input.purpose === 'project_asset' && !row.projectId) return;
  // Legacy library rows omitted caller-supplied version and content checks. Never drop them on replay.
  if (input.operation && !('parentVersionId' in input)) return;
  const fields = Object.fromEntries(Object.entries(input).filter(([, value]) => value != null));
  const parsed = mediaIngestJobSchemas[name].safeParse({
    ...fields, ...identity, projectId: row.projectId, requestId: row.requestId ?? undefined,
    targetProjectId: row.projectId ?? undefined, purpose: projectImport ? 'project_asset' : input.purpose,
  });
  if (parsed.success) return { name, data: parsed.data, priority: defaultMediaIngestPriority(name) };
}

// Called after the locked recheck. Never replay a job whose worker may have committed external writes.
export async function failMissingDelivery(tx: DbTransaction, row: Row): Promise<{ job: JobProgressEvent; project?: Extract<ProjectEvent, { type: 'media-ingest-status' }> }> {
  const name = row.kind === 'export_render' ? 'export_render' : ingestName(row);
  const stalled = row.state === 'running';
  const errorCode = stalled ? 'WORKER_STALLED' : 'QUEUE_ENQUEUE_FAILED';
  const lostMessage = name === 'export_render'
    ? 'Render worker disconnected before finishing the export.'
    : 'Media worker stalled before task completion';
  const message = stalled ? lostMessage : name && {
    export_render: 'Failed to enqueue render job',
    upload_commit: 'Failed to enqueue upload_commit job',
    url_fetch: 'Failed to enqueue url_fetch job',
    loudness_normalize: 'Failed to enqueue loudness_normalize job',
    freeze_frame: 'Failed to enqueue freeze_frame job',
  }[name];
  const now = new Date();
  await tx.update(jobs).set(asUpdate(jobs, {
    state: 'failed', stage: 'failed', failureStage: stalled ? row.stage : 'enqueue', errorCode, claimToken: null, workerId: null,
    errorMessage: message, terminalAt: now, updatedAt: now,
  })).where(and(eq(jobs.workspaceId, row.workspaceId), eq(jobs.id, row.id), eq(jobs.state, row.state)));
  const uploadId = row.inputPayload.uploadId;
  if (name === 'upload_commit' && isUuid(uploadId)) {
    const [failed] = await tx.update(uploadTickets).set(asUpdate(uploadTickets, { state: 'failed', error: message, updatedAt: now })).where(and(
      eq(uploadTickets.workspaceId, row.workspaceId), eq(uploadTickets.id, uploadId),
      inArray(uploadTickets.state, ['uploaded', 'processing']),
      sql`coalesce(${uploadTickets.resultPayload}->>'jobId', ${row.id}) = ${row.id}`,
    )).returning({ id: uploadTickets.id });
    if (failed) await settleLibraryCopyReservation(tx, row.workspaceId, uploadId, 'released');
  }
  if (name === 'url_fetch') {
    await settleLibraryCopyReservation(tx, row.workspaceId, row.id, 'released');
    if (row.requestId) await tx.delete(idempotencyReceipts).where(and(
      eq(idempotencyReceipts.workspaceId, row.workspaceId), eq(idempotencyReceipts.scope, 'asset:url_fetch'),
      eq(idempotencyReceipts.requestId, row.requestId), eq(idempotencyReceipts.resourceId, row.id),
    ));
  }
  const job: JobProgressEvent = {
    jobId: row.id, workspaceId: row.workspaceId, projectId: row.projectId, kind: row.kind,
    state: 'failed', stage: 'failed', progress: 0, errorCode, errorMessage: message, ts: now.getTime(),
  };
  if (!row.projectId || (name !== 'upload_commit' && name !== 'url_fetch')) return { job };
  const input = row.inputPayload;
  return { job, project: {
    type: 'media-ingest-status', workspaceId: row.workspaceId, projectId: row.projectId, jobId: row.id,
    state: 'failed', stage: 'failed', error: message, ts: job.ts,
    filename: typeof input.name === 'string' ? input.name : '',
    ...(typeof input.targetPath === 'string' ? { targetPath: input.targetPath } : {}),
    ...(isUuid(uploadId) ? { ticketId: uploadId } : {}),
    source: name === 'url_fetch' ? 'mcp_url' : input.kind === 'upload_ticket' || input.source === 'mcp_upload' ? 'mcp_upload' : 'web_upload',
  } };
}
