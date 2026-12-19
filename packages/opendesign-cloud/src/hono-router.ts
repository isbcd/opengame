import { extname } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { SignJWT, jwtVerify } from 'jose';
import type { Pool } from 'pg';
import {
  createDbArchiveUploadTokenStore,
  deleteImportedCloudProject,
  finalizeArchiveImport,
  negotiateArchiveImport,
  uploadArchiveBlob,
  type ArchiveDependencies,
  type ArchiveQuotas,
} from './archive/index.ts';
import { AuthError } from './auth/common.ts';
import {
  createDesignAuthorize,
  DesignAccessError,
  validId,
  type DesignAuthority,
  type DesignPrincipal,
} from './auth/design-authorize.ts';
import type { DesignAuthContext as ContractADesignAuthContext } from './auth/design-auth-context.ts';
import { createProjectAccess } from './auth/project-access.ts';
import { bindSelection, selectedWorkspace } from './auth/selection.ts';
import { createCollabHandlers } from './collab/http.ts';
import { moveProject } from './collab/move.ts';
import { createPresenceStore, type PresenceStore } from './collab/presence.ts';
import { readProject } from './collab/projects.ts';
import { changeProjectTrash, listTrashedProjects } from './collab/trash.ts';
import {
  adaptContractAAuthorizer,
  computeProjectCapabilities,
  type AuthorizeDesign,
  type DesignAuthContext,
} from './contracts/auth.ts';
import { CloudError } from './contracts/errors.ts';
import { createSchemaScopedDb, migrateOpenDesignSchema } from './db/schema-db.ts';
import type {
  DesignProjectRecord,
  DesignPublicationRecord,
  DesignVersionRecord,
  ManifestFileEntry,
  TransactionalDb,
} from './db/types.ts';
import { inlineHtml } from './export/html.ts';
import { streamZip } from './export/zip-stream.ts';
import { resolvePublicShareOrigin } from './share/origin.ts';
import { actions as publicationActions, getPublicationStatus, managePublication } from './share/publication.ts';
import { mapShelfErrorToCloudError, ShelfClient, ShelfError } from './shelf/client.ts';
import { InMemoryShelfClient, type OpenDesignShelf } from './shelf/local-shelf.ts';
import { handleWriteRequest } from './write/http.ts';
import { listProjectVersions } from './write/reads.ts';

export interface OpenDesignWorkspaceMembership {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'team';
  workspaceMemberId: string;
  role: 'owner' | 'admin' | 'member';
  lifecycleState: 'active' | 'frozen' | 'archived' | 'deleted';
  effectiveWriteAccess: 'writable' | 'read_only' | 'unknown';
  isDefault?: boolean;
  planTier?: string | null;
}

export interface OpenDesignHostIdentity {
  authUserId: string;
  appUserId: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
  activeWorkspaceId: string;
  workspaces: readonly OpenDesignWorkspaceMembership[];
  canSwitchWorkspace?: boolean;
  amrConsoleUrl?: string | null;
}

export interface OpenDesignCloudRuntimeConfig {
  pool: Pool;
  schemaName?: string;
  shelfBaseUrl?: string;
  shelfToken?: string | (() => Promise<string>);
  appPublicOrigin: string;
  previewPublicOrigin?: string;
  previewTokenSecret: string;
  amrConsoleUrl?: string | null;
  archiveStorage?: ArchiveDependencies['storage'];
  archiveQuotas?: Partial<ArchiveQuotas>;
  env?: NodeJS.ProcessEnv;
}

export interface OpenDesignCloudRuntime {
  readonly db: TransactionalDb;
  readonly shelf: OpenDesignShelf;
  readonly presence: PresenceStore;
  readonly appPublicOrigin: string;
  readonly previewPublicOrigin: string | undefined;
  readonly amrConsoleUrl: string | null;
  ensureMigrated(): Promise<void>;
  issuePrivatePreviewToken(input: {
    workspaceId: string;
    projectId: string;
    versionId: string;
    path: string;
    appUserId: string;
    memberId: string;
  }): Promise<{ token: string; expiresAt: string }>;
  verifyPrivatePreviewToken(token: string): Promise<{
    projectId: string;
    revision: string;
    path: string;
    sizeBytes: number;
    contentType?: string;
  }>;
  resolveShelfBinding(
    authorize: AuthorizeDesign,
    workspaceId: string,
    projectId: string,
  ): Promise<{
    projectId: string;
    workspaceId: string;
    shelfProjectId: string;
    headRevision: string;
    currentVersionId: string | null;
    entryPath: string;
    projectMode: 'editable' | 'archived';
    canWrite: boolean;
  }>;
  readonly archiveDepsBase: Pick<ArchiveDependencies, 'db' | 'shelf' | 'storage' | 'tokenStore' | 'quotas'>;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

const PRIVATE_PREVIEW_TTL_SECONDS = 180;

function decodeSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded.trim() || decoded === '.' || decoded === '..' || /[\\/\0]/.test(decoded)) {
      throw new CloudError('INVALID_ARGUMENT', 'Invalid URL parameter');
    }
    return decoded;
  } catch (error) {
    if (error instanceof CloudError) throw error;
    throw new CloudError('INVALID_ARGUMENT', 'Malformed URL parameter');
  }
}

function decodeRelativePath(raw: string): string | null {
  try {
    const parts = raw.split('/').map(decodeURIComponent);
    if (parts.some(seg => !seg.trim() || seg === '.' || seg === '..' || /[\\/\x00-\x1f\x7f]/.test(seg))) {
      return null;
    }
    return parts.join('/');
  } catch {
    return null;
  }
}

function byteRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

function contentDisposition(title: string, format: string): string {
  const name = title.replace(/[\\/:"*?<>|\x00-\x1f\x7f]/g, '_').trim() || 'project';
  const ascii = name.replace(/[^a-zA-Z0-9._ -]+/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
  return `attachment; filename="${ascii}.${format}"; filename*=UTF-8''${encoded}.${format}`;
}

function errorResponse(error: unknown): Response {
  if (error instanceof AuthError) {
    return Response.json({ error: error.message }, { status: error.status, headers: { 'Cache-Control': 'no-store' } });
  }
  if (error instanceof DesignAccessError) {
    const cloud = new CloudError(error.code, error.message, { status: error.status });
    return Response.json(cloud.toJSON(), { status: cloud.status, headers: { 'Cache-Control': 'no-store' } });
  }
  if (error instanceof CloudError) {
    return Response.json(error.toJSON(), { status: error.status, headers: { 'Cache-Control': 'no-store' } });
  }
  return Response.json(
    new CloudError('SERVICE_UNAVAILABLE', 'Design service unavailable').toJSON(),
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );
}

function headerMap(headers: Headers): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function readJsonBody(request: Request, maxBytes = 8 * 1024 * 1024): Promise<unknown> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new CloudError('PAYLOAD_TOO_LARGE', 'Request payload too large');
  }
  const buf = Buffer.from(await request.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new CloudError('PAYLOAD_TOO_LARGE', 'Request payload too large');
  if (buf.byteLength === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new CloudError('INVALID_ARGUMENT', 'Malformed JSON body');
  }
}

export function createOpenDesignCloudRuntime(config: OpenDesignCloudRuntimeConfig): OpenDesignCloudRuntime {
  const schemaName = config.schemaName ?? 'opendesign';
  const db = createSchemaScopedDb(config.pool, schemaName);
  const shelf: OpenDesignShelf = config.shelfBaseUrl
    ? new ShelfClient({ baseUrl: config.shelfBaseUrl, ...(config.shelfToken && { token: config.shelfToken }) })
    : new InMemoryShelfClient();
  const presence = createPresenceStore(config.env ?? process.env);
  const tokenStore = createDbArchiveUploadTokenStore(db);
  const jwtSecret = new TextEncoder().encode(config.previewTokenSecret);
  let migrationPromise: Promise<void> | null = null;

  async function ensureMigrated(): Promise<void> {
    if (!migrationPromise) {
      migrationPromise = migrateOpenDesignSchema(config.pool, { schema: schemaName })
        .then(() => undefined)
        .catch(error => {
          migrationPromise = null;
          throw error;
        });
    }
    await migrationPromise;
  }

  return {
    db,
    shelf,
    presence,
    appPublicOrigin: config.appPublicOrigin,
    previewPublicOrigin: config.previewPublicOrigin,
    amrConsoleUrl: config.amrConsoleUrl ?? null,
    ensureMigrated,
    archiveDepsBase: {
      db,
      shelf,
      tokenStore,
      ...(config.archiveStorage && { storage: config.archiveStorage }),
      ...(config.archiveQuotas && { quotas: config.archiveQuotas }),
    },

    async issuePrivatePreviewToken(input) {
      await ensureMigrated();
      const nowSec = Math.floor(Date.now() / 1000);
      const expSec = nowSec + PRIVATE_PREVIEW_TTL_SECONDS;
      const token = await new SignJWT({
        typ: 'od_private_preview',
        wid: input.workspaceId,
        pid: input.projectId,
        vid: input.versionId,
        path: input.path,
        uid: input.appUserId,
        mid: input.memberId,
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt(nowSec)
        .setExpirationTime(expSec)
        .sign(jwtSecret);
      return { token, expiresAt: new Date(expSec * 1000).toISOString() };
    },

    async verifyPrivatePreviewToken(token: string) {
      await ensureMigrated();
      let payload: Record<string, unknown>;
      try {
        const verified = await jwtVerify(token, jwtSecret, { algorithms: ['HS256'] });
        payload = verified.payload as Record<string, unknown>;
      } catch {
        throw new DesignAccessError('NOT_FOUND', 'Invalid preview token');
      }
      if (payload.typ !== 'od_private_preview') {
        throw new DesignAccessError('NOT_FOUND', 'Invalid preview token type');
      }
      const workspaceId = String(payload.wid ?? '');
      const projectId = String(payload.pid ?? '');
      const versionId = String(payload.vid ?? '');
      const filePath = String(payload.path ?? '');
      const memberId = String(payload.mid ?? '');
      if (!validId(workspaceId) || !validId(projectId) || !validId(versionId) || !filePath || !validId(memberId)) {
        throw new DesignAccessError('NOT_FOUND', 'Malformed preview token');
      }
      const { rows: [project] } = await db.query<DesignProjectRecord>(
        'SELECT * FROM design_projects WHERE project_id = $1 AND workspace_id = $2 AND deleted_at IS NULL',
        [projectId, workspaceId],
      );
      if (!project) throw new DesignAccessError('NOT_FOUND', 'Project not found');
      if (project.visibility === 'private' && project.owner_member_id !== memberId) {
        throw new DesignAccessError('NOT_FOUND', 'Preview denied');
      }
      const { rows: [version] } = await db.query<Pick<DesignVersionRecord, 'shelf_revision' | 'files_manifest'>>(
        'SELECT shelf_revision, files_manifest FROM design_project_versions WHERE project_id = $1 AND version_id = $2',
        [projectId, versionId],
      );
      if (!version) throw new DesignAccessError('NOT_FOUND', 'Version not found');
      const entry = version.files_manifest.find(item => item.path === filePath);
      if (!entry) throw new DesignAccessError('NOT_FOUND', 'File not found');
      return {
        projectId: project.shelf_project_id,
        revision: version.shelf_revision,
        path: entry.path,
        sizeBytes: entry.sizeBytes,
        ...(entry.contentType && { contentType: entry.contentType }),
      };
    },

    async resolveShelfBinding(authorize, workspaceId, projectId) {
      await ensureMigrated();
      const { row, project, context } = await readProject(
        { db, authorizeDesign: authorize, shelf },
        { workspaceId, projectId },
      );
      const caps = computeProjectCapabilities(context, project);
      return {
        projectId: row.project_id,
        workspaceId: row.workspace_id,
        shelfProjectId: row.shelf_project_id,
        headRevision: row.head_revision,
        currentVersionId: row.current_version_id,
        entryPath: row.entry_path,
        projectMode: row.project_mode,
        canWrite: caps.canWrite,
      };
    },
  };
}

function buildAuthorizerForIdentity(
  runtime: OpenDesignCloudRuntime,
  identity: OpenDesignHostIdentity,
  headers: Record<string, string | undefined>,
  searchParams: URLSearchParams,
): AuthorizeDesign {
  const byWorkspace = new Map(identity.workspaces.map(ws => [ws.workspaceId, ws]));
  const headerWs = headers['x-od-workspace-id']?.trim() || searchParams.get('workspaceId')?.trim();
  const scopedWorkspaceId = headerWs && byWorkspace.has(headerWs) ? headerWs : identity.activeWorkspaceId;
  const principal: DesignPrincipal = {
    authUserId: identity.authUserId,
    appUserId: identity.appUserId,
    workspaceId: scopedWorkspaceId,
    allows: () => true,
  };
  const authority: DesignAuthority = {
    async membership(_principal, workspaceId): Promise<ContractADesignAuthContext> {
      const member = byWorkspace.get(workspaceId);
      if (!member) {
        throw new DesignAccessError('WORKSPACE_FORBIDDEN', 'Workspace access denied');
      }
      return Object.freeze({
        authUserId: identity.authUserId,
        appUserId: identity.appUserId,
        workspaceId: member.workspaceId,
        workspaceMemberId: member.workspaceMemberId,
        workspaceType: member.workspaceType,
        role: member.role,
        lifecycleState: member.lifecycleState,
        effectiveWriteAccess: member.effectiveWriteAccess,
        membershipVersion: null,
        credentialKind: 'session' as const,
        credentialRevision: '1',
      });
    },
    async preflight() {
      // Billing preflight is enforced by OpenGame's AMR / SuperAgent Pilot billing layer.
    },
  };
  const contractAAuthorizer = createDesignAuthorize(principal, authority, createProjectAccess(runtime.db));
  const adapted = adaptContractAAuthorizer(contractAAuthorizer);
  const decorated: AuthorizeDesign = async request => {
    const grant = await adapted(request);
    const enrichedContext: DesignAuthContext = {
      ...grant.context,
      displayName: identity.displayName,
      avatarUrl: identity.avatarUrl ?? null,
    };
    return { ...grant, context: enrichedContext };
  };
  return bindSelection(decorated, headers, searchParams);
}

async function serveSnapshotWebResponse(
  request: Request,
  shelf: OpenDesignShelf,
  file: { projectId: string; revision: string; path: string; sizeBytes: number; contentType?: string },
  frameOrigin: string,
): Promise<Response> {
  const size = file.sizeBytes;
  const rawRange = request.headers.get('range');
  const range = rawRange && request.method === 'GET' ? byteRange(rawRange, size) : undefined;
  if (range === null) {
    return new Response('INVALID_RANGE', {
      status: 416,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Range': `bytes */${size}`,
        'Cache-Control': 'no-store',
      },
    });
  }
  const ifNoneMatch = request.headers.get('if-none-match') ?? undefined;
  const result = await shelf.readFileStream({
    projectId: file.projectId,
    revision: file.revision,
    path: file.path,
    signal: request.signal,
    ...(range && { range: `bytes=${range.start}-${range.end}` }),
    ...(ifNoneMatch && { ifNoneMatch }),
  });

  const headers = new Headers({
    'Cache-Control': 'private, no-store, no-transform',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'Content-Security-Policy':
      `frame-ancestors ${frameOrigin}; object-src 'none'; base-uri 'none'; ` +
      "form-action 'none'; default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' https: blob:; " +
      "style-src 'self' 'unsafe-inline' https:; img-src 'self' https: data: blob:; font-src 'self' https: data:; " +
      "media-src 'self' https: data: blob:; connect-src 'self' https:; sandbox allow-scripts",
  });
  if (result.etag) headers.set('ETag', result.etag);
  if (result.status === 'not_modified') {
    return new Response(null, { status: 304, headers });
  }
  const length = range ? range.end - range.start + 1 : size;
  if (result.revision !== file.revision || (result.sizeBytes !== undefined && result.sizeBytes !== length)) {
    await result.stream.cancel();
    return new Response('INVALID_SNAPSHOT', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  headers.set('Content-Type', MIME_TYPES[extname(file.path).toLowerCase()] ?? file.contentType ?? 'application/octet-stream');
  headers.set('Content-Length', String(length));
  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  if (request.method === 'HEAD') {
    await result.stream.cancel();
    return new Response(null, { status: range ? 206 : 200, headers });
  }
  return new Response(result.stream, { status: range ? 206 : 200, headers });
}

/**
 * Handles `/s/:token`, `/s/:token/meta`, `/p/:token/v:gen/*`, and `/private/:token`
 * on the isolated preview origin (and in local dev when sharing a single origin).
 */
export async function handleOpenDesignPreviewRequest(
  request: Request,
  runtime: OpenDesignCloudRuntime,
): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const isPrivate = pathname.startsWith('/private/');
  const viewerMatch = /^\/s\/([\w-]{32})(\/meta)?$/.exec(pathname);
  const contentMatch = /^\/p\/([\w-]{32})\/v(\d+)\/(.+)$/.exec(pathname);
  if (!isPrivate && !viewerMatch && !contentMatch) return null;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('METHOD_NOT_ALLOWED', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  try {
    await runtime.ensureMigrated();
    if (isPrivate) {
      const token = pathname.slice('/private/'.length);
      const asset = await runtime.verifyPrivatePreviewToken(token);
      return await serveSnapshotWebResponse(request, runtime.shelf, asset, new URL(runtime.appPublicOrigin).origin);
    }

    const token = viewerMatch?.[1] ?? contentMatch?.[1];
    if (!token) {
      return new Response('PUBLICATION_NOT_FOUND', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const [row] = (await runtime.db.query<Pick<
      DesignPublicationRecord,
      'public_token' | 'status' | 'generation' | 'title' | 'entry_path' | 'published_at' | 'snapshot_shelf_project_id' | 'files_manifest'
    >>(
      `SELECT public_token, status, generation, title, entry_path, published_at
       ${contentMatch ? ', snapshot_shelf_project_id, files_manifest' : ''}
       FROM design_publications pub WHERE public_token = $1
         AND EXISTS (SELECT 1 FROM design_projects p WHERE p.project_id = pub.project_id
           AND p.workspace_id = pub.workspace_id AND p.deleted_at IS NULL)`,
      [token],
    )).rows;
    if (!row) {
      return new Response('PUBLICATION_NOT_FOUND', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (row.status === 'stopped') {
      return new Response('PUBLICATION_STOPPED', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    const shareOrigin = resolvePublicShareOrigin({
      previewPublicOrigin: runtime.previewPublicOrigin,
      appPublicOrigin: runtime.appPublicOrigin,
    });
    if (contentMatch) {
      if (contentMatch[2] !== String(row.generation) || !Array.isArray(row.files_manifest)) {
        return new Response('PUBLICATION_NOT_FOUND', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      const rel = decodeRelativePath(contentMatch[3]!);
      const entry = rel ? row.files_manifest.find(item => item.path === rel) : undefined;
      if (!entry) {
        return new Response('NOT_FOUND', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      return await serveSnapshotWebResponse(
        request,
        runtime.shelf,
        { ...entry, projectId: row.snapshot_shelf_project_id, revision: '1' },
        shareOrigin,
      );
    }
    if (viewerMatch?.[2]) {
      return Response.json(
        {
          title: row.title,
          entryPath: row.entry_path,
          generation: row.generation,
          publishedAt: row.published_at,
        },
        { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } },
      );
    }
    const safeTitle = row.title
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
    const safeEntry = row.entry_path.split('/').map(encodeURIComponent).join('/');
    const src = `/p/${row.public_token}/v${row.generation}/${safeEntry}`;
    const html =
      `<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title>` +
      '<style>iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style></head><body>' +
      `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${src}"></iframe></body></html>`;
    return new Response(request.method === 'HEAD' ? null : html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    });
  } catch (error) {
    if (error instanceof DesignAccessError && error.status < 500) {
      return new Response('NOT_FOUND', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (error instanceof ShelfError && error.status === 404) {
      return new Response('NOT_FOUND', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    return new Response('SERVICE_UNAVAILABLE', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
}

export interface OpenDesignRouterHooks {
  /** Resolve authenticated OpenGame session into OpenDesign workspaces; return null if unauthenticated. */
  resolveIdentity(c: Context): Promise<OpenDesignHostIdentity | null>;
  /** Optional hook to persist workspace switch back into OpenGame's session. */
  onSelectWorkspace?(c: Context, workspaceId: string): Promise<void>;
}

/**
 * Hono router mounted at `/api/design` inside OpenGame's main API entrypoint.
 * Public catalog routes require no auth; project/collaboration/share routes reuse OpenGame's session.
 */
export function createOpenDesignApiRouter(
  runtime: OpenDesignCloudRuntime,
  hooks: OpenDesignRouterHooks,
): Hono {
  const router = new Hono();

  function buildCatalogHandlers() {
    const dummyAuth: AuthorizeDesign = async () => {
      throw new CloudError('UNAUTHORIZED', 'Sign in to continue');
    };
    return createCollabHandlers({
      db: runtime.db,
      authorizeDesign: dummyAuth,
      shelf: runtime.shelf,
      presence: runtime.presence,
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Public Read-Only Official Catalog (154 templates + 150 baked R2 videos + 152 systems)
  // ---------------------------------------------------------------------------
  router.get('/templates', async () => buildCatalogHandlers().listTemplates());
  router.get('/templates/:templateId/preview', async c => {
    try {
      return await buildCatalogHandlers().getTemplatePreview(decodeSegment(c.req.param('templateId')));
    } catch (error) {
      return errorResponse(error);
    }
  });
  router.get('/design-systems', async () => buildCatalogHandlers().listDesignSystems());
  router.get('/design-systems/:id', async c => {
    try {
      return await buildCatalogHandlers().getDesignSystem(decodeSegment(c.req.param('id')));
    } catch (error) {
      return errorResponse(error);
    }
  });
  router.get('/design-systems/:id/preview/:page', async c => {
    try {
      return await buildCatalogHandlers().getDesignSystemPreview(
        decodeSegment(c.req.param('id')),
        decodeSegment(c.req.param('page')),
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Unified Session & Workspace Context Bridge (no double sign-in)
  // ---------------------------------------------------------------------------
  router.get('/session', async c => {
    try {
      const identity = await hooks.resolveIdentity(c);
      if (!identity) {
        return c.json({ authenticated: false, user: null, activeWorkspace: null, workspaces: [] }, 200);
      }
      const active =
        identity.workspaces.find(ws => ws.workspaceId === identity.activeWorkspaceId) ??
        identity.workspaces[0] ??
        null;
      return c.json(
        {
          authenticated: true,
          user: {
            appUserId: identity.appUserId,
            authUserId: identity.authUserId,
            displayName: identity.displayName,
            email: identity.email ?? null,
            avatarUrl: identity.avatarUrl ?? null,
          },
          activeWorkspaceId: active?.workspaceId ?? identity.activeWorkspaceId ?? null,
          activeWorkspace: active,
          workspaces: identity.workspaces,
          canSwitchWorkspace: identity.canSwitchWorkspace,
          amrConsoleUrl: identity.amrConsoleUrl ?? runtime.amrConsoleUrl,
        },
        200,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/workspaces/select', async c => {
    try {
      const identity = await hooks.resolveIdentity(c);
      if (!identity) throw new CloudError('UNAUTHORIZED', 'Sign in to continue');
      const body = await readJsonBody(c.req.raw, 4096) as Record<string, unknown>;
      const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId.trim() : '';
      if (!validId(workspaceId)) throw new CloudError('INVALID_ARGUMENT', 'workspaceId is required');
      const target = identity.workspaces.find(ws => ws.workspaceId === workspaceId);
      if (!target) throw new CloudError('WORKSPACE_FORBIDDEN', 'Workspace access denied');
      if (hooks.onSelectWorkspace) await hooks.onSelectWorkspace(c, workspaceId);
      return c.json({ ok: true, activeWorkspace: target }, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Authenticated OpenDesign Cloud API (OPEND-7301 Domains 1-5)
  // ---------------------------------------------------------------------------
  async function requireAuth(c: Context) {
    await runtime.ensureMigrated();
    const identity = await hooks.resolveIdentity(c);
    if (!identity) throw new CloudError('UNAUTHORIZED', 'Sign in to continue');
    const url = new URL(c.req.url);
    const hdrs = headerMap(c.req.raw.headers);
    const authorize = buildAuthorizerForIdentity(runtime, identity, hdrs, url.searchParams);
    const handlers = createCollabHandlers({
      db: runtime.db,
      authorizeDesign: authorize,
      shelf: runtime.shelf,
      presence: runtime.presence,
      resolveDisplayName: ctx => ctx.displayName || identity.displayName || ctx.workspaceMemberId,
    });
    const resolveWorkspaceId = (body?: unknown) =>
      selectedWorkspace(hdrs, url.searchParams, body) ?? identity.activeWorkspaceId;
    return { identity, url, hdrs, authorize, handlers, resolveWorkspaceId };
  }

  // Workspace project listing & template/design-system creation
  router.get('/workspaces/:workspaceId/projects', async c => {
    try {
      const { handlers } = await requireAuth(c);
      return await handlers.listWorkspaceProjects(decodeSegment(c.req.param('workspaceId')));
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/workspaces/:workspaceId/projects', async c => {
    try {
      const { handlers, hdrs, url } = await requireAuth(c);
      const workspaceId = decodeSegment(c.req.param('workspaceId'));
      const body = await readJsonBody(c.req.raw);
      const selection = selectedWorkspace(hdrs, url.searchParams, body);
      if (selection && selection !== workspaceId) {
        throw new CloudError('WORKSPACE_FORBIDDEN', 'Conflicting workspace selection');
      }
      return await handlers.createProjectFromTemplate(workspaceId, body);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Trash list & trash/restore/delete
  router.get('/trash', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const projects = await listTrashedProjects(
        { db: runtime.db, authorizeDesign: authorize, presence: runtime.presence },
        { workspaceId: resolveWorkspaceId() },
      );
      return c.json({ projects }, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/projects/:projectId/:trashAction{trash|restore|delete}', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 8192);
      const workspaceId = resolveWorkspaceId(body);
      const action = c.req.param('trashAction') as 'trash' | 'restore' | 'delete';
      const deletedAt = body && typeof body === 'object' && 'deletedAt' in body
        ? (body as Record<string, unknown>).deletedAt
        : undefined;
      const result = await changeProjectTrash(
        { db: runtime.db, authorizeDesign: authorize, presence: runtime.presence },
        { workspaceId, projectId: decodeSegment(c.req.param('projectId')), action, deletedAt },
      );
      return c.json(result, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Project detail & rename
  router.get('/projects/:projectId', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      return await handlers.getProjectDetail({
        workspaceId: resolveWorkspaceId(),
        projectId: decodeSegment(c.req.param('projectId')),
      });
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.patch('/projects/:projectId', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 8192);
      return await handlers.renameProject(
        { workspaceId: resolveWorkspaceId(body), projectId: decodeSegment(c.req.param('projectId')) },
        body,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Visibility, Fork, Move
  router.patch('/projects/:projectId/visibility', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 8192);
      return await handlers.updateProjectVisibility(
        { workspaceId: resolveWorkspaceId(body), projectId: decodeSegment(c.req.param('projectId')) },
        body,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/projects/:projectId/fork', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 16384);
      return await handlers.forkProject(
        { workspaceId: resolveWorkspaceId(body), projectId: decodeSegment(c.req.param('projectId')) },
        body,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/projects/:projectId/move', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 8192);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new CloudError('INVALID_ARGUMENT', 'Project move requires a destination and request ID');
      }
      const { destinationWorkspaceId, requestId } = body as Record<string, unknown>;
      const moved = await moveProject(
        { db: runtime.db, authorizeDesign: authorize, presence: runtime.presence },
        {
          workspaceId: resolveWorkspaceId(body),
          projectId: decodeSegment(c.req.param('projectId')),
          destinationWorkspaceId,
          requestId,
        },
      );
      return c.json(moved, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Internal/SuperAgent Shelf binding lookup
  router.get('/projects/:projectId/shelf-binding', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const binding = await runtime.resolveShelfBinding(
        authorize,
        resolveWorkspaceId(),
        decodeSegment(c.req.param('projectId')),
      );
      return c.json(binding, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Versions & File Stream
  router.get('/projects/:projectId/versions', async c => {
    try {
      const { authorize, resolveWorkspaceId, url } = await requireAuth(c);
      const rows = await listProjectVersions(
        { db: runtime.db, shelf: runtime.shelf, authorizeDesign: authorize },
        { projectId: decodeSegment(c.req.param('projectId')), workspaceId: resolveWorkspaceId() },
        url.searchParams,
      );
      return c.json(rows, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.get('/projects/:projectId/file', async c => {
    try {
      const { authorize, resolveWorkspaceId, url } = await requireAuth(c);
      const filePath = url.searchParams.get('filePath');
      if (
        !filePath ||
        /[\\:\x00-\x1f\x7f]/.test(filePath) ||
        filePath.split('/').some(part => !part.trim() || part === '.' || part === '..')
      ) {
        throw new CloudError('INVALID_ARGUMENT', 'Expected a relative file path');
      }
      const versionId = url.searchParams.get('versionId');
      const projectId = decodeSegment(c.req.param('projectId'));
      const workspaceId = resolveWorkspaceId();
      const { row } = await readProject({ db: runtime.db, authorizeDesign: authorize, shelf: runtime.shelf }, { workspaceId, projectId });
      const { rows: [version] } = await runtime.db.query<Pick<DesignVersionRecord, 'shelf_revision' | 'files_manifest'>>(
        `SELECT shelf_revision, files_manifest FROM design_project_versions
          WHERE project_id = $1 AND ${versionId ? 'version_id' : 'shelf_revision'} = $2`,
        [projectId, versionId ?? row.head_revision],
      );
      if (!version) throw new CloudError('NOT_FOUND', 'Version not found');
      const entry = version.files_manifest.find(item => item.path === filePath);
      if (!entry) throw new CloudError('NOT_FOUND', 'File not found');
      try {
        const result = await runtime.shelf.readFileStream({
          projectId: row.shelf_project_id,
          path: filePath,
          revision: version.shelf_revision,
          signal: c.req.raw.signal,
        });
        if (result.status !== 'ok' || result.revision !== version.shelf_revision) {
          if (result.status === 'ok') await result.stream.cancel();
          throw new CloudError('SHELF_UNAVAILABLE', 'Unexpected file revision');
        }
        const type = entry.contentType || result.contentType || 'application/octet-stream';
        return new Response(result.stream, {
          status: 200,
          headers: {
            'Content-Type': /^[\x20-\x7e]+$/.test(type) ? type : 'application/octet-stream',
            'Cache-Control': 'private, no-store, no-transform',
            'X-Design-Revision': version.shelf_revision,
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch (error) {
        throw mapShelfErrorToCloudError(error, { historicalRevision: version.shelf_revision !== row.head_revision });
      }
    } catch (error) {
      return errorResponse(error);
    }
  });

  // State (with Presence), Snapshot (with 409 Conflict), Restore Version, Agent Changes
  const handleWriteRoute = async (c: Context) => {
    try {
      const { authorize, identity } = await requireAuth(c);
      const url = new URL(c.req.url);
      if (!url.pathname.startsWith('/api/design/')) {
        url.pathname = `/api/design${url.pathname.startsWith('/') ? '' : '/'}${url.pathname}`;
      }
      if (!url.searchParams.has('workspaceId') && !c.req.header('x-od-workspace-id')) {
        url.searchParams.set('workspaceId', identity.activeWorkspaceId);
      }
      const headers = new Headers(c.req.raw.headers);
      if (!headers.has('x-od-workspace-id')) headers.set('x-od-workspace-id', identity.activeWorkspaceId);
      const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD';
      const bodyBytes = hasBody ? Buffer.from(await c.req.raw.arrayBuffer()) : undefined;
      if (bodyBytes && bodyBytes.byteLength > 16 * 1024 * 1024) {
        throw new CloudError('PAYLOAD_TOO_LARGE', 'Snapshot request too large');
      }
      const forwarded = new Request(url, {
        method: c.req.method,
        headers,
        ...(bodyBytes && bodyBytes.byteLength > 0 && { body: bodyBytes }),
      });
      return await handleWriteRequest(
        { db: runtime.db, authorize, shelf: runtime.shelf, presence: runtime.presence },
        forwarded,
      );
    } catch (error) {
      return errorResponse(error);
    }
  };

  router.get('/projects/:projectId/state', handleWriteRoute);
  router.post('/projects/:projectId/snapshot', handleWriteRoute);
  router.post('/projects/:projectId/versions/:versionId/restore', handleWriteRoute);
  router.post('/projects/:projectId/agent-changes', handleWriteRoute);

  // Comments + Preview PNG + Batch Status
  router.get('/projects/:projectId/comments', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      return await handlers.listComments({
        workspaceId: resolveWorkspaceId(),
        projectId: decodeSegment(c.req.param('projectId')),
      });
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/projects/:projectId/comments', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 1_500_000);
      return await handlers.createComment(
        { workspaceId: resolveWorkspaceId(body), projectId: decodeSegment(c.req.param('projectId')) },
        body,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.patch('/projects/:projectId/comments/batch-status', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 64 * 1024);
      return await handlers.batchUpdateCommentsStatus(
        { workspaceId: resolveWorkspaceId(body), projectId: decodeSegment(c.req.param('projectId')) },
        body,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.on(['GET', 'HEAD'], '/projects/:projectId/comments/:commentId/preview', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      return await handlers.getCommentPreview(
        {
          workspaceId: resolveWorkspaceId(),
          projectId: decodeSegment(c.req.param('projectId')),
          commentId: decodeSegment(c.req.param('commentId')),
        },
        c.req.method === 'HEAD',
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.patch('/projects/:projectId/comments/:commentId', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 64 * 1024);
      return await handlers.updateComment(
        {
          workspaceId: resolveWorkspaceId(body),
          projectId: decodeSegment(c.req.param('projectId')),
          commentId: decodeSegment(c.req.param('commentId')),
        },
        body,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.delete('/projects/:projectId/comments/:commentId', async c => {
    try {
      const { handlers, resolveWorkspaceId } = await requireAuth(c);
      return await handlers.deleteComment({
        workspaceId: resolveWorkspaceId(),
        projectId: decodeSegment(c.req.param('projectId')),
        commentId: decodeSegment(c.req.param('commentId')),
      });
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Streaming Offline Export (HTML inline & Streaming ZIP)
  router.get('/projects/:projectId/export', async c => {
    try {
      const { authorize, resolveWorkspaceId, url } = await requireAuth(c);
      const format = url.searchParams.get('format');
      if (format !== 'html' && format !== 'zip') {
        throw new CloudError('INVALID_ARGUMENT', 'Expected html or zip');
      }
      const projectId = decodeSegment(c.req.param('projectId'));
      const workspaceId = resolveWorkspaceId();
      const { rows: [project] } = await runtime.db.query<DesignProjectRecord>(
        'SELECT * FROM design_projects WHERE project_id = $1 AND workspace_id = $2 AND deleted_at IS NULL',
        [projectId, workspaceId],
      );
      if (!project) throw new CloudError('PROJECT_NOT_FOUND', 'Project not found');
      await authorize({
        operation: 'project.export',
        workspaceId,
        project: {
          projectId,
          workspaceId,
          ownerMemberId: project.owner_member_id,
          visibility: project.visibility,
          projectMode: project.project_mode,
        },
      });
      const versionId = url.searchParams.get('versionId');
      let revision = project.head_revision;
      if (versionId) {
        const { rows: [v] } = await runtime.db.query<Pick<DesignVersionRecord, 'shelf_revision'>>(
          'SELECT shelf_revision FROM design_project_versions WHERE project_id = $1 AND version_id = $2',
          [projectId, versionId],
        );
        if (!v) throw new CloudError('VERSION_NOT_FOUND', 'Version not found');
        revision = v.shelf_revision;
      }
      const entry = url.searchParams.get('filePath') ?? project.entry_path ?? 'index.html';
      const target = { projectId: project.shelf_project_id, revision };
      const files = new Map<string, ManifestFileEntry>();
      let cursor: string | undefined;
      do {
        const page = await runtime.shelf.listFiles({ ...target, recursive: true, ...(cursor && { cursor }) });
        for (const item of page.files) files.set(item.path, item);
        cursor = page.nextCursor;
      } while (cursor);

      const open = async (filePath: string) => {
        const res = await runtime.shelf.readFileStream({ ...target, path: filePath, signal: c.req.raw.signal });
        if (res.status !== 'ok') throw new CloudError('SHELF_UNAVAILABLE', 'Unexpected file read');
        return res.stream;
      };

      if (format === 'html') {
        const readBuffer = async (filePath: string) =>
          Buffer.from(await runtime.shelf.readFileBytes({ ...target, path: filePath, signal: c.req.raw.signal }));
        const html = await inlineHtml(entry, files, readBuffer);
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition': contentDisposition(project.title, 'html'),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      const pass = new PassThrough();
      void streamZip(
        [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
        open,
        async chunk => {
          if (!pass.write(chunk)) {
            await new Promise<void>(resolve => pass.once('drain', resolve));
          }
        },
      )
        .then(() => pass.end())
        .catch(err => pass.destroy(err instanceof Error ? err : new Error(String(err))));

      return new Response(Readable.toWeb(pass) as ReadableStream, {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': contentDisposition(project.title, 'zip'),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Public Share Publication (publish, update, stop, resume, new_link)
  router.get('/projects/:projectId/publication', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const publication = await getPublicationStatus(
        {
          db: runtime.db,
          shelf: runtime.shelf,
          authorizeDesign: authorize,
          previewPublicOrigin: runtime.previewPublicOrigin,
          appPublicOrigin: runtime.appPublicOrigin,
        },
        decodeSegment(c.req.param('projectId')),
        resolveWorkspaceId(),
      );
      return c.json({ publication }, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/projects/:projectId/publication', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 16384) as Record<string, unknown>;
      const action = body?.action;
      if (typeof action !== 'string' || !(publicationActions as readonly string[]).includes(action)) {
        throw new CloudError('INVALID_ARGUMENT', 'Invalid publication action');
      }
      const requestId = typeof body.requestId === 'string' && body.requestId.trim()
        ? body.requestId.trim()
        : crypto.randomUUID();
      const versionId = typeof body.versionId === 'string' && body.versionId.trim() ? body.versionId.trim() : undefined;
      const publication = await managePublication(
        {
          db: runtime.db,
          shelf: runtime.shelf,
          authorizeDesign: authorize,
          previewPublicOrigin: runtime.previewPublicOrigin,
          appPublicOrigin: runtime.appPublicOrigin,
        },
        {
          projectId: decodeSegment(c.req.param('projectId')),
          workspaceId: resolveWorkspaceId(body),
          action: action as (typeof publicationActions)[number],
          requestId,
          ...(versionId && { versionId }),
        },
      );
      return c.json({ publication }, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Private Preview Signed Token
  router.post('/projects/:projectId/preview-token', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 16384) as Record<string, unknown>;
      const projectId = decodeSegment(c.req.param('projectId'));
      const workspaceId = resolveWorkspaceId(body);
      const versionId = typeof body?.versionId === 'string' ? body.versionId.trim() : '';
      const filePath = typeof body?.path === 'string' ? body.path.trim() : '';
      if (!validId(versionId) || !filePath) {
        throw new CloudError('INVALID_ARGUMENT', 'versionId and path are required');
      }
      const { project, context } = await readProject(
        { db: runtime.db, authorizeDesign: authorize, shelf: runtime.shelf },
        { workspaceId, projectId },
      );
      await authorize({ operation: 'project.preview', workspaceId, project });
      const { token, expiresAt } = await runtime.issuePrivatePreviewToken({
        workspaceId,
        projectId,
        versionId,
        path: filePath,
        appUserId: context.appUserId,
        memberId: context.workspaceMemberId,
      });
      const previewOrigin = resolvePublicShareOrigin({
        previewPublicOrigin: runtime.previewPublicOrigin,
        appPublicOrigin: runtime.appPublicOrigin,
      });
      return c.json({ url: `${previewOrigin}/private/${token}`, expiresAt }, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  // Desktop Migration Archive Import
  router.post('/archives/negotiate', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 2 * 1024 * 1024) as Record<string, unknown>;
      const workspaceId = resolveWorkspaceId(body);
      const uploadToken = c.req.header('x-od-archive-upload-token') ?? undefined;
      const result = await negotiateArchiveImport(
        { ...runtime.archiveDepsBase, authorize },
        {
          workspaceId,
          sourceProjectId: String(body.sourceProjectId ?? ''),
          files: Array.isArray(body.files) ? (body.files as ManifestFileEntry[]) : [],
          ...(uploadToken && { uploadToken }),
        },
      );
      return c.json(result, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.put('/archives/blobs/:sha256', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const sha256 = decodeSegment(c.req.param('sha256'));
      const workspaceId = resolveWorkspaceId();
      const body = new Uint8Array(await c.req.raw.arrayBuffer());
      const contentType = c.req.header('content-type') ?? undefined;
      const uploadToken = c.req.header('x-od-archive-upload-token') ?? undefined;
      await uploadArchiveBlob(
        { ...runtime.archiveDepsBase, authorize },
        { workspaceId, sha256, body, ...(contentType && { contentType }), ...(uploadToken && { uploadToken }) },
      );
      return c.json({ uploaded: true, sha256 }, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.post('/archives/finalize', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const body = await readJsonBody(c.req.raw, 2 * 1024 * 1024) as Record<string, unknown>;
      const workspaceId = resolveWorkspaceId(body);
      const uploadToken = c.req.header('x-od-archive-upload-token') ?? undefined;
      const result = await finalizeArchiveImport(
        { ...runtime.archiveDepsBase, authorize },
        {
          workspaceId,
          sourceProjectId: String(body.sourceProjectId ?? ''),
          title: String(body.title ?? ''),
          ...(typeof body.entryPath === 'string' && { entryPath: body.entryPath }),
          ...(uploadToken && { uploadToken }),
          files: Array.isArray(body.files) ? (body.files as ManifestFileEntry[]) : [],
        },
      );
      return c.json(result, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  router.delete('/archives/projects/:projectId', async c => {
    try {
      const { authorize, resolveWorkspaceId } = await requireAuth(c);
      const result = await deleteImportedCloudProject(
        { ...runtime.archiveDepsBase, authorize },
        { workspaceId: resolveWorkspaceId(), projectId: decodeSegment(c.req.param('projectId')) },
      );
      return c.json(result, 200);
    } catch (error) {
      return errorResponse(error);
    }
  });

  return router;
}
