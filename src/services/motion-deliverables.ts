import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { currentMotionProjectScope } from '../../gateway/cloud/motion-projects.ts';
import type { MotionMetaMap, MotionMetaResolver } from '../../gateway/cloud/motion-deliverables.ts';
import { isCloudDataOwner } from '../../shared/cloud-data-dir.ts';
import { isUuid } from '../../shared/project-validation.ts';
import { extractExportVerificationDurationSec } from '../../shared/export-spec.ts';
import type { Database } from '../db/client.ts';
import { assets, assetVersions } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import { projects } from '../db/schema/projects.ts';
import { requireExportFile } from './export-service.ts';
import { loadExportArchives } from './export-archive.ts';

async function loadMotionMeta(db: Database, ...[owner, artifacts]: Parameters<MotionMetaResolver>): Promise<MotionMetaMap> {
  const result: MotionMetaMap = new Map();
  if (!isCloudDataOwner(owner)) return result;
  const { workspaceId } = owner;
  const restricted = currentMotionProjectScope()?.restrictToOwnerUserId;
  if (restricted !== undefined && restricted !== owner.userId) return result;
  const jobIds = new Set<string>();
  const assetIds = new Set<string>();
  const requestedVersions = new Set<string>();
  for (const card of artifacts) {
    if (card.kind === 'motion-export' && isUuid(card.jobId)) jobIds.add(card.jobId);
    if (card.kind === 'asset-video' && isUuid(card.assetId) && isUuid(card.versionId)) {
      assetIds.add(card.assetId);
      requestedVersions.add(card.assetId + ':' + card.versionId);
      if (restricted !== undefined && isUuid(card.sourceExportJobId)) jobIds.add(card.sourceExportJobId);
    }
  }
  const exports = jobIds.size ? await db.select({
    id: jobs.id, state: jobs.state, deletedAt: jobs.deletedAt, resultJson: jobs.resultJson,
  }).from(jobs).where(and(
    eq(jobs.workspaceId, workspaceId), eq(jobs.kind, 'export_render'), inArray(jobs.id, [...jobIds]),
    restricted === undefined ? undefined : or(isNull(jobs.projectId), inArray(jobs.projectId,
      db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.workspaceId, workspaceId), or(isNull(projects.ownerUserId), eq(projects.ownerUserId, restricted)),
      )),
    )),
  )) : [];
  const archives = await loadExportArchives(db, workspaceId, exports.map(row => row.id));
  const archivedByVersion = new Map<string, string>();
  for (const id of jobIds) result.set('export:' + id, { exportAvailable: false });
  for (const row of exports) {
    const archive = archives.get(row.id);
    const file = row.resultJson;
    const durationSec = extractExportVerificationDurationSec(file?.verification);
    let exportAvailable = false;
    if (!row.deletedAt && row.state === 'completed' && file) {
      try {
        requireExportFile(workspaceId, row.state, file.s3Key, file.bytes, file.sha256);
        exportAvailable = true;
      } catch { /* Keep the library copy visible when the file route would reject this job. */ }
    }
    const key = 'export:' + row.id;
    const archived = isUuid(archive?.assetId) && isUuid(archive.versionId)
      ? { archiveAssetId: archive.assetId, archiveVersionId: archive.versionId } : undefined;
    if (archived) {
      assetIds.add(archived.archiveAssetId);
      archivedByVersion.set(archived.archiveAssetId + ':' + archived.archiveVersionId, key);
    }
    result.set(key, {
      exportAvailable,
      ...archived, ...(durationSec ? { durationSec } : {}),
    });
  }
  if (!assetIds.size) return result;
  const versions = await db.select({
    assetId: assetVersions.assetId, versionId: assetVersions.id, durationSec: assetVersions.durationSec,
    source: assetVersions.source, exportJobId: sql<string | null>`${jobs.inputPayload} ->> 'exportJobId'`,
  }).from(assetVersions)
    .leftJoin(assets, and(eq(assets.id, assetVersions.assetId), eq(assets.workspaceId, workspaceId)))
    .leftJoin(jobs, and(eq(jobs.id, assetVersions.jobId), eq(jobs.workspaceId, workspaceId)))
    .where(and(eq(assetVersions.workspaceId, workspaceId), inArray(assetVersions.assetId, [...assetIds]),
      eq(assets.trashed, false), eq(assets.modality, 'video')));
  for (const row of versions) {
    const key = row.assetId + ':' + row.versionId;
    if (restricted !== undefined && row.source === 'render' && !exports.some(job => job.id === row.exportJobId)) continue;
    const durationSec = row.durationSec && row.durationSec > 0 && Number.isFinite(row.durationSec) ? row.durationSec : undefined;
    if (requestedVersions.has(key)) result.set('asset:' + key, {
      ...(durationSec ? { durationSec } : {}),
      ...(row.source === 'render' && isUuid(row.exportJobId) ? { sourceExportJobId: row.exportJobId } : {}),
    });
    const archived = archivedByVersion.get(key);
    if (archived && durationSec) result.get(archived)!.durationSec = durationSec;
  }
  return result;
}

export async function resolveMotionDeliverableMeta(db: Database, ...args: Parameters<MotionMetaResolver>): Promise<MotionMetaMap> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      loadMotionMeta(db, ...args),
      new Promise<MotionMetaMap>(resolve => { timer = setTimeout(() => resolve(new Map()), 1500); }),
    ]);
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}
