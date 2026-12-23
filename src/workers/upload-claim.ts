import type { Job } from 'bullmq';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { CloudError } from '../contracts/errors.ts';
import type { MediaIngestPayloadMap } from '../contracts/jobs.ts';
import type { DbExecutor } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import { publicUploadResult } from '../services/upload-cleanup.ts';
import type { MediaIngestDeps } from './media-ingest.ts';
import { TerminalMediaJobError } from './media-job-failure.ts';

export function mediaIngestAttempt(job: Pick<Job, 'attemptsMade' | 'opts' | 'stalledCounter'>) {
  return {
    isFinalAttempt: job.attemptsMade + 1 >= (job.opts?.attempts ?? 1),
    recoveringStalledUpload: job.stalledCounter > 0,
  };
}

type Upload = MediaIngestPayloadMap['upload_commit'];
type Claim = { ticket: typeof uploadTickets.$inferSelect } | { result: Record<string, unknown> };

export async function claimUpload(deps: MediaIngestDeps, p: Upload, claimToken: string): Promise<Claim> {
  const scope = and(eq(uploadTickets.id, p.uploadId), eq(uploadTickets.workspaceId, p.workspaceId));
  return deps.db.transaction(async tx => {
    const [ticket] = await tx.select().from(uploadTickets).where(scope).for('update');
    if (!ticket) throw new CloudError('NOT_FOUND', 'Upload ticket not found', { status: 404 });
    if (ticket.state === 'committed') return { result: publicUploadResult(ticket.resultPayload) ?? {} };
    const enforce = deps.libraryQuotaHardBlockEnabled && ticket.purpose === 'library_asset';
    if (enforce && (ticket.resultPayload?.jobId !== p.jobId || !['uploaded', 'processing'].includes(ticket.state))) {
      const message = ticket.error ?? 'Upload ticket is no longer active';
      throw new TerminalMediaJobError(message, new CloudError('INVALID_ARGUMENT', message, { status: 410 }), true);
    }

    const now = new Date();
    const [claimed] = await tx.update(jobs).set(asUpdate(jobs, {
      state: 'running', stage: 'probing', progress: 20, workerId: deps.workerId, claimToken, startedAt: now, updatedAt: now,
    })).where(and(
      eq(jobs.workspaceId, p.workspaceId), eq(jobs.id, p.jobId), eq(jobs.kind, 'media_ingest'),
      sql`${jobs.inputPayload}->>'uploadId' = ${p.uploadId}`,
      deps.recoveringStalledUpload ? inArray(jobs.state, ['queued', 'running']) : eq(jobs.state, 'queued'),
    )).returning({ id: jobs.id });
    if (!claimed) {
      const [job] = await tx.select().from(jobs).where(and(eq(jobs.id, p.jobId), eq(jobs.workspaceId, p.workspaceId)));
      if (job?.state === 'running') return { result: { state: 'processing' } };
      throw new TerminalMediaJobError('Upload job is no longer active', undefined, true);
    }

    // Check the database clock after both lock waits. A retry already owns processing.
    const [started] = await tx.update(uploadTickets).set(asUpdate(uploadTickets, { state: 'processing', updatedAt: now }))
      .where(and(scope, enforce && ticket.state === 'uploaded' ? gt(uploadTickets.expiresAt, sql`clock_timestamp()`) : undefined))
      .returning({ id: uploadTickets.id });
    if (!started) throw new CloudError('INVALID_ARGUMENT', 'Upload ticket has expired', { status: 410 });
    return { ticket };
  });
}

// Match the ticket -> job lock order used by claim and failure settlement.
export async function lockUploadClaim(tx: DbExecutor, workspaceId: string, uploadId: string, jobId: string, token: string) {
  await tx.execute(sql`SELECT id FROM upload_tickets WHERE workspace_id = ${workspaceId}
    AND id = ${uploadId} FOR UPDATE`);
  const owner = await tx.execute(sql`SELECT id FROM jobs WHERE workspace_id = ${workspaceId}
    AND id = ${jobId} AND state = 'running' AND claim_token = ${token} FOR UPDATE`);
  if (owner.rowCount === 0) throw new TerminalMediaJobError('Upload claim superseded', undefined, false);
}
