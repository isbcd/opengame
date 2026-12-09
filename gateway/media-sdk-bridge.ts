/**
 * OpenGame Local bridge to `@opendesignai/media-sdk`.
 *
 * Keeps OpenGame's exact `ProviderError` / `withErrorMeta` / v2 telemetry contracts
 * while delegating AMR HTTP transport, idempotency, retries, uploads, catalog, and
 * 5-modality task lifecycles to `@opendesignai/media-sdk`.
 */

import {
  createMediaClient,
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

export { OFFICIAL_AMR_ORIGIN, isMediaSdkError };

export type OpenGameMediaSdkClientOptions = {
  readonly auth: AuthProvider;
  readonly baseUrl?: string;
  readonly fetcher?: Fetcher;
  readonly headers?: Readonly<Record<string, string>>;
  readonly pollIntervalMs?: number;
  readonly timeouts?: MediaClientOptions['timeouts'];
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
    pollIntervalMs: options.pollIntervalMs,
    timeouts: options.timeouts,
    idempotentRetries: isOfficial,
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
  const upstreamCode = boundedUpstreamCode(error.code);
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

  if (error.status !== undefined) {
    const providerErr = new ProviderError(
      options.label ? `${options.label} HTTP ${error.status}` : error.message,
      error.status,
      upstreamCode,
      source ?? 'api',
      error.retryAfterMs,
      invalidParam,
      invalidReason,
    );
    return withErrorMeta(providerErr, {
      status: error.status,
      upstreamCode,
      errorSource: source ?? 'api',
      ...(error.remoteTerminal ? { retryable: false } : {}),
    });
  }

  return withErrorMeta(new Error(error.message, { cause: error }), {
    upstreamCode,
    errorSource: source,
    ...(error.remoteTerminal ? { retryable: false } : {}),
  });
}
