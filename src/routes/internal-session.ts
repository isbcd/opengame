import { and, eq, gt, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type {
  OpenGameResolvedWorkspace,
  OpenGameSessionResolveRequest,
  OpenGameSessionResolveResponse,
  OpenGameWorkspaceLifecycleState,
  OpenGameWorkspaceRole,
  OpenGameWorkspaceSelectRequest,
  OpenGameWorkspaceSelectResponse,
} from '../../packages/opendesign-contracts/src/index.ts';
import { createDevTenantProvisioner } from '../auth/dev-auth.ts';
import type { AmrIdentityClient } from '../auth/amr-identity.ts';
import {
  parseCookies,
  readBrowserSessionToken,
  resolveBrowserSession,
  sessionCacheKey,
} from '../auth/session.ts';
import {
  timingSafeStringEqual,
  type AuthKeyValueCache,
  type AuthStore,
  type UserWorkspaceSummary,
} from '../auth/store.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { isCloudError } from '../contracts/errors.ts';
import type { Database } from '../db/client.ts';
import { authSessions } from '../db/schema/auth.ts';
import type { AppConfig } from '../infra/config.ts';

export interface InternalSessionRoutesDeps {
  config: AppConfig;
  db: Database;
  store: AuthStore;
  cache?: AuthKeyValueCache;
  amrIdentity?: AmrIdentityClient;
}

function mapRoleToOpenDesign(role: string): OpenGameWorkspaceRole {
  if (role === 'owner') return 'owner';
  if (role === 'admin') return 'admin';
  return 'member';
}

function mapLifecycleState(raw: string | undefined): OpenGameWorkspaceLifecycleState {
  switch (raw) {
    case 'active':
    case 'billing_past_due':
    case 'locked':
    case 'frozen':
    case 'archived':
    case 'deleted':
      return raw;
    default:
      return 'active';
  }
}

function canonicalWorkspaceIdOf(ws: Pick<UserWorkspaceSummary, 'id' | 'externalWorkspaceId'>): string {
  return ws.externalWorkspaceId?.trim() || ws.id;
}

/**
 * Contract 1 internal HTTP routes mounted on `opengame-api`:
 * - `POST /api/internal/session/resolve`
 * - `POST /api/internal/session/workspace`
 *
 * Protected strictly by `x-internal-service-token` (`OPENGAME_SESSION_RESOLVE_TOKEN`).
 * Never exposed through public ALB / Ingress rules.
 */
export function createInternalSessionRoutes(deps: InternalSessionRoutesDeps): Hono {
  const app = new Hono();
  const expectedToken = deps.config.OPENGAME_SESSION_RESOLVE_TOKEN;
  if (!expectedToken) {
    return app;
  }

  const provisionDev = createDevTenantProvisioner(deps.store, deps.config);

  const verifyInternalToken = (rawHeader: string | undefined): boolean => {
    const supplied = rawHeader?.trim();
    if (!supplied) return false;
    return timingSafeStringEqual(supplied, expectedToken);
  };

  async function resolveRequestAuth(body: {
    cookie?: string;
    authorization?: string;
    workspaceId?: string;
  }): Promise<{
    auth: AuthContext;
    sessionId: string;
    tokenHash?: string;
    mode: 'oidc' | 'dev';
  } | null> {
    const cookies = parseCookies(body.cookie);
    const sessionToken = readBrowserSessionToken(cookies);
    if (sessionToken) {
      const resolved = await resolveBrowserSession(deps.store, sessionToken, {
        authMode: deps.config.AUTH_MODE,
        cache: deps.cache,
      });
      if (!resolved) return null;
      let auth = resolved.auth;
      if (deps.config.AUTH_MODE === 'oidc' && deps.amrIdentity) {
        auth = await deps.amrIdentity.verifyAndEnrichAuthContext(deps.store, auth);
      }
      return {
        auth,
        sessionId: auth.sessionId ?? resolved.tokenHash.slice(0, 24),
        tokenHash: resolved.tokenHash,
        mode: deps.config.AUTH_MODE,
      };
    }

    if (deps.config.AUTH_MODE === 'dev') {
      const auth = await provisionDev();
      return {
        auth,
        sessionId: 'dev-session',
        mode: 'dev',
      };
    }

    return null;
  }

  app.post('/api/internal/session/resolve', async (c) => {
    if (!verifyInternalToken(c.req.header('x-internal-service-token'))) {
      return c.json({ code: 'UNAUTHORIZED', error: 'Invalid internal service token' }, 401);
    }

    let rawBody: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      rawBody = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'Malformed JSON body' }, 400);
    }

    // Mode A: Session liveness probe for isolated private preview verification.
    if (typeof rawBody.sessionId === 'string' && rawBody.sessionId.trim()) {
      const sessionId = rawBody.sessionId.trim();
      if (deps.config.AUTH_MODE === 'dev' && sessionId === 'dev-session') {
        return c.json({ active: true });
      }
      const rows = await deps.db
        .select({ id: authSessions.id })
        .from(authSessions)
        .where(
          and(
            eq(authSessions.id, sessionId),
            isNull(authSessions.revokedAt),
            gt(authSessions.expiresAt, new Date()),
          ),
        )
        .limit(1);
      return c.json({ active: rows.length > 0 });
    }

    // Mode B: Full session + canonical workspace resolution for `/api/design/*`.
    const body = rawBody as OpenGameSessionResolveRequest;
    try {
      const resolved = await resolveRequestAuth(body);
      if (!resolved) {
        return c.json({ authenticated: false }, 200);
      }

      const { auth, sessionId, mode } = resolved;
      const user = await deps.store.findUserById(auth.userId);
      const localWorkspaces = await deps.store.listUserWorkspaces(auth.userId);
      const canonicalAppUserId = auth.appUserId?.trim() || user?.appUserId?.trim() || auth.userId;
      const authUserId = auth.authUserId?.trim() || user?.oidcSub?.trim() || auth.userId;

      const requestedWorkspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
      const activeLocal = localWorkspaces.find(w => w.id === auth.workspaceId) ?? localWorkspaces[0];
      const activeCanonicalId = auth.externalWorkspaceId?.trim() || (activeLocal ? canonicalWorkspaceIdOf(activeLocal) : auth.workspaceId);

      // Enrich live AMR workspace metadata in OIDC mode so member IDs, lifecycle state, and freeze flags stay canonical.
      const amrWorkspacesById = new Map<string, {
        workspaceMemberId?: string;
        role: OpenGameWorkspaceRole;
        workspaceType: 'personal' | 'team';
        workspaceName: string;
        lifecycleState: OpenGameWorkspaceLifecycleState;
        effectiveWriteAccess: 'writable' | 'read_only';
      }>();

      if (mode === 'oidc' && deps.amrIdentity && authUserId) {
        const lookupTarget = requestedWorkspaceId || activeCanonicalId;
        const amrResult = await deps.amrIdentity.lookupIdentity(authUserId, {
          ...(lookupTarget ? { externalWorkspaceId: lookupTarget } : {}),
        }).catch(() => null);
        if (amrResult?.kind === 'inactive' || amrResult?.kind === 'user_not_found') {
          return c.json({ authenticated: false }, 200);
        }
        if (amrResult?.kind === 'ok') {
          const data = amrResult.data;
          if (data.workspace) {
            amrWorkspacesById.set(data.workspace.workspaceId, {
              workspaceMemberId: data.workspace.workspaceMemberId,
              role: mapRoleToOpenDesign(data.workspace.role),
              workspaceType: data.workspace.workspaceType === 'team' ? 'team' : 'personal',
              workspaceName: data.workspace.workspaceName,
              lifecycleState: mapLifecycleState(data.workspace.lifecycleState),
              effectiveWriteAccess: data.workspace.effectiveWriteAccess === 'writable' ? 'writable' : 'read_only',
            });
          }
          for (const entry of data.workspaces ?? []) {
            if (!amrWorkspacesById.has(entry.workspaceId)) {
              const locked = entry.lifecycleState !== 'active' && entry.lifecycleState !== 'billing_past_due';
              amrWorkspacesById.set(entry.workspaceId, {
                role: mapRoleToOpenDesign(entry.role),
                workspaceType: entry.workspaceType === 'team' ? 'team' : 'personal',
                workspaceName: entry.workspaceName,
                lifecycleState: mapLifecycleState(entry.lifecycleState),
                effectiveWriteAccess: locked ? 'read_only' : 'writable',
              });
            }
          }
        }
      }

      const workspaceMap = new Map<string, OpenGameResolvedWorkspace>();
      for (const localWs of localWorkspaces) {
        const canonicalId = canonicalWorkspaceIdOf(localWs);
        const amrInfo = amrWorkspacesById.get(canonicalId);
        const isActive = localWs.id === auth.workspaceId || canonicalId === activeCanonicalId;
        const effectiveWriteAccess: 'writable' | 'read_only' = amrInfo
          ? amrInfo.effectiveWriteAccess
          : isActive && auth.effectiveWriteAccess === 'read_only'
            ? 'read_only'
            : localWs.role === 'viewer'
              ? 'read_only'
              : 'writable';

        workspaceMap.set(canonicalId, {
          workspaceId: canonicalId,
          workspaceName: amrInfo?.workspaceName || localWs.name,
          workspaceType: amrInfo?.workspaceType ?? (localWs.workspaceType === 'team' ? 'team' : 'personal'),
          workspaceMemberId: amrInfo?.workspaceMemberId || canonicalAppUserId,
          role: amrInfo?.role ?? mapRoleToOpenDesign(localWs.role),
          lifecycleState: amrInfo?.lifecycleState ?? 'active',
          effectiveWriteAccess,
          isDefault: (amrInfo?.workspaceType ?? localWs.workspaceType) !== 'team',
          planTier: user?.planTier ?? null,
        });
      }

      // Include any live AMR team workspaces not yet projected into local `workspaces`.
      for (const [canonicalId, amrInfo] of amrWorkspacesById) {
        if (!workspaceMap.has(canonicalId)) {
          workspaceMap.set(canonicalId, {
            workspaceId: canonicalId,
            workspaceName: amrInfo.workspaceName,
            workspaceType: amrInfo.workspaceType,
            workspaceMemberId: amrInfo.workspaceMemberId || canonicalAppUserId,
            role: amrInfo.role,
            lifecycleState: amrInfo.lifecycleState,
            effectiveWriteAccess: amrInfo.effectiveWriteAccess,
            isDefault: amrInfo.workspaceType !== 'team',
            planTier: user?.planTier ?? null,
          });
        }
      }

      const workspaces = [...workspaceMap.values()];
      if (requestedWorkspaceId && !workspaceMap.has(requestedWorkspaceId)) {
        return c.json({ code: 'WORKSPACE_FORBIDDEN', error: 'Workspace membership not found' }, 403);
      }

      const response: OpenGameSessionResolveResponse = {
        authenticated: true,
        mode,
        sessionId,
        credentialRevision: `${sessionId}:${canonicalAppUserId}`,
        user: {
          authUserId,
          appUserId: canonicalAppUserId,
          displayName: auth.displayName || user?.displayName || auth.email || 'User',
          email: auth.email ?? user?.email ?? null,
          avatarUrl: auth.avatarUrl ?? user?.avatarUrl ?? null,
        },
        activeWorkspaceId: workspaceMap.has(activeCanonicalId)
          ? activeCanonicalId
          : (workspaces[0]?.workspaceId ?? activeCanonicalId),
        workspaces,
        canSwitchWorkspace: workspaces.length > 1,
        amrConsoleUrl: deps.config.OPENDESIGN_CONSOLE_URL || null,
      };
      return c.json(response, 200);
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 500 | 503);
      }
      return c.json({ code: 'AUTH_UNAVAILABLE', error: 'Session resolution failed' }, 503);
    }
  });

  app.post('/api/internal/session/workspace', async (c) => {
    if (!verifyInternalToken(c.req.header('x-internal-service-token'))) {
      return c.json({ code: 'UNAUTHORIZED', error: 'Invalid internal service token' }, 401);
    }

    let body: OpenGameWorkspaceSelectRequest;
    try {
      body = (await c.req.json()) as OpenGameWorkspaceSelectRequest;
    } catch {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'Malformed JSON body' }, 400);
    }
    const targetId = typeof body?.workspaceId === 'string' ? body.workspaceId.trim() : '';
    if (!targetId) {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'workspaceId is required' }, 400);
    }

    try {
      const resolved = await resolveRequestAuth(body);
      if (!resolved) {
        return c.json({ code: 'UNAUTHORIZED', error: 'Authentication required' }, 401);
      }
      const { auth, tokenHash, mode } = resolved;
      const localWorkspaces = await deps.store.listUserWorkspaces(auth.userId);
      let matched = localWorkspaces.find(
        w => w.id === targetId || (w.externalWorkspaceId && w.externalWorkspaceId === targetId),
      );

      // In OIDC mode, project an authorized AMR workspace on first switch if not yet materialized locally.
      if (!matched && mode === 'oidc' && deps.amrIdentity && auth.authUserId) {
        const amrResult = await deps.amrIdentity.lookupIdentity(auth.authUserId, {
          externalWorkspaceId: targetId,
        }).catch(() => null);
        if (amrResult?.kind === 'ok' && amrResult.data.workspace) {
          const ws = amrResult.data.workspace;
          const projected = await deps.store.projectAmrUserAndWorkspace({
            oidcSub: amrResult.data.authUserId,
            appUserId: amrResult.data.appUserId,
            email: amrResult.data.email,
            displayName: amrResult.data.name || amrResult.data.email || 'User',
            avatarUrl: amrResult.data.image,
            externalWorkspaceId: ws.workspaceId,
            workspaceName: ws.workspaceName,
            workspaceType: ws.workspaceType === 'team' ? 'team' : 'personal',
            role: ws.role === 'owner' ? 'owner' : ws.role === 'admin' ? 'admin' : 'editor',
          });
          matched = {
            id: projected.workspace.id,
            slug: projected.workspace.slug,
            name: projected.workspace.name,
            role: projected.role,
            externalWorkspaceId: projected.workspace.externalWorkspaceId,
            workspaceType: projected.workspace.workspaceType === 'team' ? 'team' : 'personal',
          };
        }
      }

      if (!matched) {
        return c.json({ code: 'WORKSPACE_FORBIDDEN', error: 'Workspace membership not found' }, 403);
      }

      if (auth.sessionId && tokenHash) {
        await deps.store.updateSessionWorkspace(auth.sessionId, matched.id);
        await deps.cache?.del(sessionCacheKey(tokenHash)).catch(() => {});
      }

      const response: OpenGameWorkspaceSelectResponse = {
        ok: true,
        activeWorkspaceId: canonicalWorkspaceIdOf(matched),
      };
      return c.json(response, 200);
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 500 | 503);
      }
      return c.json({ code: 'AUTH_UNAVAILABLE', error: 'Workspace switch failed' }, 503);
    }
  });

  return app;
}
