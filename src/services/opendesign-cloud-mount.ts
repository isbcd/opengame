import { eq } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import {
  createOpenDesignApiRouter,
  createOpenDesignCloudRuntime,
  handleOpenDesignPreviewRequest,
  type OpenDesignCloudRuntime,
  type OpenDesignHostIdentity,
  type OpenDesignWorkspaceMembership,
} from '../../packages/opendesign-cloud/src/index.ts';
import { shelfAddress, shelfAuthorization } from '../../gateway/cloud/shelf/client.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import type { Database } from '../db/client.ts';
import { authSessions, workspaceMembers, workspaces } from '../db/schema/auth.ts';
import type { AppConfig } from '../infra/config.ts';
import { backfillLegacyDesignProjects } from './opendesign-cloud-records.ts';

type AuthMiddlewareFn = (c: Context<AuthEnv>, next: () => Promise<void>) => Promise<Response | void>;

export interface OpenDesignCloudMount {
  readonly runtime: OpenDesignCloudRuntime;
  readonly apiRouter: Hono;
  handlePreview(request: Request): Promise<Response | null>;
}

function mapRole(
  amrRole: string | null | undefined,
  localRole: string,
): 'owner' | 'admin' | 'member' {
  if (amrRole === 'owner' || amrRole === 'admin' || amrRole === 'member') return amrRole;
  if (localRole === 'owner') return 'owner';
  if (localRole === 'admin') return 'admin';
  return 'member';
}

function mapLifecycle(
  state: string | null | undefined,
  effectiveWriteAccess: string | undefined,
): 'active' | 'frozen' | 'archived' | 'deleted' {
  if (state === 'frozen' || state === 'archived' || state === 'deleted') return state;
  if (effectiveWriteAccess === 'read_only') return 'frozen';
  return 'active';
}

/**
 * Mount OpenDesign Cloud (`OPEND-7301` Domains 1-5) in-process inside OpenGame's Cloud API.
 * Shares OpenGame's PostgreSQL pool (in isolated `opendesign` schema), OIDC/AMR session auth,
 * Shelf client (`SHELF_BASE_URL`), and isolated preview origin (`PREVIEW_PUBLIC_ORIGIN`).
 */
export function createOpenDesignCloudMount(deps: {
  db: Database;
  config: AppConfig;
  authMiddleware: AuthMiddlewareFn;
  previewTokenSecret: string;
}): OpenDesignCloudMount {
  const { db, config, authMiddleware, previewTokenSecret } = deps;
  const shelfBaseUrl = shelfAddress(process.env);
  const shelfToken = shelfBaseUrl ? shelfAuthorization(process.env) : undefined;

  const runtime = createOpenDesignCloudRuntime({
    pool: db.$client,
    schemaName: 'opendesign',
    ...(shelfBaseUrl && { shelfBaseUrl }),
    ...(shelfToken && { shelfToken }),
    appPublicOrigin: config.APP_PUBLIC_ORIGIN,
    previewPublicOrigin: config.PREVIEW_PUBLIC_ORIGIN ?? config.APP_GAME_PREVIEW_ORIGIN ?? undefined,
    previewTokenSecret,
    amrConsoleUrl: config.OPENDESIGN_CONSOLE_URL ?? null,
    env: process.env,
  });

  // Backfill any pre-existing legacy `public.design_projects` rows once per process right after
  // schema migration (non-destructive, zero Shelf file copying, idempotent).
  let legacyBackfillPromise: Promise<void> | null = null;
  function ensureLegacyBackfill(): Promise<void> {
    if (!legacyBackfillPromise) {
      legacyBackfillPromise = runtime
        .ensureMigrated()
        .then(() => backfillLegacyDesignProjects(db))
        .then(() => undefined)
        .catch(() => {
          legacyBackfillPromise = null;
        });
    }
    return legacyBackfillPromise;
  }

  async function resolveIdentity(c: Context): Promise<OpenDesignHostIdentity | null> {
    await ensureLegacyBackfill();
    const authCtx = c as unknown as Context<AuthEnv>;
    let auth = authCtx.get('auth');
    if (!auth) {
      let authorized = false;
      try {
        await authMiddleware(authCtx, async () => {
          authorized = true;
        });
      } catch {
        return null;
      }
      if (!authorized) return null;
      auth = authCtx.get('auth');
    }
    if (!auth) return null;

    const rows = await db
      .select({
        workspaceId: workspaces.id,
        externalWorkspaceId: workspaces.externalWorkspaceId,
        workspaceName: workspaces.name,
        workspaceType: workspaces.workspaceType,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, auth.userId));

    const activeCanonicalId = auth.externalWorkspaceId || auth.workspaceId;
    const memberships: OpenDesignWorkspaceMembership[] = [];
    const seenIds = new Set<string>();
    const directory = authCtx.get('designWorkspaceIds');

    for (const row of rows) {
      const canonicalId = row.externalWorkspaceId || row.workspaceId;
      if (directory && !directory.has(canonicalId)) continue;
      if (seenIds.has(canonicalId)) continue;
      seenIds.add(canonicalId);
      const isActive = row.workspaceId === auth.workspaceId || canonicalId === activeCanonicalId;
      const role = isActive
        ? mapRole(auth.amrWorkspaceRole, row.role)
        : mapRole(undefined, row.role);
      const effectiveWriteAccess = isActive
        ? (auth.effectiveWriteAccess ?? 'writable')
        : 'writable';
      const lifecycleState = isActive
        ? mapLifecycle(auth.amrWorkspaceLifecycleState, effectiveWriteAccess)
        : 'active';
      memberships.push({
        workspaceId: canonicalId,
        workspaceName: row.workspaceName || (row.workspaceType === 'team' ? 'Team' : 'Personal'),
        workspaceType: row.workspaceType === 'team' ? 'team' : 'personal',
        // Keep workspaceMemberId deterministic across active/inactive workspaces, SuperAgent Pilot
        // turns, and legacy project backfills so ownership checks always align.
        workspaceMemberId: auth.userId,
        role,
        lifecycleState,
        effectiveWriteAccess,
        isDefault: row.workspaceType !== 'team',
        planTier: null,
      });
    }

    if (!seenIds.has(activeCanonicalId)) {
      const effectiveWriteAccess = auth.effectiveWriteAccess ?? 'writable';
      memberships.unshift({
        workspaceId: activeCanonicalId,
        workspaceName: auth.workspaceType === 'team' ? 'Team' : 'Personal',
        workspaceType: auth.workspaceType === 'team' ? 'team' : 'personal',
        workspaceMemberId: auth.userId,
        role: mapRole(auth.amrWorkspaceRole, auth.role),
        lifecycleState: mapLifecycle(auth.amrWorkspaceLifecycleState, effectiveWriteAccess),
        effectiveWriteAccess,
        isDefault: auth.workspaceType !== 'team',
        planTier: null,
      });
    }

    return {
      authUserId: auth.authUserId || auth.userId,
      appUserId: auth.appUserId || auth.userId,
      displayName: auth.displayName || auth.email || auth.userId,
      email: auth.email ?? null,
      avatarUrl: auth.avatarUrl ?? null,
      activeWorkspaceId: activeCanonicalId,
      workspaces: memberships,
      canSwitchWorkspace: memberships.length > 1,
      amrConsoleUrl: config.OPENDESIGN_CONSOLE_URL ?? null,
    };
  }

  async function onSelectWorkspace(c: Context, targetCanonicalId: string): Promise<void> {
    const authCtx = c as unknown as Context<AuthEnv>;
    const auth = authCtx.get('auth');
    if (!auth?.sessionId) return;
    const rows = await db
      .select({ id: workspaces.id, externalWorkspaceId: workspaces.externalWorkspaceId })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, auth.userId));
    const matched = rows.find(
      row => row.externalWorkspaceId === targetCanonicalId || row.id === targetCanonicalId,
    );
    if (!matched) return;
    await db
      .update(authSessions)
      .set({ workspaceId: matched.id })
      .where(eq(authSessions.id, auth.sessionId));
  }

  const apiRouter = createOpenDesignApiRouter(runtime, {
    resolveIdentity,
    onSelectWorkspace,
  });

  return {
    runtime,
    apiRouter,
    handlePreview: (request: Request) => handleOpenDesignPreviewRequest(request, runtime),
  };
}
