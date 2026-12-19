import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  DesignExportIndex,
  DesignOwner,
  DesignRecordsByOwner,
  DesignRecordStore,
  StoredDesignProject,
} from '../contracts/design-store.ts';
import type { AuthContext } from '../contracts/auth.ts';
import type {
  DesignComment,
  DesignCommentAnchor,
  DesignScenarioId,
  DesignVersion,
} from '../../shared/design-project.ts';
import { normalizeDesignScenario } from '../../shared/design-project.ts';
import type { Database } from '../db/client.ts';
import { createPgDesignRecords } from './design-stores.ts';
import { migrateOpenDesignSchema } from '../../packages/opendesign-cloud/src/index.ts';

interface ResolvedOwnerScope {
  canonicalWorkspaceId: string;
  workspaceType: 'personal' | 'team';
  ownerAppUserId: string;
  ownerMemberId: string;
}

interface OpenDesignProjectRow {
  project_id: string;
  workspace_id: string;
  owner_app_user_id: string;
  owner_member_id: string;
  visibility: 'private' | 'team';
  title: string;
  template_id: string | null;
  entry_path: string;
  shelf_project_id: string;
  head_revision: string | number;
  current_version_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

interface ManifestFileEntry {
  path: string;
  blobSha256: string;
  sizeBytes: number;
  contentType?: string;
}

interface OpenDesignVersionRow {
  version_id: string;
  project_id: string;
  shelf_revision: string | number;
  source: string;
  label: string;
  summary: string;
  restored_from_version_id: string | null;
  files_manifest: ManifestFileEntry[] | null;
  created_at: Date | string;
}

interface OpenDesignCommentRow {
  comment_id: string;
  project_id: string;
  author_app_user_id: string;
  author_member_id: string;
  author_display_name: string;
  file_path: string;
  anchor: Record<string, unknown> | null;
  body: string;
  status: 'open' | 'resolved';
  shelf_revision: string | number | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface LegacyDesignBackfillResult {
  projectsMigrated: number;
  versionsMigrated: number;
  commentsMigrated: number;
}

export interface OpenDesignShareProjectRecord {
  projectId: string;
  workspaceId: string;
  title: string;
  entryPath: string;
  templateId: string | null;
  shelfProjectId: string;
  ownerMemberId: string;
  visibility: 'private' | 'team';
}

const CONTENT_TYPES_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function inferContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES_BY_EXT[ext] ?? 'application/octet-stream';
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function parsePositiveRevision(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())) {
    const num = Number(raw.trim());
    if (Number.isSafeInteger(num) && num >= 1) return num;
  }
  return null;
}

function inferScenarioFromTemplate(templateId: string | null | undefined): DesignScenarioId {
  if (!templateId) return 'prototype';
  const id = templateId.trim().toLowerCase();
  if (id.startsWith('html-ppt-') || id.includes('deck') || id.includes('slide')) return 'deck';
  if (/^(mobile-app|mobile-onboarding|gamified-app|social-carousel|wireframe-mobile-flow|contact-widget)$/.test(id)) {
    return 'mobile-app';
  }
  if (/^(blog-post|clinical-case-report|critique|digital-eguide|docs-page|eng-runbook|finance-report|hr-onboarding)$/.test(id)) {
    return 'document';
  }
  if (id.includes('poster')) return 'poster';
  if (id.includes('webgl') || id.includes('shader')) return 'webgl';
  if (id.includes('dashboard') || id.includes('live-artifact')) return 'live-artifact';
  if (id.includes('clone')) return 'web-clone';
  return 'prototype';
}

function mapToOpenDesignVersionSource(source: DesignVersion['source']): string {
  switch (source) {
    case 'create':
      return 'init';
    case 'agent':
      return 'agent';
    case 'restore':
      return 'restore';
    case 'import':
      return 'import';
    default:
      return 'manual';
  }
}

function mapFromOpenDesignVersionSource(source: string): DesignVersion['source'] {
  switch (source) {
    case 'init':
    case 'fork':
      return 'create';
    case 'agent':
      return 'agent';
    case 'restore':
      return 'restore';
    case 'import':
      return 'import';
    default:
      return 'manual';
  }
}

function normalizeAnchor(raw: Record<string, unknown> | null, filePath: string): DesignCommentAnchor {
  const anchor = raw && typeof raw === 'object' ? raw : {};
  const rawViewport = anchor.viewport && typeof anchor.viewport === 'object'
    ? (anchor.viewport as Record<string, unknown>)
    : null;
  const viewportId =
    rawViewport?.id === 'mobile' || rawViewport?.id === 'tablet' || rawViewport?.id === 'desktop'
      ? rawViewport.id
      : 'desktop';
  const width = typeof rawViewport?.width === 'number' && Number.isFinite(rawViewport.width) ? rawViewport.width : 1280;
  const height = typeof rawViewport?.height === 'number' && Number.isFinite(rawViewport.height) ? rawViewport.height : 800;
  return {
    ...(anchor as unknown as Partial<DesignCommentAnchor>),
    filePath: typeof anchor.filePath === 'string' && anchor.filePath.trim() ? anchor.filePath : (filePath || 'index.html'),
    viewport: { id: viewportId, width, height },
  };
}

function projectRowToStored(row: OpenDesignProjectRow): StoredDesignProject {
  const templateId = row.template_id ?? null;
  return {
    id: row.project_id,
    title: row.title,
    scenario: inferScenarioFromTemplate(templateId),
    entry: row.entry_path || 'index.html',
    designSystemId: null,
    templateId,
    source: templateId ? 'template' : 'blank',
    shelfProjectId: row.shelf_project_id,
    createdAt: toTimestampMs(row.created_at),
    updatedAt: toTimestampMs(row.updated_at),
    trashedAt: row.deleted_at ? toTimestampMs(row.deleted_at) : null,
  };
}

function versionRowToDesignVersion(row: OpenDesignVersionRow, index: number, entryPath: string): DesignVersion {
  const revNum = parsePositiveRevision(row.shelf_revision) ?? (index + 1);
  const manifest = Array.isArray(row.files_manifest) ? row.files_manifest : [];
  return {
    id: row.version_id,
    label: row.label?.trim() || `v${index + 1}`,
    number: index + 1,
    createdAt: toTimestampMs(row.created_at),
    source: mapFromOpenDesignVersionSource(row.source),
    summary: row.summary?.trim() || null,
    prompt: null,
    restoredFrom: row.restored_from_version_id ?? null,
    entry: entryPath,
    files: manifest.map(entry => ({
      path: String(entry.path ?? ''),
      sha256: String(entry.blobSha256 ?? ''),
      size: typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : 0,
    })),
    revision: String(revNum),
  };
}

const schemaReadyByPool = new WeakMap<object, Promise<void>>();

async function ensureOpenDesignSchema(pool: Database): Promise<void> {
  const client = pool.$client;
  let pending = schemaReadyByPool.get(client);
  if (!pending) {
    pending = migrateOpenDesignSchema(client, { schema: 'opendesign' })
      .then(() => undefined)
      .catch((error: unknown) => {
        schemaReadyByPool.delete(client);
        throw error;
      });
    schemaReadyByPool.set(client, pending);
  }
  await pending;
}

async function resolveOwnerScope(pool: Database, owner: DesignOwner): Promise<ResolvedOwnerScope> {
  const [{ rows: wsRows }, { rows: userRows }] = await Promise.all([
    pool.$client.query<{ external_workspace_id: string | null; workspace_type: string | null }>(
      'SELECT external_workspace_id, workspace_type FROM public.workspaces WHERE id = $1 LIMIT 1',
      [owner.workspaceId],
    ),
    pool.$client.query<{ app_user_id: string | null }>(
      'SELECT app_user_id FROM public.users WHERE id = $1 LIMIT 1',
      [owner.userId],
    ),
  ]);
  const ws = wsRows[0];
  const user = userRows[0];
  return {
    canonicalWorkspaceId: ws?.external_workspace_id?.trim() || owner.workspaceId,
    workspaceType: ws?.workspace_type === 'team' ? 'team' : 'personal',
    ownerAppUserId: user?.app_user_id?.trim() || owner.userId,
    ownerMemberId: owner.userId,
  };
}

/**
 * Unified DesignRecordStore adapter backed directly by the `opendesign` PostgreSQL schema.
 *
 * Wiring this into OpenGame's cloud bridge makes SuperAgent / Pilot (`createDesign`, `getDesign`,
 * `recordAgentChange`, `applyDesignSystem`, `design-comment` annotations, and `@` project references)
 * read and write the exact same `opendesign.design_projects` / `design_project_versions` /
 * `design_project_comments` tables served by OpenDesign Cloud Studio.
 */
export function createOpenDesignBackedDesignRecords(
  pool: Database,
  canReview?: (owner: DesignOwner) => Promise<boolean>,
): DesignRecordsByOwner {
  const legacySupport = createPgDesignRecords(pool);

  return {
    forOwner(owner: DesignOwner): DesignRecordStore {
      const support = legacySupport.forOwner(owner);
      let cachedScope: Promise<ResolvedOwnerScope> | null = null;
      const getScope = () => {
        if (!cachedScope) {
          cachedScope = resolveOwnerScope(pool, owner).catch(error => {
            cachedScope = null;
            throw error;
          });
        }
        return cachedScope;
      };

      const visibleClause = (scope: ResolvedOwnerScope) =>
        scope.workspaceType === 'team'
          ? `(owner_member_id = $2 OR visibility = 'team')`
          : `owner_member_id = $2`;

      return {
        async list(): Promise<StoredDesignProject[]> {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          const { rows } = await pool.$client.query<OpenDesignProjectRow>(
            `SELECT project_id, workspace_id, owner_app_user_id, owner_member_id, visibility,
                    title, template_id, entry_path, shelf_project_id, head_revision,
                    current_version_id, created_at, updated_at, deleted_at
               FROM opendesign.design_projects
              WHERE workspace_id = $1 AND ${visibleClause(scope)}
              ORDER BY updated_at DESC`,
            [scope.canonicalWorkspaceId, scope.ownerMemberId],
          );
          return rows.map(projectRowToStored);
        },

        async read(id: string): Promise<StoredDesignProject | null> {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          const { rows } = await pool.$client.query<OpenDesignProjectRow>(
            `SELECT project_id, workspace_id, owner_app_user_id, owner_member_id, visibility,
                    title, template_id, entry_path, shelf_project_id, head_revision,
                    current_version_id, created_at, updated_at, deleted_at
               FROM opendesign.design_projects
              WHERE project_id = $1 AND workspace_id = $2
                AND ${scope.workspaceType === 'team' ? `(owner_member_id = $3 OR visibility = 'team')` : `owner_member_id = $3`}
              LIMIT 1`,
            [id, scope.canonicalWorkspaceId, scope.ownerMemberId],
          );
          return rows[0] ? projectRowToStored(rows[0]) : null;
        },

        async save(project: StoredDesignProject): Promise<void> {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          const shelfProjectId = project.shelfProjectId?.trim();
          if (!shelfProjectId) {
            throw new Error(`Cannot persist OpenDesign project ${project.id} without shelfProjectId`);
          }
          const shelfScopePath = `ws/${scope.canonicalWorkspaceId}/design/${project.id}`;
          const deletedAt = project.trashedAt ? new Date(project.trashedAt) : null;
          await pool.$client.query(
            `INSERT INTO opendesign.design_projects (
               project_id, workspace_id, owner_app_user_id, owner_member_id,
               visibility, project_mode, title, description, template_id, entry_path,
               shelf_project_id, shelf_scope_path, head_revision, created_at, updated_at, deleted_at
             )
             VALUES ($1, $2, $3, $4, 'private', 'editable', $5, '', $6, $7, $8, $9, 0, $10, $11, $12)
             ON CONFLICT (project_id) DO UPDATE SET
               title = EXCLUDED.title,
               entry_path = EXCLUDED.entry_path,
               template_id = COALESCE(EXCLUDED.template_id, opendesign.design_projects.template_id),
               updated_at = NOW(),
               deleted_at = EXCLUDED.deleted_at`,
            [
              project.id,
              scope.canonicalWorkspaceId,
              scope.ownerAppUserId,
              scope.ownerMemberId,
              project.title,
              project.templateId ?? null,
              project.entry || 'index.html',
              shelfProjectId,
              shelfScopePath,
              new Date(project.createdAt || Date.now()),
              new Date(project.updatedAt || Date.now()),
              deletedAt,
            ],
          );
        },

        async remove(id: string): Promise<void> {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          await pool.$client.query(
            `DELETE FROM opendesign.design_projects
              WHERE project_id = $1 AND workspace_id = $2 AND owner_member_id = $3`,
            [id, scope.canonicalWorkspaceId, scope.ownerMemberId],
          );
        },

        async versions(id: string) {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          const { rows: projectRows } = await pool.$client.query<{ current_version_id: string | null; entry_path: string }>(
            `SELECT current_version_id, entry_path FROM opendesign.design_projects
              WHERE project_id = $1 AND workspace_id = $2
                AND ${scope.workspaceType === 'team' ? `(owner_member_id = $3 OR visibility = 'team')` : `owner_member_id = $3`}
              LIMIT 1`,
            [id, scope.canonicalWorkspaceId, scope.ownerMemberId],
          );
          const projectRow = projectRows[0];
          if (!projectRow) return { currentVersionId: null, versions: [] };

          const { rows } = await pool.$client.query<OpenDesignVersionRow>(
            `SELECT version_id, project_id, shelf_revision, source, label, summary,
                    restored_from_version_id, files_manifest, created_at
               FROM opendesign.design_project_versions
              WHERE project_id = $1
              ORDER BY CAST(shelf_revision AS BIGINT) ASC, created_at ASC`,
            [id],
          );
          return {
            currentVersionId: projectRow.current_version_id,
            versions: rows.map((row, idx) => versionRowToDesignVersion(row, idx, projectRow.entry_path || 'index.html')),
          };
        },

        async addVersion(id: string, version: DesignVersion): Promise<void> {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          const shelfRevision = parsePositiveRevision(version.revision) ?? Math.max(1, Math.floor(version.number || 1));
          const manifest: ManifestFileEntry[] = (version.files ?? []).map(file => ({
            path: file.path,
            blobSha256: file.sha256,
            sizeBytes: file.size,
            contentType: inferContentType(file.path),
          }));

          const client = await pool.$client.connect();
          try {
            await client.query('BEGIN');
            const restoredFrom = version.restoredFrom
              ? (await client.query<{ version_id: string }>(
                  'SELECT version_id FROM opendesign.design_project_versions WHERE project_id = $1 AND version_id = $2 LIMIT 1',
                  [id, version.restoredFrom],
                )).rows[0]?.version_id ?? null
              : null;

            const inserted = await client.query<{ version_id: string }>(
              `INSERT INTO opendesign.design_project_versions (
                 version_id, project_id, shelf_revision, source, label, summary,
                 restored_from_version_id, created_by_app_user_id, created_by_member_id,
                 files_manifest, created_at
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
               ON CONFLICT (project_id, shelf_revision) DO UPDATE SET
                 label = EXCLUDED.label,
                 summary = EXCLUDED.summary,
                 files_manifest = EXCLUDED.files_manifest
               RETURNING version_id`,
              [
                version.id,
                id,
                shelfRevision,
                mapToOpenDesignVersionSource(version.source),
                version.label || `v${version.number}`,
                version.summary ?? '',
                restoredFrom,
                scope.ownerAppUserId,
                scope.ownerMemberId,
                JSON.stringify(manifest),
                new Date(version.createdAt || Date.now()),
              ],
            );
            const effectiveVersionId = inserted.rows[0]?.version_id ?? version.id;
            await client.query(
              `UPDATE opendesign.design_projects
                  SET head_revision = GREATEST(head_revision, $2),
                      current_version_id = $3,
                      entry_path = COALESCE($4, entry_path),
                      updated_at = NOW()
                WHERE project_id = $1`,
              [id, shelfRevision, effectiveVersionId, version.entry ?? null],
            );
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          } finally {
            client.release();
          }
        },

        async setCurrentVersion(id: string, versionId: string): Promise<void> {
          await ensureOpenDesignSchema(pool);
          await pool.$client.query(
            `UPDATE opendesign.design_projects
                SET current_version_id = $2, updated_at = NOW()
              WHERE project_id = $1`,
            [id, versionId],
          );
        },

        async reviewSavedComments(id, versionId, commentIds) {
          if (!commentIds.length || !canReview || !await canReview(owner)) return;
          const scope = await getScope();
          // Bind the write to the original actor and actual saved version. A manual
          // resolution, workspace move or newer project version wins over delivery.
          await pool.$client.query(
            `UPDATE opendesign.design_project_comments c
                SET status = 'pending_review', updated_at = NOW()
               FROM opendesign.design_projects p
               JOIN opendesign.design_project_versions v
                 ON v.project_id = p.project_id AND v.version_id = p.current_version_id
              WHERE p.project_id = $1 AND p.workspace_id = $2
                AND p.deleted_at IS NULL AND p.project_mode = 'editable'
                AND v.version_id = $3 AND v.source = 'agent' AND v.shelf_revision = p.head_revision
                AND v.created_by_member_id = $4 AND v.created_by_app_user_id = $5
                AND c.project_id = p.project_id AND c.comment_id = ANY($6::text[]) AND c.status = 'open'
                AND (p.owner_member_id = $4 OR
                  ($7 AND p.visibility = 'team' AND c.author_member_id = $4 AND c.author_app_user_id = $5))
                AND EXISTS (SELECT 1 FROM public.workspace_members m
                            WHERE m.workspace_id = $8 AND m.user_id = $4::uuid AND m.role IN ('owner','admin','editor'))`,
            [id, scope.canonicalWorkspaceId, versionId, scope.ownerMemberId, scope.ownerAppUserId,
              [...new Set(commentIds)], scope.workspaceType === 'team', owner.workspaceId],
          );
        },

        async comments(id: string): Promise<DesignComment[]> {
          await ensureOpenDesignSchema(pool);
          const { rows } = await pool.$client.query<OpenDesignCommentRow>(
            `SELECT comment_id, project_id, author_app_user_id, author_member_id, author_display_name,
                    file_path, anchor, body, status, shelf_revision, created_at, updated_at
               FROM opendesign.design_project_comments
              WHERE project_id = $1
              ORDER BY created_at ASC`,
            [id],
          );
          return rows.map(row => ({
            id: row.comment_id,
            projectId: row.project_id,
            text: row.body,
            status: row.status === 'resolved' ? 'resolved' : 'open',
            anchor: normalizeAnchor(row.anchor, row.file_path),
            sourceRevision: row.shelf_revision != null ? String(row.shelf_revision) : '1',
            author: 'user',
            createdAt: toTimestampMs(row.created_at),
            updatedAt: toTimestampMs(row.updated_at),
            commentRevision: 1,
          }));
        },

        async setComments(id, comments, change): Promise<void> {
          await ensureOpenDesignSchema(pool);
          const scope = await getScope();
          // The shared snapshot projects pending_review as open. Never replay it
          // over unrelated rows or infer a status change from a text edit.
          if (change?.kind === 'update') {
            await pool.$client.query(
              `UPDATE opendesign.design_project_comments
                  SET body = COALESCE($3, body), status = COALESCE($4, status), updated_at = NOW()
                WHERE project_id = $1 AND comment_id = $2`,
              [id, change.id, change.text, change.status],
            );
            return;
          }
          if (change?.kind === 'delete') {
            await pool.$client.query(
              'DELETE FROM opendesign.design_project_comments WHERE project_id = $1 AND comment_id = $2',
              [id, change.id],
            );
            return;
          }
          const client = await pool.$client.connect();
          try {
            await client.query('BEGIN');
            const existingIds = new Set<string>();
            if (!change) {
              const { rows } = await client.query<{ comment_id: string }>(
                'SELECT comment_id FROM opendesign.design_project_comments WHERE project_id = $1',
                [id],
              );
              for (const row of rows) existingIds.add(row.comment_id);
            }
            const incomingIds = new Set<string>();
            for (const comment of comments) {
              if (change && comment.id !== change.id) continue;
              incomingIds.add(comment.id);
              const rev = parsePositiveRevision(comment.sourceRevision);
              if (existingIds.has(comment.id)) {
                await client.query(
                  `UPDATE opendesign.design_project_comments
                      SET body = $2, updated_at = NOW(),
                          status = CASE WHEN status = 'pending_review' AND $3 = 'open' THEN status ELSE $3 END
                    WHERE project_id = $1 AND comment_id = $4`,
                  [id, comment.text, comment.status === 'resolved' ? 'resolved' : 'open', comment.id],
                );
              } else {
                await client.query(
                  `INSERT INTO opendesign.design_project_comments (
                     comment_id, project_id, author_app_user_id, author_member_id,
                     author_display_name, file_path, anchor, body, status, shelf_revision,
                     created_at, updated_at
                   )
                   VALUES ($1, $2, $3, $4, '', $5, $6::jsonb, $7, $8, $9, $10, $11)
                   ON CONFLICT (comment_id) DO NOTHING`,
                  [
                    comment.id,
                    id,
                    scope.ownerAppUserId,
                    scope.ownerMemberId,
                    comment.anchor?.filePath || 'index.html',
                    JSON.stringify(comment.anchor ?? {}),
                    comment.text,
                    comment.status === 'resolved' ? 'resolved' : 'open',
                    rev,
                    new Date(comment.createdAt || Date.now()),
                    new Date(comment.updatedAt || Date.now()),
                  ],
                );
              }
            }
            for (const existingId of existingIds) {
              if (!incomingIds.has(existingId)) {
                await client.query(
                  'DELETE FROM opendesign.design_project_comments WHERE project_id = $1 AND comment_id = $2',
                  [id, existingId],
                );
              }
            }
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          } finally {
            client.release();
          }
        },

        readReceipt: key => support.readReceipt(key),
        writeReceipt: (key, receipt) => support.writeReceipt(key, receipt),
        withLock: work => support.withLock(work),
      };
    },

    exportsForOwner(owner: DesignOwner): DesignExportIndex {
      return legacySupport.exportsForOwner(owner);
    },
  };
}

/**
 * Look up an OpenDesign Cloud project for OpenGame's web-publish share loader when the project
 * is stored in `opendesign.design_projects` rather than legacy `public.design_projects`.
 */
export async function lookupOpenDesignShareProject(
  pool: Database,
  auth: AuthContext,
  projectId: string,
): Promise<{ status: 'ok'; record: OpenDesignShareProjectRecord } | { status: 'forbidden' } | { status: 'not_found' }> {
  try {
    await ensureOpenDesignSchema(pool);
  } catch {
    return { status: 'not_found' };
  }
  const canonicalWorkspaceId = auth.externalWorkspaceId || auth.workspaceId;
  const { rows } = await pool.$client.query<OpenDesignProjectRow>(
    `SELECT project_id, workspace_id, owner_app_user_id, owner_member_id, visibility,
            title, template_id, entry_path, shelf_project_id, head_revision,
            current_version_id, created_at, updated_at, deleted_at
       FROM opendesign.design_projects
      WHERE project_id = $1 AND deleted_at IS NULL
      LIMIT 1`,
    [projectId],
  );
  const row = rows[0];
  if (!row) return { status: 'not_found' };
  const sameWorkspace = row.workspace_id === canonicalWorkspaceId || row.workspace_id === auth.workspaceId;
  const canRead = sameWorkspace && (row.owner_member_id === auth.userId || row.visibility === 'team');
  if (!canRead) return { status: 'forbidden' };
  return {
    status: 'ok',
    record: {
      projectId: row.project_id,
      workspaceId: row.workspace_id,
      title: row.title,
      entryPath: row.entry_path || 'index.html',
      templateId: row.template_id,
      shelfProjectId: row.shelf_project_id,
      ownerMemberId: row.owner_member_id,
      visibility: row.visibility,
    },
  };
}

/**
 * Idempotent, non-destructive metadata backfill from legacy `public.design_projects`
 * (+ versions and comments) into `opendesign.design_projects`.
 *
 * Because both schemas point to the exact same Shelf CAS (`shelf_project_id` + `shelf_revision`),
 * zero file bytes are copied and legacy rows remain intact as a rollback safety net.
 */
export async function backfillLegacyDesignProjects(pool: Database): Promise<LegacyDesignBackfillResult> {
  await ensureOpenDesignSchema(pool);
  const result: LegacyDesignBackfillResult = {
    projectsMigrated: 0,
    versionsMigrated: 0,
    commentsMigrated: 0,
  };

  // Skip cleanly if the legacy table does not exist in this database.
  const { rows: tableCheck } = await pool.$client.query<{ exists: boolean }>(
    `SELECT to_regclass('public.design_projects') IS NOT NULL AS exists`,
  );
  if (!tableCheck[0]?.exists) return result;

  interface LegacyProjectRow {
    workspace_id: string;
    user_id: string;
    project_id: string;
    current_version_id: string | null;
    data: Record<string, unknown> | null;
    comments: unknown[] | null;
    created_at: Date | string;
    updated_at: Date | string;
    canonical_workspace_id: string;
    owner_app_user_id: string;
  }

  const { rows: legacyRows } = await pool.$client.query<LegacyProjectRow>(
    `SELECT dp.workspace_id::text AS workspace_id,
            dp.user_id::text AS user_id,
            dp.project_id,
            dp.current_version_id,
            dp.data,
            dp.comments,
            dp.created_at,
            dp.updated_at,
            COALESCE(NULLIF(w.external_workspace_id, ''), w.id::text) AS canonical_workspace_id,
            COALESCE(NULLIF(u.app_user_id, ''), u.id::text) AS owner_app_user_id
       FROM public.design_projects dp
       JOIN public.workspaces w ON w.id = dp.workspace_id
       JOIN public.users u ON u.id = dp.user_id`,
  );
  if (!legacyRows.length) return result;

  for (const row of legacyRows) {
    const data = row.data && typeof row.data === 'object' ? row.data : {};
    const shelfProjectId = typeof data.shelfProjectId === 'string' ? data.shelfProjectId.trim() : '';
    if (!shelfProjectId) continue;

    const { rows: versionRows } = await pool.$client.query<{
      version_id: string;
      number: number;
      data: Record<string, unknown> | null;
      created_at: Date | string;
    }>(
      `SELECT version_id, number, data, created_at
         FROM public.design_project_versions
        WHERE workspace_id = $1::uuid AND user_id = $2::uuid AND project_id = $3
        ORDER BY number ASC`,
      [row.workspace_id, row.user_id, row.project_id],
    );

    const parsedRevisions = versionRows.map(v => parsePositiveRevision(v.data?.revision) ?? Math.max(1, v.number));
    const headRevision = parsedRevisions.length > 0 ? Math.max(...parsedRevisions) : 1;
    const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'Untitled Design';
    const entryPath = typeof data.entry === 'string' && data.entry.trim() ? data.entry.trim() : 'index.html';
    const templateId = typeof data.templateId === 'string' && data.templateId.trim() ? data.templateId.trim() : null;
    const trashedAt = typeof data.trashedAt === 'number' && Number.isFinite(data.trashedAt)
      ? new Date(data.trashedAt)
      : null;

    const insertedProject = await pool.$client.query<{ project_id: string }>(
      `INSERT INTO opendesign.design_projects (
         project_id, workspace_id, owner_app_user_id, owner_member_id,
         visibility, project_mode, title, description, template_id, entry_path,
         shelf_project_id, shelf_scope_path, head_revision, current_version_id,
         created_at, updated_at, deleted_at
       )
       VALUES ($1, $2, $3, $4, 'private', 'editable', $5, '', $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT DO NOTHING
       RETURNING project_id`,
      [
        row.project_id,
        row.canonical_workspace_id,
        row.owner_app_user_id,
        row.user_id,
        title,
        templateId,
        entryPath,
        shelfProjectId,
        `ws/${row.canonical_workspace_id}/design/${row.project_id}`,
        headRevision,
        row.current_version_id,
        row.created_at,
        row.updated_at,
        trashedAt,
      ],
    );
    if (insertedProject.rows.length === 0) continue;
    result.projectsMigrated += 1;

    for (let i = 0; i < versionRows.length; i += 1) {
      const v = versionRows[i]!;
      const vData = v.data && typeof v.data === 'object' ? v.data : {};
      const rev = parsedRevisions[i]!;
      const rawFiles = Array.isArray(vData.files) ? vData.files : [];
      const manifest: ManifestFileEntry[] = rawFiles
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
        .map(f => ({
          path: String(f.path ?? ''),
          blobSha256: String(f.sha256 ?? ''),
          sizeBytes: typeof f.size === 'number' && Number.isFinite(f.size) ? f.size : 0,
          contentType: inferContentType(String(f.path ?? '')),
        }))
        .filter(f => f.path.length > 0);
      const rawSource = typeof vData.source === 'string' ? vData.source : 'manual';
      const mappedSource = mapToOpenDesignVersionSource(
        (rawSource === 'create' || rawSource === 'agent' || rawSource === 'restore' || rawSource === 'import'
          ? rawSource
          : 'manual'),
      );
      const insertedVer = await pool.$client.query<{ version_id: string }>(
        `INSERT INTO opendesign.design_project_versions (
           version_id, project_id, shelf_revision, source, label, summary,
           created_by_app_user_id, created_by_member_id, files_manifest, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
         ON CONFLICT DO NOTHING
         RETURNING version_id`,
        [
          v.version_id,
          row.project_id,
          rev,
          mappedSource,
          typeof vData.label === 'string' && vData.label.trim() ? vData.label.trim() : `v${v.number}`,
          typeof vData.summary === 'string' ? vData.summary : '',
          row.owner_app_user_id,
          row.user_id,
          JSON.stringify(manifest),
          v.created_at,
        ],
      );
      if (insertedVer.rows.length > 0) result.versionsMigrated += 1;
    }

    const legacyComments = Array.isArray(row.comments) ? row.comments : [];
    for (const rawComment of legacyComments) {
      if (!rawComment || typeof rawComment !== 'object') continue;
      const c = rawComment as Record<string, unknown>;
      const commentId = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : randomUUID();
      const body = typeof c.text === 'string' ? c.text : '';
      if (!body.trim()) continue;
      const anchor = c.anchor && typeof c.anchor === 'object' ? (c.anchor as Record<string, unknown>) : {};
      const filePath = typeof anchor.filePath === 'string' && anchor.filePath.trim() ? anchor.filePath.trim() : entryPath;
      const status = c.status === 'resolved' ? 'resolved' : 'open';
      const rev = parsePositiveRevision(c.sourceRevision);
      const createdAt = typeof c.createdAt === 'number' && Number.isFinite(c.createdAt) ? new Date(c.createdAt) : row.created_at;
      const updatedAt = typeof c.updatedAt === 'number' && Number.isFinite(c.updatedAt) ? new Date(c.updatedAt) : row.updated_at;
      const insertedComment = await pool.$client.query<{ comment_id: string }>(
        `INSERT INTO opendesign.design_project_comments (
           comment_id, project_id, author_app_user_id, author_member_id,
           author_display_name, file_path, anchor, body, status, shelf_revision,
           created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, '', $5, $6::jsonb, $7, $8, $9, $10, $11)
         ON CONFLICT DO NOTHING
         RETURNING comment_id`,
        [
          commentId,
          row.project_id,
          row.owner_app_user_id,
          row.user_id,
          filePath,
          JSON.stringify(anchor),
          body,
          status,
          rev,
          createdAt,
          updatedAt,
        ],
      );
      if (insertedComment.rows.length > 0) result.commentsMigrated += 1;
    }
  }

  return result;
}

export { normalizeDesignScenario };
