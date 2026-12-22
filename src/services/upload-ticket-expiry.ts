import { and, eq, lte } from 'drizzle-orm';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { createLogger } from '../infra/logger.ts';
import { assertTenantScopedKey } from '../infra/storage.ts';

const logger = createLogger();

type ExpiryStorage = Pick<StoragePort, 'deleteObject' | 'abortMultipartUpload'>;
type Ticket = typeof uploadTickets.$inferSelect;

/** Confirmation transfers ownership to the ingest job. Only the winner may remove staging data. */
export async function expireIssuedUpload(
  db: Database,
  storage: ExpiryStorage,
  ticket: Ticket,
  reason: 'cancel' | 'timeout',
): Promise<boolean> {
  if (ticket.state !== 'issued') return false;
  assertTenantScopedKey(ticket.workspaceId, ticket.s3StagingKey);
  if (ticket.licenseS3StagingKey) assertTenantScopedKey(ticket.workspaceId, ticket.licenseS3StagingKey);
  const now = new Date();
  const [expired] = await db.update(uploadTickets)
    .set(asUpdate(uploadTickets, { state: 'expired', updatedAt: now }))
    .where(and(
      eq(uploadTickets.id, ticket.id),
      eq(uploadTickets.workspaceId, ticket.workspaceId),
      eq(uploadTickets.state, 'issued'),
      reason === 'timeout' ? lte(uploadTickets.expiresAt, now) : undefined,
    ))
    .returning({ id: uploadTickets.id });
  if (!expired) return false;

  const cleanupFailed = () => logger.warn('Expired upload staging cleanup failed', { uploadId: ticket.id });
  const mp = ticket.resultPayload;
  if (mp?.mode === 'multipart' && !mp.multipartCompleted && typeof mp.s3UploadId === 'string') {
    await storage.abortMultipartUpload?.(ticket.s3StagingKey, mp.s3UploadId).catch(cleanupFailed);
  }
  await storage.deleteObject(ticket.s3StagingKey).catch(cleanupFailed);
  if (ticket.licenseS3StagingKey) await storage.deleteObject(ticket.licenseS3StagingKey).catch(cleanupFailed);
  return true;
}
