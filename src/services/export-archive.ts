import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { MediaIngestPayloadMap } from '../contracts/jobs.ts';
import { deterministicUuid } from './shelf-asset-store.ts';

/**
 * Saving a finished cloud export to the asset library (OPEND-6767). Each export has one `media_ingest` job whose ID
 * derives from the export job; the media worker reads the rendered file and saves it as a `render` library version
 * that records the source project and the frozen project version. The render worker requests the save when an export
 * completes, and the export API requests it again to retry a failed save or to save an older export.
 */

/** Queues the media worker job; the API, Studio and render worker queue services all fit. */
export interface ExportArchiveQueue {
  enqueueMediaIngest(name: 'export_archive', payload: MediaIngestPayloadMap['export_archive']): Promise<unknown>;
}

export type ExportArchiveState = 'queued' | 'running' | 'completed' | 'failed';

/** Whether an export's video is in the asset library, as the export API reports it. */
export interface ExportArchiveStatus {
  state: ExportArchiveState;
  assetId?: string;
  versionId?: string;
  errorCode?: string;
  errorMessage?: string;
  updatedAt: number;
}

/** The `media_ingest` job that saves an export to the library; a repeated request finds the same job. */
export function exportArchiveJobId(exportJobId: string): string {
  return deterministicUuid(`${exportJobId}:archive`);
}

type ArchiveJobRow = Pick<
  typeof jobs.$inferSelect,
  'id' | 'state' | 'resultJson' | 'errorCode' | 'errorMessage' | 'updatedAt'
>;

function toStatus(row: ArchiveJobRow): ExportArchiveStatus {
  const state: ExportArchiveState =
    row.state === 'completed' || row.state === 'failed' || row.state === 'running' ? row.state : 'queued';
  const result = (row.resultJson ?? {}) as Record<string, unknown>;
  return {
    state,
    ...(state === 'completed' && typeof result.assetId === 'string' ? { assetId: result.assetId } : {}),
    ...(state === 'completed' && typeof result.versionId === 'string' ? { versionId: result.versionId } : {}),
    ...(state === 'failed' && row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(state === 'failed' && row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    updatedAt: row.updatedAt.getTime(),
  };
}

const archiveColumns = {
  id: jobs.id,
  state: jobs.state,
  resultJson: jobs.resultJson,
  errorCode: jobs.errorCode,
  errorMessage: jobs.errorMessage,
  updatedAt: jobs.updatedAt,
};

/** The save status of each listed export that has one; exports never saved are absent. */
export async function loadExportArchives(
  db: Database,
  workspaceId: string,
  exportJobIds: readonly string[],
): Promise<Map<string, ExportArchiveStatus>> {
  const byArchiveId = new Map(exportJobIds.map((id) => [exportArchiveJobId(id), id]));
  const statuses = new Map<string, ExportArchiveStatus>();
  if (byArchiveId.size === 0) return statuses;
  const rows = await db
    .select(archiveColumns)
    .from(jobs)
    .where(and(eq(jobs.workspaceId, workspaceId), eq(jobs.kind, 'media_ingest'), inArray(jobs.id, [...byArchiveId.keys()])));
  for (const row of rows) {
    const exportJobId = byArchiveId.get(row.id);
    if (exportJobId) statuses.set(exportJobId, toStatus(row));
  }
  return statuses;
}

/**
 * Starts saving a completed export to the library, or reports the save already done. A failed save starts again;
 * a queued or running one is queued again under the same queue job ID, which the queue keeps to one run. The caller
 * checks that the export is completed and that the user may write.
 */
export async function requestExportArchive(
  deps: { db: Database; queues: ExportArchiveQueue },
  input: { workspaceId: string; exportJobId: string; projectId: string | null },
): Promise<ExportArchiveStatus> {
  const archiveJobId = exportArchiveJobId(input.exportJobId);
  const now = new Date();
  await deps.db
    .insert(jobs)
    .values(
      asInsert(jobs, {
        id: archiveJobId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        kind: 'media_ingest',
        state: 'queued',
        stage: 'export_archive',
        progress: 0,
        inputPayload: { exportJobId: input.exportJobId },
        createdAt: now,
        updatedAt: now,
      }),
    )
    .onConflictDoNothing({ target: jobs.id });

  const [row] = await deps.db
    .select(archiveColumns)
    .from(jobs)
    .where(and(eq(jobs.id, archiveJobId), eq(jobs.workspaceId, input.workspaceId)))
    .limit(1);
  if (!row) throw new Error(`Export archive job ${archiveJobId} is missing`);
  if (row.state === 'completed') return toStatus(row);

  let current: ArchiveJobRow = row;
  if (row.state === 'failed' || row.state === 'cancelled') {
    const [reset] = await deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'queued',
          stage: 'export_archive',
          progress: 0,
          failureStage: null,
          errorCode: null,
          errorMessage: null,
          terminalAt: null,
          updatedAt: now,
        }),
      )
      .where(and(eq(jobs.id, archiveJobId), eq(jobs.workspaceId, input.workspaceId), eq(jobs.state, row.state)))
      .returning(archiveColumns);
    if (reset) current = reset;
  }

  await deps.queues.enqueueMediaIngest('export_archive', {
    jobId: archiveJobId,
    workspaceId: input.workspaceId,
    exportJobId: input.exportJobId,
  });
  return toStatus(current);
}
