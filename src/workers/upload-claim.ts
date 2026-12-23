import { and, eq, gt, sql } from 'drizzle-orm';
import { CloudError } from '../contracts/errors.ts';
import type { MediaIngestPayloadMap } from '../contracts/jobs.ts';
import type { DbExecutor } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import { settleLibraryQuotaReservation } from '../services/library-quota-ledger.ts';
import { notifyImportFailure } from './media-import-failure.ts';
import type { MediaIngestDeps } from './media-ingest.ts';
import { TerminalMediaJobError } from './media-job-failure.ts';

type Upload = MediaIngestPayloadMap['upload_commit'];
type Ticket = typeof uploadTickets.$inferSelect;
type Claim = { ticket: Ticket } | { result: Record<string, unknown> };

const ticketScope = (p: Upload) => and(eq(uploadTickets.id, p.uploadId), eq(uploadTickets.workspaceId, p.workspaceId));
const jobScope = (p: Upload) => and(eq(jobs.id, p.jobId), eq(jobs.workspaceId, p.workspaceId));

async function startJob(db: DbExecutor, p: Upload, workerId: string, claimToken: string, now: Date) {
  await db.update(jobs).set(asUpdate(jobs, {
    state: 'running', stage: 'probing', progress: 20, workerId, claimToken, startedAt: now, updatedAt: now,
  })).where(jobScope(p));
}

export async function claimObservedUpload(deps: MediaIngestDeps, p: Upload, claimToken: string): Promise<Claim> {
  const [ticket] = await deps.db.select().from(uploadTickets).where(ticketScope(p)).limit(1);
  if (!ticket) throw new CloudError('NOT_FOUND', `Upload ticket ${p.uploadId} not found`, { status: 404 });
  if (ticket.state === 'committed' && ticket.resultPayload) return { result: ticket.resultPayload };
  const now = new Date();
  await deps.db.update(uploadTickets).set(asUpdate(uploadTickets, { state: 'processing', updatedAt: now })).where(ticketScope(p));
  await startJob(deps.db, p, deps.workerId, claimToken, now);
  return { ticket };
}

export async function claimReservedUpload(deps: MediaIngestDeps, p: Upload, claimToken: string): Promise<Claim> {
  const outcome = await deps.db.transaction<Claim | { message: string }>(async tx => {
    const [ticket] = await tx.select().from(uploadTickets).where(ticketScope(p)).for('update');
    const [job] = await tx.select().from(jobs).where(jobScope(p)).for('update');
    if (!job || job.kind !== 'media_ingest' || job.inputPayload.uploadId !== p.uploadId) {
      throw new TerminalMediaJobError('Upload job does not match its ticket', undefined, true);
    }
    if (job.state === 'completed') return { result: job.resultJson ?? {} };
    if (job.state === 'failed' || job.state === 'cancelled' || job.state === 'cancelling') {
      const message = job.errorMessage ?? 'Upload ticket is no longer active';
      throw new TerminalMediaJobError(message, new CloudError('INVALID_ARGUMENT', message, { status: 410 }), true);
    }
    const owned = ticket && (!ticket.resultPayload?.jobId || ticket.resultPayload.jobId === p.jobId);
    if (owned && ticket.state === 'processing' && job.state === 'running' && !deps.recoveringStalledUpload) {
      return { result: { state: 'processing' } };
    }

    // A SELECT projection may run before the lock wait. Only the subsequent UPDATE
    // checks the deadline. A retry or an MCP pre-claim already owns processing.
    const pending = owned && ticket.state === 'uploaded';
    const [claimed] = pending
      ? await tx.update(uploadTickets).set(asUpdate(uploadTickets, { state: 'processing', updatedAt: sql`clock_timestamp()` }))
        .where(and(ticketScope(p), gt(uploadTickets.expiresAt, sql`clock_timestamp()`))).returning({ id: uploadTickets.id })
      : [];
    if (claimed || (owned && ticket.state === 'processing')) {
      await startJob(tx, p, deps.workerId, claimToken, new Date());
      return { ticket };
    }

    // Leave elapsed uploaded rows visible to the existing staging sweeper.
    if (pending) {
      const prefix = ticket.purpose === 'project_asset' ? 'project-upload' : 'upload';
      await settleLibraryQuotaReservation(tx, p.workspaceId, `${prefix}:${ticket.id}`, 'released');
    }
    const message = ticket?.state === 'expired' || pending
      ? 'Upload ticket has expired' : 'Upload ticket is no longer active';
    const now = new Date();
    await tx.update(jobs).set(asUpdate(jobs, {
      state: 'failed', stage: 'failed', failureStage: 'upload_commit', errorCode: 'INVALID_ARGUMENT',
      errorMessage: message, terminalAt: now, updatedAt: now,
    })).where(jobScope(p));
    return { message };
  });
  if ('message' in outcome) {
    await notifyImportFailure(deps, p, 'INVALID_ARGUMENT', outcome.message);
    throw new TerminalMediaJobError(outcome.message, new CloudError('INVALID_ARGUMENT', outcome.message, { status: 410 }), true);
  }
  return outcome;
}
