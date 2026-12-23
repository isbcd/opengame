import { and, eq, isNull } from 'drizzle-orm';
import { isUuid } from '../../../shared/project-validation.ts';
import type { AuthContext } from '../../contracts/auth.ts';
import { jobs } from '../../db/schema/jobs.ts';
import type { ProjectRecord } from '../../services/project-files-service.ts';
import { assertAuthAccess, type DisklessStudioDeps } from '../context.ts';

// The history route has already checked project access in the current workspace.
// Offer a manual retry only for a resource the new session can still write.
export async function checkRenderWriteAccess(
  db: DisklessStudioDeps['db'], auth: AuthContext, project: ProjectRecord, action: 'render' | 'archive', jobId?: string,
): Promise<boolean> {
  assertAuthAccess(auth, { scope: 'exports:write', minRole: 'editor' });
  if (project.trashed || project.trashedAt) return false;
  if (action === 'render') return true;
  assertAuthAccess(auth, { scope: 'assets:write', minRole: 'editor' });
  if (!jobId || !isUuid(jobId)) return false;
  const [job] = await db.select().from(jobs).where(and(
    eq(jobs.workspaceId, auth.workspaceId), eq(jobs.projectId, project.id), eq(jobs.id, jobId),
    eq(jobs.kind, 'export_render'), eq(jobs.state, 'completed'), isNull(jobs.deletedAt),
  )).limit(1);
  return Boolean(job?.resultJson?.s3Key);
}
