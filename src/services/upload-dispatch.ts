import { and, eq, sql } from 'drizzle-orm';
import { uploadCommitPayloadSchema } from '../contracts/jobs.ts';
import type { DbTransaction } from '../db/client.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { QueueService } from '../infra/queues.ts';

type Ticket = typeof uploadTickets.$inferSelect;
type Operation =
  | { kind: 'dispatch'; queues: Pick<QueueService, 'enqueueMediaIngest'> }
  | { kind: 'sweep'; queues?: Pick<QueueService, 'mediaIngest'> };

/**
 * Serialize the queue miss and subsequent expiry against every producer of this job.
 * No ticket or job row is locked during Redis I/O. A consumer can claim and finish
 * even if the producer loses its receipt. Only a definitive miss permits settlement.
 */
export async function recoverUploadDispatch(tx: DbTransaction, ticket: Ticket, op: Operation) {
  const jobId = ticket.resultPayload?.jobId;
  if (ticket.state !== 'uploaded' || typeof jobId !== 'string') return;
  const key = sql`hashtextextended(${'upload-dispatch:' + jobId}, 0)`;
  if (op.kind === 'sweep') {
    if (!op.queues) return;
    const lock = await tx.execute<{ acquired: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${key}) AS acquired`);
    if (!lock.rows[0].acquired) return;
    const retained = await op.queues.mediaIngest.getJob(jobId).catch(() => {
      // fail-open: Redis uncertainty preserves the upload and its reservation.
      return true;
    });
    return retained ? undefined : jobId;
  }

  await tx.execute(sql`SELECT pg_advisory_xact_lock(${key})`);
  const { workspaceId, id: uploadId } = ticket;
  const [job] = await tx.select({ input: jobs.inputPayload, requestId: jobs.requestId })
    .from(jobs).innerJoin(uploadTickets, eq(uploadTickets.workspaceId, jobs.workspaceId))
    .where(and(
      eq(jobs.workspaceId, workspaceId), eq(jobs.id, jobId), eq(jobs.state, 'queued'),
      eq(jobs.kind, 'media_ingest'), eq(uploadTickets.id, uploadId), eq(uploadTickets.state, 'uploaded'),
      sql`${uploadTickets.resultPayload}->>'jobId' = ${jobId}`,
    )).limit(1);
  if (!job || job.input.operation !== 'upload_commit' || job.input.uploadId !== uploadId) return;

  // Reconstruct from the committed request. A retry may have different fields or a different caller.
  const payload = uploadCommitPayloadSchema.parse({
    jobId, workspaceId, uploadId, purpose: ticket.purpose, name: job.input.name,
    userId: job.input.userId ?? ticket.userId ?? undefined,
    targetProjectId: job.input.targetProjectId ?? undefined, targetAssetId: job.input.targetAssetId ?? undefined,
    targetPath: job.input.targetPath ?? undefined, parentVersionId: job.input.parentVersionId,
    requestId: job.requestId ?? undefined, expectedModality: ticket.expectedModality ?? undefined,
    expectedSha256: job.input.expectedSha256 ?? ticket.expectedSha256 ?? undefined,
  });
  await op.queues.enqueueMediaIngest('upload_commit', payload, { jobId });
}
