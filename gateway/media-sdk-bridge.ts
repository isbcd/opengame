/**
 * OpenGame Local bridge to `@opendesignai/media-sdk`.
 *
 * Keeps OpenGame's exact `ProviderError` / `withErrorMeta` / v2 telemetry contracts
 * while delegating AMR HTTP transport, idempotency, retries, uploads, catalog, and
 * 5-modality task lifecycles to `@opendesignai/media-sdk`.
 */

import {
  createMediaClient,
  deterministicAttributionUuid,
  isMediaSdkError,
  normalizeMediaBaseUrl,
  OFFICIAL_AMR_ORIGIN,
  type AuthProvider,
  type MediaClient,
  type MediaClientOptions,
} from '../packages/media-sdk/src/index.ts';
import { defaultAmrRegistry } from '../packages/media-sdk/src/registry/index.ts';
import {
  boundedInvalidParam,
  boundedUpstreamCode,
  classifyInvalidIssueReason,
  ProviderError,
  publicProviderFetch,
  withErrorMeta,
  type Fetcher,
} from './network.ts';

export { OFFICIAL_AMR_ORIGIN, deterministicAttributionUuid, isMediaSdkError, type MediaClient };

export type OpenGameMediaSdkClientOptions = {
  readonly auth: AuthProvider;
  readonly baseUrl?: string;
  readonly fetcher?: Fetcher;
  readonly headers?: Readonly<Record<string, string>>;
  readonly attribution?: MediaClientOptions['attribution'];
  readonly workspaceId?: MediaClientOptions['workspaceId'];
  readonly pollIntervalMs?: number;
  readonly timeouts?: MediaClientOptions['timeouts'];
  readonly submitRetryPolicy?: MediaClientOptions['submitRetryPolicy'];
  readonly submitRetry?: MediaClientOptions['submitRetry'];
  readonly maxResponseBytes?: MediaClientOptions['maxResponseBytes'];
  readonly verifyBeforeRetry?: MediaClientOptions['verifyBeforeRetry'];
  readonly prepareUpload?: MediaClientOptions['prepareUpload'];
  readonly concurrency?: MediaClientOptions['concurrency'];
  readonly onProgress?: MediaClientOptions['onProgress'];
  readonly onTaskSubmitted?: MediaClientOptions['onTaskSubmitted'];
  readonly onTelemetry?: MediaClientOptions['onTelemetry'];
};

/**
 * Create an `@opendesignai/media-sdk` client configured for OpenGame's local gateway.
 * Preserves SSRF safety on official production AMR while allowing loopback mock servers in tests.
 */
export function createOpenGameMediaSdkClient(options: OpenGameMediaSdkClientOptions): MediaClient {
  const normalized = normalizeMediaBaseUrl(options.baseUrl ?? OFFICIAL_AMR_ORIGIN);
  const isOfficial = normalized.origin === OFFICIAL_AMR_ORIGIN;
  const effectiveFetcher = (options.fetcher === fetch ? publicProviderFetch : options.fetcher) ?? publicProviderFetch;

  return createMediaClient({
    auth: options.auth,
    baseUrl: normalized.originBase,
    fetcher: effectiveFetcher as typeof fetch,
    headers: options.headers,
    attribution: options.attribution,
    workspaceId: options.workspaceId,
    pollIntervalMs: options.pollIntervalMs,
    timeouts: options.timeouts,
    idempotentRetries: isOfficial,
    submitRetryPolicy: options.submitRetryPolicy,
    submitRetry: options.submitRetry,
    maxResponseBytes: options.maxResponseBytes,
    allowPrivateUrls: !isOfficial,
    registry: defaultAmrRegistry,
    verifyBeforeRetry: options.verifyBeforeRetry,
    prepareUpload: options.prepareUpload,
    concurrency: options.concurrency,
    onProgress: options.onProgress,
    onTaskSubmitted: options.onTaskSubmitted,
    onTelemetry: options.onTelemetry,
  });
}

function mapSdkErrorSource(
  source: string | undefined,
): 'api' | 'storage' | 'download' | 'local' | undefined {
  if (source === 'api' || source === 'storage' || source === 'download' || source === 'local') {
    return source;
  }
  if (source === 'provider') return 'api';
  return undefined;
}

/**
 * Translate a `MediaSdkError` into OpenGame's `ProviderError` / `withErrorMeta` Error shape
 * so `gateway/service.ts` retry classification and v2 `gateway/media-telemetry.ts` stay 100% aligned.
 */
export function toOpenGameProviderError(
  error: unknown,
  options: { readonly label?: string; readonly storageErrorPrefix?: string } = {},
): Error {
  if (!isMediaSdkError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }

  const source = mapSdkErrorSource(error.source);
  const rawUpstreamCode = boundedUpstreamCode(error.code);
  const upstreamCode =
    error.status !== undefined && rawUpstreamCode === `http_${error.status}`
      ? undefined
      : rawUpstreamCode;
  const invalidParam = boundedInvalidParam(error.invalidParam);
  const firstIssueMsg = error.issues?.[0]?.message;
  const invalidReason =
    classifyInvalidIssueReason(invalidParam, firstIssueMsg ?? error.message) ??
    (error.invalidReason === 'model_unavailable' || error.invalidReason === 'model_edits_unsupported'
      ? error.invalidReason
      : undefined);

  if (source === 'storage' && error.status !== undefined) {
    const prefix = options.storageErrorPrefix ?? 'OpenDesign Cloud reference upload storage HTTP';
    return withErrorMeta(
      new Error(`${prefix} ${error.status}; the job was not submitted`, { cause: error }),
      {
        status: error.status,
        upstreamCode,
        errorSource: 'storage',
        ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      },
    );
  }

  if (error.status !== undefined && error.status >= 400) {
    const label = options.label ?? 'Provider';
    const effectiveSource = source ?? 'api';
    const authSuffix =
      !options.label && effectiveSource === 'api' && (error.status === 401 || error.status === 403)
        ? ': credentials or permissions rejected'
        : '';
    const providerErr = new ProviderError(
      `${label} HTTP ${error.status}${authSuffix}`,
      error.status,
      upstreamCode,
      effectiveSource,
      error.retryAfterMs,
      invalidParam,
      invalidReason,
    );
    return withErrorMeta(providerErr, {
      status: error.status,
      upstreamCode,
      errorSource: effectiveSource,
      ...(error.remoteTerminal ? { retryable: false } : {}),
    });
  }

  return withErrorMeta(new Error(error.message, { cause: error }), {
    upstreamCode,
    errorSource: source,
    ...(error.remoteTerminal ? { retryable: false } : {}),
  });
}
