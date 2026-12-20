import { timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import {
  HOST_SESSION_RESOLVE_PATH,
  INTERNAL_SERVICE_TOKEN_HEADER,
  type TvSessionResolveIdentity,
  type TvSessionResolveWorkspace,
} from '../../packages/opentv-contracts/index.ts';
import { resolveNodeProductId } from '../../shared/product-identity.ts';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import type { AmrIdentityClient } from '../auth/amr-identity.ts';
import { parseCookies, readBrowserSessionToken, resolveBrowserSession } from '../auth/session.ts';
import type { AuthKeyValueCache, AuthStore } from '../auth/store.ts';
import type { AuthMode } from '../contracts/auth.ts';

function verifyServiceToken(actual: string | undefined, expected: string | undefined): boolean {
  if (!actual || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface OpentvSessionResolveOptions {
  authStore: AuthStore;
  authCache?: AuthKeyValueCache;
  authMode: AuthMode;
  amrIdentity?: AmrIdentityClient;
  serviceToken?: string;
}

/**
 * Contract ① (`opentv-api` -> `opengame-api`):
 * Resolves a browser `om_session` cookie into normalized user + workspace membership metadata
 * over internal service HTTP so `opentv-api` never touches the host database directly.
 */
export function mountOpentvSessionResolve<TEnv extends { Variables: Record<string, unknown> }>(
  app: Hono<TEnv>,
  options: OpentvSessionResolveOptions,
): void {
  app.post(HOST_SESSION_RESOLVE_PATH, async (c) => {
    const productTokenKey = `${resolveNodeProductId().toUpperCase()}_SESSION_RESOLVE_TOKEN`;
    const expectedToken =
      options.serviceToken ??
      runtimeEnv.get('sessionResolveToken') ??
      runtimeEnv.source[productTokenKey]?.trim();
    if (!expectedToken) {
      return c.json({ error: 'session_resolve_disabled' }, 503);
    }
    const provided = c.req.header(INTERNAL_SERVICE_TOKEN_HEADER);
    if (!verifyServiceToken(provided, expectedToken)) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    const cookies = parseCookies(c.req.header('cookie'));
    const rawToken = readBrowserSessionToken(cookies);
    if (!rawToken) {
      return c.json({ authenticated: false }, 401);
    }

    const resolved = await resolveBrowserSession(options.authStore, rawToken, {
      authMode: options.authMode,
      cache: options.authCache,
    });
    if (!resolved) {
      return c.json({ authenticated: false }, 401);
    }

    const body = (await c.req.json().catch(() => {
      // fail-open: empty or non-JSON body defaults to resolving the active workspace
      return null;
    })) as { workspaceId?: unknown } | null;
    const requestedWorkspaceId =
      typeof body?.workspaceId === 'string' && /^[\w-]+$/.test(body.workspaceId)
        ? body.workspaceId
        : undefined;

    const userWorkspaces = await options.authStore.listUserWorkspaces(resolved.auth.userId);
    const activeWorkspaceId = resolved.auth.externalWorkspaceId ?? resolved.auth.workspaceId;
    const authUserId = resolved.auth.authUserId ?? resolved.auth.userId;
    const appUserId = resolved.auth.appUserId ?? resolved.auth.userId;

    const workspaces: TvSessionResolveWorkspace[] = [];
    const seen = new Set<string>();
    const addWorkspace = (entry: TvSessionResolveWorkspace) => {
      if (!entry.workspaceId || seen.has(entry.workspaceId)) return;
      seen.add(entry.workspaceId);
      workspaces.push(entry);
    };

    // Add the active session workspace first so its authoritative AMR memberId/writable state wins.
    if (activeWorkspaceId) {
      addWorkspace({
        workspaceId: activeWorkspaceId,
        memberId: resolved.auth.amrWorkspaceMemberId ?? appUserId,
        role: resolved.auth.role,
        writable:
          resolved.auth.role !== 'viewer' &&
          resolved.auth.effectiveWriteAccess !== 'read_only' &&
          resolved.auth.amrWorkspaceLifecycleState !== 'locked',
        frozen: resolved.auth.amrWorkspaceLifecycleState === 'locked',
      });
    }

    for (const ws of userWorkspaces) {
      const writable = ws.role !== 'viewer';
      if (ws.externalWorkspaceId) {
        addWorkspace({
          workspaceId: ws.externalWorkspaceId,
          memberId: appUserId,
          role: ws.role,
          writable,
          frozen: false,
        });
      }
      addWorkspace({
        workspaceId: ws.id,
        memberId: appUserId,
        role: ws.role,
        writable,
        frozen: false,
      });
    }

    // If AMR identity lookup is wired and a workspace is targeted, check live AMR revocation / write status.
    let frozen = false;
    const targetWs = requestedWorkspaceId ?? activeWorkspaceId;
    if (options.amrIdentity && resolved.auth.authUserId && targetWs) {
      try {
        const lookup = await options.amrIdentity.lookupIdentity(resolved.auth.authUserId, {
          externalWorkspaceId: targetWs,
        });
        if (lookup.kind !== 'ok') {
          return c.json({ authenticated: false }, 401);
        }
        const amrRecord = lookup.data;
        if (amrRecord.active !== true || amrRecord.status !== 'active' || amrRecord.accessRevokedAt != null) {
          return c.json({ authenticated: false }, 401);
        }
        const liveWs = amrRecord.workspace;
        if (liveWs && liveWs.workspaceId === targetWs) {
          const isLocked = liveWs.lifecycleState === 'locked';
          const liveWritable = !isLocked && liveWs.effectiveWriteAccess === 'writable';
          const existing = workspaces.find((w) => w.workspaceId === targetWs);
          if (existing) {
            existing.memberId = liveWs.workspaceMemberId || existing.memberId;
            existing.role = liveWs.role || existing.role;
            existing.writable = existing.writable && liveWritable;
            existing.frozen = isLocked;
          } else {
            addWorkspace({
              workspaceId: liveWs.workspaceId,
              memberId: liveWs.workspaceMemberId || appUserId,
              role: liveWs.role || 'member',
              writable: liveWritable,
              frozen: isLocked,
            });
          }
        }
      } catch {
        // fail-closed for writes if AMR live check cannot confirm status
        frozen = true;
      }
    }

    const identity: TvSessionResolveIdentity = {
      authenticated: true,
      authUserId,
      appUserId,
      activeWorkspaceId,
      workspaces,
      frozen,
      sessionId: resolved.auth.sessionId ?? resolved.tokenHash,
    };
    return c.json(identity, 200);
  });
}
