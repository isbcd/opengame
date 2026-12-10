/**
 * Hono BFF mount for `@opendesignai/media-sdk/server` on OpenGame Cloud.
 *
 * Mounts the runtime-agnostic Web Fetch handler natively under `/motion-api/media-sdk` and
 * `/cloud-api/media-sdk` with strict multi-tenant workspace/user header isolation and cross-tenant
 * `assertTaskAccess` enforcement.
 */

import { Hono } from 'hono';
import { createMediaServerHandler, type MediaServerHandler } from '../../packages/media-sdk/src/server/index.ts';
import type { MediaClient } from '../../packages/media-sdk/src/index.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import { getAuthContext } from '../auth/middleware.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { gatewayCallContextFromAuth, type GatewayCallContext, type PlatformModelGateway } from '../services/model-gateway.ts';

export type MediaSdkCapableGateway = PlatformModelGateway & {
  getMediaSdkClient(): MediaClient;
  getMediaSdkTenantHeaders(ctx: GatewayCallContext): Record<string, string>;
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
  readonly livePublicCatalog?: boolean;
}

const MAX_TRACKED_CLOUD_OWNERS = 1024;

export function createMediaSdkRoutes(deps: MediaSdkRoutesDeps): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();
  const authByRequest = new WeakMap<Request, AuthContext>();
  const taskOwners = new Map<string, string>();
  let handler: MediaServerHandler | undefined;

  if (isMediaSdkCapableGateway(deps.gateway)) {
    const gw = deps.gateway;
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
          workspaceId: auth.workspaceId,
          tenantId: auth.workspaceId,
          userId: auth.userId,
          scopeKey: `ws:${auth.workspaceId}`,
          headers,
        };
      },
      onTaskSubmitted: (ctx, snapshot) => {
        if (!ctx.workspaceId) return;
        const key = `${snapshot.modality}:${snapshot.taskId}`;
        if (taskOwners.size >= MAX_TRACKED_CLOUD_OWNERS) {
          const oldest = taskOwners.keys().next().value;
          if (oldest) taskOwners.delete(oldest);
        }
        taskOwners.set(key, ctx.workspaceId);
      },
      assertTaskAccess: (ctx, { modality, taskId }) => {
        const owner = taskOwners.get(`${modality}:${taskId}`);
        if (owner && owner !== ctx.workspaceId) {
          throw Object.assign(new Error('Task belongs to another workspace'), {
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
