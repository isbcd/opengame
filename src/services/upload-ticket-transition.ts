import { and, eq, sql } from 'drizzle-orm';
import type { AuthContext } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate, type TypedUpdateValues } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { QueueService } from '../infra/queues.ts';
import { recoverUploadDispatch } from './upload-dispatch.ts';
import { createLogger } from '../infra/logger.ts';
import { assertTenantScopedKey } from '../infra/storage.ts';

const logger = createLogger();

type Ticket = typeof uploadTickets.$inferSelect;
type Storage = Pick<StoragePort, 'deleteObject' | 'abortMultipartUpload'>;
export type UploadAction =
  | { kind: 'prepare' | 'inspect' | 'complete' | 'checkConfirm' | 'cancel' }
  | { kind: 'confirm'; jobId: string; requestId?: string; name: string; userId: string; parentVersionId?: string; expectedSha256?: string };

function authorize(ticket: Ticket | undefined, ctx: AuthContext) {
  if (!ticket) throw new CloudError('NOT_FOUND', 'Upload ticket not found', { status: 404, applied: false });
  if (ticket.userId && ticket.userId !== ctx.userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new CloudError('FORBIDDEN', 'Upload ticket belongs to another workspace member', { status: 403, applied: false });
  }
  return ticket;
}

async function cleanup(storage: Storage, ticket: Ticket, mode: 'cancel' | 'sweep' | 'settled' | 'assembled') {
  assertTenantScopedKey(ticket.workspaceId, ticket.s3StagingKey);
  const cleanupFailed = () => {
    if (mode === 'settled' || mode === 'assembled') logger.warn('Upload staging cleanup failed', { uploadId: ticket.id });
  };
  const mp = ticket.resultPayload;
  if ((mode === 'cancel' || (mode === 'settled' && !mp?.multipartCompleted)) &&
      mp?.mode === 'multipart' && typeof mp.s3UploadId === 'string') {
    await storage.abortMultipartUpload?.(ticket.s3StagingKey, mp.s3UploadId).catch(cleanupFailed);
  }
  await storage.deleteObject(ticket.s3StagingKey).catch(cleanupFailed);
  if (mode !== 'cancel' && ticket.licenseS3StagingKey) {
    assertTenantScopedKey(ticket.workspaceId, ticket.licenseS3StagingKey);
    await storage.deleteObject(ticket.licenseS3StagingKey).catch(cleanupFailed);
  }
}

type Command = { ctx: AuthContext; action: UploadAction } | { candidate: Ticket; queues?: Pick<QueueService, 'mediaIngest'> };

/** Only an issued ticket belongs to the uploader. Confirmation transfers it to the ingest job.
 * The terminal state trigger settles the reservation in this transaction. Storage never runs under lock. */
export async function transitionUpload(
  db: Database, storage: Storage, id: string, enforce: boolean, command: Command,
) {
  const action = 'action' in command ? command.action : { kind: 'sweep' as const };
  const workspaceId = 'ctx' in command ? command.ctx.workspaceId : command.candidate.workspaceId;
  const match = and(eq(uploadTickets.id, id), eq(uploadTickets.workspaceId, workspaceId));

  // Observe-only cancellation and sweeping have always removed staging before writing the ticket.
  const uploadedCandidate = 'candidate' in command && command.candidate.state === 'uploaded';
  if (!enforce && !uploadedCandidate) {
    if ('candidate' in command) await cleanup(storage, command.candidate, 'sweep');
    else if (action.kind === 'cancel') {
      const [snapshot] = await db.select().from(uploadTickets).where(match).limit(1);
      if (authorize(snapshot, command.ctx).state !== 'committed') await cleanup(storage, snapshot, 'cancel');
    }
  }

  const outcome = await db.transaction(async tx => {
    const missingJobId = uploadedCandidate
      ? await recoverUploadDispatch(tx, command.candidate, { kind: 'sweep', queues: command.queues })
      : undefined;
    const [ticket] = await tx.select().from(uploadTickets).where(match).for('update').limit(1);
    if ('ctx' in command) authorize(ticket, command.ctx);
    const unchanged = { ticket, changed: false, expired: false, remainingMs: 0 };
    if (!ticket) return unchanged;

    const write = async (values: TypedUpdateValues<typeof uploadTickets>) => {
      await tx.update(uploadTickets).set(asUpdate(uploadTickets, { ...values, updatedAt: sql`clock_timestamp()` })).where(match);
      return { ...unchanged, changed: true };
    };
    if (action.kind === 'cancel') {
      if (enforce ? ticket.state !== 'issued' : ticket.state === 'committed') return unchanged;
      return write({ state: 'expired' });
    }
    if (uploadedCandidate && (!missingJobId || ticket.state !== 'uploaded' || ticket.resultPayload?.jobId !== missingJobId)) {
      return unchanged;
    }
    if (ticket.state !== 'issued' && !uploadedCandidate) {
      return { ...unchanged, expired: ticket.state === 'expired' };
    }

    // A projection in SELECT FOR UPDATE can be evaluated before a lock wait. Read the clock
    // in a separate statement and keep the deadline at PostgreSQL's native precision.
    const { rows } = await tx.execute<{ remaining: number }>(sql`
      SELECT extract(epoch FROM (expires_at - clock_timestamp()))::float8 * 1000 AS remaining
      FROM upload_tickets WHERE id = ${id} AND workspace_id = ${workspaceId}
    `);
    const remainingMs = rows[0].remaining;
    // Observe-only mode checks multipart validity at admission, as before. With a hold,
    // the post-storage decision must independently pass the locked deadline check.
    if (remainingMs <= 0 && (enforce || action.kind !== 'complete')) {
      if (missingJobId) {
        const [failed] = await tx.update(jobs).set(asUpdate(jobs, {
          state: 'failed', stage: 'failed', errorCode: 'QUEUE_ENQUEUE_FAILED',
          errorMessage: 'Upload expired before queue delivery', terminalAt: sql`now()`, updatedAt: sql`now()`,
        })).where(and(
          eq(jobs.id, missingJobId), eq(jobs.workspaceId, workspaceId), eq(jobs.state, 'queued'),
          eq(jobs.kind, 'media_ingest'), sql`${jobs.inputPayload}->>'uploadId' = ${id}`,
          sql`${jobs.inputPayload}->>'operation' = 'upload_commit'`,
        )).returning({ id: jobs.id });
        if (!failed) return unchanged;
      }
      const settle = enforce || action.kind === 'sweep' || action.kind === 'checkConfirm';
      return { ...(settle ? await write({ state: 'expired' }) : unchanged), expired: true };
    }
    if (action.kind === 'complete') {
      return write({ resultPayload: { ...ticket.resultPayload, multipartCompleted: true } });
    }
    if (action.kind !== 'confirm') return { ...unchanged, remainingMs };
    const { jobId, name, requestId } = action;
    await tx.insert(jobs).values(asInsert(jobs, {
      id: jobId, workspaceId, projectId: ticket.targetProjectId, kind: 'media_ingest',
      state: 'queued', stage: 'queued', progress: 0, requestId: requestId ?? null,
      inputPayload: {
        operation: 'upload_commit', source: ticket.resultPayload?.source === 'mcp_upload' ? 'mcp_upload' : 'web_upload',
        userId: action.userId, parentVersionId: action.parentVersionId, expectedSha256: action.expectedSha256,
        uploadId: id, purpose: ticket.purpose, name, targetAssetId: ticket.targetAssetId,
        targetProjectId: ticket.targetProjectId, targetPath: ticket.targetPath,
      },
    }));
    // A successful HEAD may precede the assembler's return from storage. Preserve the
    // completion receipt when confirmation wins that race, along with the ingest job ID.
    const assembled = enforce && ticket.resultPayload?.mode === 'multipart';
    return write({ state: 'uploaded', resultPayload: {
      ...ticket.resultPayload, ...(assembled ? { multipartCompleted: true } : {}), jobId,
    } });
  });

  const { ticket, changed, expired } = outcome;
  if ((enforce || uploadedCandidate) && changed && (expired || action.kind === 'cancel')) {
    await cleanup(storage, ticket, 'settled');
  } else if (enforce && (expired || ticket.state === 'failed') && action.kind === 'complete') {
    // A cancellation may have deleted staging before the in-flight assembly created the object.
    await cleanup(storage, ticket, 'assembled');
  }
  if (action.kind === 'sweep' || action.kind === 'cancel') return outcome;
  if (action.kind === 'checkConfirm' || action.kind === 'confirm') {
    if (expired) throw new CloudError('INVALID_ARGUMENT', 'Upload ticket has expired', { status: 410, applied: false });
    if (ticket.state === 'failed') {
      throw new CloudError('INVALID_ARGUMENT', ticket.error ?? 'Upload ticket has already failed', { status: 400, applied: false });
    }
  } else {
    const replay = action.kind === 'inspect' && ticket.resultPayload?.multipartCompleted &&
      (!enforce || ['uploaded', 'processing', 'committed'].includes(ticket.state));
    if ((expired || ticket.state !== 'issued') && !replay) {
      throw new CloudError('INVALID_ARGUMENT', 'Upload ticket is expired or no longer active', { status: 410, applied: false });
    }
  }
  return outcome;
}
