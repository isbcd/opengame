import { createRequire } from 'node:module';
import { GatewayError, type GatewayCallContext } from './model-gateway.ts';
import type { VelaPrepareClient } from './vela-prepare.ts';

type Factory = (options: {
  baseUrl: string;
  auth: { kind: 'internal'; internalToken: string; headers: Record<string, string> };
  fetcher: typeof fetch;
  timeouts: { request: number };
  idempotentRetries: false;
}) => VelaPrepareClient;

/** Only the dedicated cloud build installs the optional candidate package. */
function loadFactory(): Factory {
  const sdk = createRequire(import.meta.url)('@powerformer-internal/vela-sdk');
  if (typeof sdk?.createMediaClient !== 'function') {
    throw new Error('INVALID_CONFIG: the installed Vela SDK does not export createMediaClient');
  }
  return sdk.createMediaClient;
}

export function createVelaCloudClient(options: {
  apiUrl: string;
  fetcher: typeof fetch;
  timeoutMs: number;
  headers: (ctx: GatewayCallContext) => Record<string, string>;
}, factory: Factory = loadFactory()): (ctx: GatewayCallContext) => VelaPrepareClient {
  // No per-user state, pending requests or credentials may cross this boundary.
  return ctx => {
    const { 'x-internal-token': internalToken, ...headers } = options.headers(ctx);
    const missingIdentity = 'Vela media requires an authenticated workspace member';
    if (!internalToken?.trim()) {
      throw new GatewayError('unauthorized', missingIdentity, { status: 401 });
    }
    if (!ctx.externalWorkspaceId?.trim() || !ctx.amrWorkspaceMemberId?.trim() || !ctx.amrWorkspaceRole?.trim()) {
      throw new GatewayError('forbidden_api_key', missingIdentity, { status: 403 });
    }
    const client = factory({
      baseUrl: options.apiUrl,
      auth: { kind: 'internal', internalToken, headers },
      fetcher: options.fetcher,
      timeouts: { request: options.timeoutMs },
      idempotentRetries: false,
    });
    if (typeof client?.prepare !== 'function' || typeof client.submitPrepared !== 'function') {
      throw new Error('INVALID_CONFIG: Vela SDK must support prepare and submitPrepared');
    }
    return client;
  };
}
