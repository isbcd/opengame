import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { assertTenantScopedKey } from '../infra/storage.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { LibraryFileStore } from './shelf-asset-store.ts';

export type RejectedFile = { projectId: string; path: string; versionId: string };
type Ticket = typeof uploadTickets.$inferSelect;

export function publicUploadResult(result: Ticket['resultPayload']) {
  if (!result?.cleanup) return result;
  const { cleanup: _, ...rest } = result;
  return rest;
}

export const cleanupPending = sql`${uploadTickets.resultPayload}->'cleanup' IS NOT NULL`;
export const markForCleanup = (file?: RejectedFile) =>
  sql`coalesce(${uploadTickets.resultPayload}, '{}'::jsonb) || jsonb_build_object('cleanup', ${JSON.stringify(file ?? {})}::jsonb)`;

// Only terminal tickets carry this private receipt. A crash or delete failure
// leaves it visible to the next sweep. Deletes are idempotent and outside PG.
export async function cleanTerminalUpload(
  deps: { db: Database; storage: Pick<StoragePort, 'deleteObject'>; library?: LibraryFileStore | null },
  ticket: Pick<Ticket, 'workspaceId' | 'id' | 's3StagingKey' | 'licenseS3StagingKey' | 'resultPayload' | 'state'>,
) {
  const receipt = ticket.resultPayload?.cleanup as Partial<RejectedFile> | undefined;
  if (!receipt) return;
  for (const key of [ticket.s3StagingKey, ticket.licenseS3StagingKey]) {
    if (!key) continue;
    assertTenantScopedKey(ticket.workspaceId, key);
    await deps.storage.deleteObject(key);
  }
  if (ticket.state === 'failed' && receipt.projectId && receipt.path && receipt.versionId) {
    if (!deps.library) return;
    await deps.library.remove(ticket.workspaceId, { projectId: receipt.projectId, path: receipt.path }, receipt.versionId);
  }
  await deps.db.update(uploadTickets).set(asUpdate(uploadTickets, {
    resultPayload: sql`${uploadTickets.resultPayload} - 'cleanup'`,
  })).where(and(eq(uploadTickets.workspaceId, ticket.workspaceId), eq(uploadTickets.id, ticket.id),
    inArray(uploadTickets.state, ['failed', 'expired', 'committed']),
    sql`${uploadTickets.resultPayload}->'cleanup' = ${JSON.stringify(receipt)}::jsonb`));
}
