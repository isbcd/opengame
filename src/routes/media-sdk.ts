/**
 * Read-only Hono BFF mount for `@powerformer-internal/media-sdk/server` on OpenGame Cloud.
 *
 * Mounts ONLY the read-only catalog and pricing-estimation endpoints (`/models`, `/voices`,
 * `/estimate`) under `/motion-api/media-sdk` and `/cloud-api/media-sdk` with:
 *   - Explicit `assets:read` scope enforcement (matching `/motion-api/models`)
 *   - Per-visitor `Cache-Control: private, no-store` / `Vary: Cookie, Authorization`
 *   - Strict multi-tenant workspace/user header forwarding (without clobbering `X-Vela-Workspace-Id`)
 *
 * Task execution and reference uploads intentionally remain exclusive to `/motion-api/models/generate`
 * (BullMQ `mediaJobs`, `assertWorkspaceWritable`, `media:generate` scope, Shelf persistence,
 * 3D budget guards, and V2 tracking) so no bypass route exists.
 */

import { Hono, type Context } from 'hono';
import { createMediaServerHandler, type MediaServerHandler } from '@powerformer-internal/media-sdk/server';
import type { MediaClient } from '@powerformer-internal/media-sdk';
import type { AuthEnv } from '../auth/middleware.ts';
import { assertScope, getAuthContext } from '../auth/middleware.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { isCloudError } from '../contracts/errors.ts';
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

export function createMediaSdkRoutes(deps: MediaSdkRoutesDeps): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();
  const authByRequest = new WeakMap<Request, AuthContext>();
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
          // Never pass OpenGame's internal DB `auth.workspaceId` as SDK `workspaceId` (which overwrites
          // `X-Vela-Workspace-Id` on upstream AMR calls): `headers` already carries `externalWorkspaceId`
          // in S2S internal mode and intentionally omits it in dev Bearer mode.
          tenantId: auth.workspaceId,
          userId: auth.userId,
          scopeKey: `ws:${auth.workspaceId}`,
          headers,
        };
      },
      // Defense-in-depth: task routes are not mounted on Hono below, and even if invoked directly
      // this handler fails closed on any task access check.
      assertTaskAccess: () => {
        throw Object.assign(new Error('Direct Media SDK task access is disabled on OpenGame Cloud'), {
          status: 403,
          code: 'forbidden',
        });
      },
    });
  }

  const dispatchReadOnly = async (c: Context<AuthEnv>): Promise<Response> => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      if (!handler) {
        return c.json({ code: 'not_implemented', error: 'Media SDK BFF is unavailable for this gateway' }, 501);
      }
      authByRequest.set(c.req.raw, auth);
      const upstream = await handler(c.req.raw);
      const headers = new Headers(upstream.headers);
      headers.set('Cache-Control', 'private, no-store');
      headers.set('Vary', 'Cookie, Authorization');
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 501 | 502 | 503);
      }
      throw error;
    }
  };

  // Explicit read-only allowlist (catalog + voices + credit estimation).
  router.get('/models', dispatchReadOnly);
  router.get('/voices', dispatchReadOnly);
  router.post('/estimate', dispatchReadOnly);

  // Block all direct task submission / upload / task-mutation routes so paid generation
  // always flows through `/motion-api/models/generate` with full RBAC, budget, and V2 tracking.
  router.all('/*', (c) =>
    c.json(
      {
        code: 'not_found',
        error: 'Direct Media SDK task and upload routes are disabled; use /motion-api/models/generate.',
      },
      404,
    ),
  );

  return router;
}
