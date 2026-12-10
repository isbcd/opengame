/**
 * Hono BFF mount for `@powerformer-internal/media-sdk/server` on OpenGame Cloud.
 *
 * Mounts the runtime-agnostic Web Fetch handler natively under `/motion-api/media-sdk` and
 * `/cloud-api/media-sdk` with strict multi-tenant workspace/user header isolation and cross-tenant
 * `assertTaskAccess` enforcement backed by the shared Redis/memory cache.
 */

import { Hono } from 'hono';
import { createMediaServerHandler, type MediaServerHandler } from '@powerformer-internal/media-sdk/server';
import type { MediaClient } from '@powerformer-internal/media-sdk';
import type { AuthEnv } from '../auth/middleware.ts';
import { getAuthContext } from '../auth/middleware.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { gatewayCallContextFromAuth, type GatewayCallContext, type PlatformModelGateway } from '../services/model-gateway.ts';
import type { ModelCatalogCache } from '../services/opendesign-adapter.ts';

export type MediaSdkCapableGateway = PlatformModelGateway & {
  getMediaSdkClient(): MediaClient;
  getMediaSdkTenantHeaders(ctx: GatewayCallContext): Record<string, string>;
  getMediaSdkCache?(): ModelCatalogCache | undefined;
};

export function isMediaSdkCapableGateway(gateway: PlatformModelGateway): gateway is MediaSdkCapableGateway {
  return (
    typeof (gateway as Partial<MediaSdkCapableGateway>).getMediaSdkClient === 'function' &&
    typeof (gateway as Partial<MediaSdkCapableGateway>).getMediaSdkTenantHeaders === 'function'
  );
}

export interface MediaSdkRoutesDeps {
  readonly gateway: PlatformModelGateway;
  readonly basePath: string;
  readonly cache?: ModelCatalogCache;
  readonly livePublicCatalog?: boolean;
}

const MAX_TRACKED_CLOUD_OWNERS = 1024;
const TASK_OWNER_KEY_PREFIX = 'om:media-sdk:task-owner:';
const TASK_OWNER_TTL_SECONDS = 24 * 60 * 60;

export function createMediaSdkRoutes(deps: MediaSdkRoutesDeps): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();
  const authByRequest = new WeakMap<Request, AuthContext>();
  const localTaskOwners = new Map<string, string>();
  let handler: MediaServerHandler | undefined;

  if (isMediaSdkCapableGateway(deps.gateway)) {
    const gw = deps.gateway;
    const sharedCache = deps.cache ?? gw.getMediaSdkCache?.();

    const rememberOwner = async (modality: string, taskId: string, workspaceId: string): Promise<void> => {
      const key = `${modality}:${taskId}`;
      if (localTaskOwners.size >= MAX_TRACKED_CLOUD_OWNERS) {
        const oldest = localTaskOwners.keys().next().value;
        if (oldest) localTaskOwners.delete(oldest);
      }
      localTaskOwners.set(key, workspaceId);
      if (sharedCache) {
        await sharedCache.set(`${TASK_OWNER_KEY_PREFIX}${key}`, workspaceId, TASK_OWNER_TTL_SECONDS);
      }
    };

    const resolveOwner = async (modality: string, taskId: string): Promise<string | null> => {
      const key = `${modality}:${taskId}`;
      if (sharedCache) {
        const remote = await sharedCache.get(`${TASK_OWNER_KEY_PREFIX}${key}`);
        if (remote) return remote;
      }
      return localTaskOwners.get(key) ?? null;
    };

    handler = createMediaServerHandler({
      client: gw.getMediaSdkClient(),
      basePath: deps.basePath,
      livePublicCatalog: deps.livePublicCatalog ?? true,
      backgroundDelivery: false,
      resolveRequestContext: (request) => {
        const auth = authByRequest.get(request);
        if (!auth) {
          throw Object.assign(new Error('Authentication required'), {
            status: 401,
            code: 'unauthorized',
          });
        }
        const callCtx = gatewayCallContextFromAuth(auth);
        const headers = gw.getMediaSdkTenantHeaders(callCtx);
        return {
          // Never pass OpenGame's internal DB `auth.workspaceId` as SDK `workspaceId` (which overwrites
          // `X-Vela-Workspace-Id` on upstream AMR calls): `headers` already carries `externalWorkspaceId`
          // in S2S internal mode and intentionally omits it in dev Bearer mode.
          tenantId: auth.workspaceId,
          userId: auth.userId,
          scopeKey: `ws:${auth.workspaceId}`,
          headers,
        };
      },
      onTaskSubmitted: async (ctx, snapshot) => {
        if (!ctx.tenantId) return;
        await rememberOwner(snapshot.modality, snapshot.taskId, ctx.tenantId);
      },
      assertTaskAccess: async (ctx, { modality, taskId }) => {
        const owner = await resolveOwner(modality, taskId);
        // Fail-closed: reject both cross-workspace and unregistered/forged task IDs.
        if (!owner || owner !== ctx.tenantId) {
          throw Object.assign(new Error('Task access forbidden'), {
            status: 403,
            code: 'forbidden',
          });
        }
      },
    });
  }

  router.all('/*', async (c) => {
    if (!handler) {
      return c.json({ code: 'not_implemented', error: 'Media SDK BFF is unavailable for this gateway' }, 501);
    }
    const auth = getAuthContext(c);
    authByRequest.set(c.req.raw, auth);
    return handler(c.req.raw);
  });

  return router;
}
