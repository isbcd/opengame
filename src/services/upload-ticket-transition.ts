import { and, eq, sql } from 'drizzle-orm';
import type { AuthContext } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate, type TypedUpdateValues } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import { createLogger } from '../infra/logger.ts';
import { assertTenantScopedKey } from '../infra/storage.ts';

const logger = createLogger();

type Ticket = typeof uploadTickets.$inferSelect;
type Storage = Pick<StoragePort, 'deleteObject' | 'abortMultipartUpload'>;
export type UploadAction =
  | { kind: 'prepare' | 'inspect' | 'complete' | 'checkConfirm' | 'cancel' }
  | { kind: 'confirm'; jobId: string; requestId?: string; name: string };

function authorize(ticket: Ticket | undefined, ctx: AuthContext) {
  if (!ticket) throw new CloudError('NOT_FOUND', 'Upload ticket not found', { status: 404, applied: false });
  if (ticket.userId && ticket.userId !== ctx.userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new CloudError('FORBIDDEN', 'Upload ticket belongs to another workspace member', { status: 403, applied: false });
  }
  return ticket;
}

async function cleanup(storage: Storage, ticket: Ticket, mode: 'cancel' | 'settled' | 'assembled') {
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

type Command = { ctx: AuthContext; action: UploadAction } | { candidate: Ticket };

/** Only an issued ticket belongs to the uploader. Confirmation transfers it to the ingest job.
 * The terminal state trigger settles the reservation in this transaction. Storage never runs under lock. */
export async function transitionUpload(
  db: Database, storage: Storage, id: string, enforce: boolean, command: Command,
) {
  const action = 'action' in command ? command.action : { kind: 'sweep' as const };
  const workspaceId = 'ctx' in command ? command.ctx.workspaceId : command.candidate.workspaceId;
  const match = and(eq(uploadTickets.id, id), eq(uploadTickets.workspaceId, workspaceId));

  // Preserve the original unlocked admission checks, error precedence and storage order
  // when enforcement is off. Confirmation and completion still serialize their final writes.
  if (!enforce && 'ctx' in command && action.kind !== 'confirm' && action.kind !== 'complete') {
    const [snapshot] = await db.select().from(uploadTickets).where(match).limit(1);
    const ticket = authorize(snapshot, command.ctx);
    const unchanged = { ticket, changed: false, expired: false, remainingMs: 0 };
    if (action.kind === 'cancel') {
      if (ticket.state === 'committed') return unchanged;
      await cleanup(storage, ticket, 'cancel');
      await db.update(uploadTickets).set(asUpdate(uploadTickets, { state: 'expired', updatedAt: new Date() })).where(match);
      return { ...unchanged, changed: true };
    }
    if (action.kind === 'checkConfirm') {
      if (['committed', 'uploaded', 'processing'].includes(ticket.state)) return unchanged;
      if (ticket.state === 'expired' || ticket.expiresAt.getTime() <= Date.now()) {
        await db.update(uploadTickets).set(asUpdate(uploadTickets, { state: 'expired', updatedAt: new Date() }))
          .where(and(match, eq(uploadTickets.state, 'issued')));
        throw new CloudError('INVALID_ARGUMENT', 'Upload ticket has expired', { status: 410, applied: false });
      }
      if (ticket.state === 'failed') {
        throw new CloudError('INVALID_ARGUMENT', ticket.error ?? 'Upload ticket has already failed', { status: 400, applied: false });
      }
      return unchanged;
    }
    if (action.kind === 'inspect' && ticket.resultPayload?.multipartCompleted) return unchanged;
    if (ticket.state !== 'issued' || ticket.expiresAt.getTime() <= Date.now()) {
      throw new CloudError('INVALID_ARGUMENT', 'Upload ticket is expired or no longer active', { status: 410, applied: false });
    }
    return unchanged;
  }

  const outcome = await db.transaction(async tx => {
    const [ticket] = await tx.select().from(uploadTickets).where(match).for('update').limit(1);
    if ('ctx' in command) authorize(ticket, command.ctx);
    const unchanged = { ticket, changed: false, expired: false, remainingMs: 0 };
    if (!ticket) return unchanged;

    const now = enforce ? sql`clock_timestamp()` : new Date();
    const write = async (values: TypedUpdateValues<typeof uploadTickets>) => {
      await tx.update(uploadTickets).set(asUpdate(uploadTickets, { ...values, updatedAt: now })).where(match);
      return { ...unchanged, changed: true };
    };
    if (action.kind === 'cancel') {
      return ticket.state === 'issued' ? write({ state: 'expired' }) : unchanged;
    }
    if (!enforce && action.kind === 'confirm' && !['committed', 'uploaded', 'processing'].includes(ticket.state) &&
        (ticket.state !== 'issued' || ticket.expiresAt.getTime() <= Date.now())) {
      throw new CloudError('INVALID_ARGUMENT', 'Upload ticket is no longer confirmable', { status: 410, applied: false });
    }
    if (ticket.state !== 'issued' && !(action.kind === 'sweep' && ticket.state === 'uploaded')) {
      return { ...unchanged, expired: ticket.state === 'expired' };
    }

    if (enforce) {
      // SELECT FOR UPDATE projections can run before the lock wait. Read the database
      // clock separately, after locking, without rounding the deadline to milliseconds.
      const { rows } = await tx.execute<{ remaining: number }>(sql`
        SELECT extract(epoch FROM (expires_at - clock_timestamp()))::float8 * 1000 AS remaining
        FROM upload_tickets WHERE id = ${id} AND workspace_id = ${workspaceId}
      `);
      unchanged.remainingMs = rows[0].remaining;
      if (unchanged.remainingMs <= 0) return { ...(await write({ state: 'expired' })), expired: true };
    }
    if (action.kind === 'complete') {
      return write({ resultPayload: { ...ticket.resultPayload, multipartCompleted: true } });
    }
    if (action.kind !== 'confirm') return unchanged;
    const { jobId, name, requestId } = action;
    await tx.insert(jobs).values(asInsert(jobs, {
      id: jobId, workspaceId, projectId: ticket.targetProjectId, kind: 'media_ingest',
      state: 'queued', stage: 'queued', progress: 0, requestId: requestId ?? null, createdAt: now, updatedAt: now,
      inputPayload: {
        operation: 'upload_commit', source: ticket.resultPayload?.source === 'mcp_upload' ? 'mcp_upload' : 'web_upload',
        uploadId: ticket.id, purpose: ticket.purpose, name, targetAssetId: ticket.targetAssetId,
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
  if (enforce && changed && (expired || action.kind === 'cancel')) {
    await cleanup(storage, ticket, 'settled');
  } else if (enforce && action.kind === 'complete' && (expired || ticket.state === 'failed')) {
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
      ['uploaded', 'processing', 'committed'].includes(ticket.state);
    if ((expired || ticket.state !== 'issued') && !replay) {
      throw new CloudError('INVALID_ARGUMENT', 'Upload ticket is expired or no longer active', { status: 410, applied: false });
    }
  }
  return outcome;
}
