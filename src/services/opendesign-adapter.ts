import { Readable } from 'node:stream';
import {
  ProviderError,
  isTransientNetworkError,
  publicProviderFetch,
  readCappedText,
  retryRead,
  streamMedia,
  type Fetcher,
} from '../../gateway/network.ts';
import {
  classifyMediaErrorCategory,
  createMediaClient,
  isMediaSdkError,
  type AuthProvider,
  type MediaCatalogModel,
  type MediaClient,
  type SharedThrottleSnapshot,
  type ThrottleStateAdapter,
} from '@powerformer-internal/media-sdk';
import { parseSignupGrant } from '../../shared/signup-grant.ts';
import type { Modality, Model } from '../../shared/gateway.ts';
import {
  generationOptions,
  musicWireParameters,
  resolveGenerationParameters,
  validateGenerationOptions,
} from '../../shared/generation-options.ts';
import { featureDeferredP2 } from '../contracts/errors.ts';
import {
  GatewayError,
  OUTCOME_UNKNOWN_CODES,
  normalizeGatewayErrorCode,
  normalizeGatewayErrorMessage,
  type GatewayBillingSummary,
  type GatewayCallContext,
  type GatewaySubmitInput,
  type GatewayTaskOutput,
  type GatewayTaskPollResult,
  type LinkModelEntry,
  type PlatformModelGateway,
  type TranscriptSegment,
} from './model-gateway.ts';

const VALID_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,179}$/;
const VALID_REMOTE_ID_REGEX = /^[a-zA-Z0-9_-]{1,180}$/;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_BYTES = 2_000_000;
const MODEL_CACHE_TTL_SEC = 300;
const DEFAULT_MAX_REF_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_LOCAL_STALE_CATALOGS = 256;
const THROTTLE_KEY_PREFIX = 'om:gateway:throttle:';

export interface ModelCatalogCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  del?(key: string): Promise<void>;
}

export function modelCatalogCacheKey(
  ctx: Pick<
    GatewayCallContext,
    'workspaceId' | 'externalWorkspaceId' | 'appUserId' | 'amrWorkspaceMemberId' | 'externalUserId'
  >,
): string {
  const actorScope = ctx.appUserId || ctx.amrWorkspaceMemberId || ctx.externalUserId || 'anon';
  return `om:gateway:models:${ctx.externalWorkspaceId || (actorScope === 'anon' ? 'global' : ctx.workspaceId)}:${actorScope}`;
}

export interface OpenDesignGatewayOptions {
  apiUrl: string;
  linkUrl: string;
  /** AMR service-to-service internal token sent via `x-internal-token` (NEVER as Authorization: Bearer). */
  internalToken?: string;
  /** Legacy alias for `internalToken`; still sent via `x-internal-token`. */
  s2sApiKey?: string;
  /** Strictly dev-only Bearer token (`NODE_ENV=development` + `AUTH_MODE=dev` only). */
  bearerToken?: string;
  asrUrl?: string;
  billingSyncEnabled?: boolean;
  maxRefImageBytes?: number;
  workspaceHeaderName?: string;
  userHeaderName?: string;
  /** Custom HTTP fetcher (defaults to SSRF-pinned `publicProviderFetch` for HTTPS URLs). */
  fetcher?: Fetcher;
  /** Custom streaming media fetcher for credential-free output downloads (tests/local HTTP). */
  mediaStreamer?: (url: string, init: RequestInit) => Promise<Response>;
  /** Optional Redis-backed model catalog cache (also backs cross-pod 429 throttle sharing). */
  cache?: ModelCatalogCache;
  /** Optional base backoff delay (ms) for transient catalog read retries (defaults to retryRead's 2000ms). */
  retryBaseDelayMs?: number;
  /** Optional per-request JSON timeout in milliseconds (defaults to 30000ms). */
  requestTimeoutMs?: number;
  /**
   * Optional wrapper around the resolved fetcher (e.g. `lens.createFetch`) for CLIENT spans +
   * child `traceparent` / `X-Tracert-*` propagation while preserving SSRF pinning.
   * Receives the list of internal gateway base URLs (`targets`) so propagation headers never
   * leak onto external third-party URLs.
   */
  wrapFetcher?: (base: Fetcher, targets: readonly string[]) => Fetcher;
}

function normalizeCapabilities(row: Pick<MediaCatalogModel, 'kind' | 'capabilities'>): Partial<Model> {
  const rawCaps = row.capabilities;
  const capabilities =
    rawCaps && typeof rawCaps === 'object' && !Array.isArray(rawCaps)
      ? (rawCaps as Record<string, unknown>)
      : undefined;
  if (!capabilities) return {};

  const max =
    typeof capabilities.max_input_images === 'number' &&
    Number.isInteger(capabilities.max_input_images) &&
    capabilities.max_input_images > 0
      ? capabilities.max_input_images
      : undefined;

  if (row.kind === 'image' && capabilities.edits === true) {
    return {
      nativeOptions: capabilities,
      supportsImageReference: true,
      maxInputImages: max ?? 1,
    };
  }
  if (row.kind === 'video' && max) {
    return { nativeOptions: capabilities, maxInputImages: max };
  }
  return {
    nativeOptions: capabilities,
    ...(row.kind === 'image' && capabilities.edits === false
      ? { supportsImageReference: false }
      : {}),
  };
}

function parseErrorBody(rawText: string): { code?: string; retryable?: boolean } {
  if (!rawText) return {};
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : undefined;
    const rawCode =
      (typeof errObj?.code === 'string' && errObj.code) ||
      (typeof parsed.code === 'string' && parsed.code) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      undefined;
    const code = rawCode && /^[a-zA-Z0-9_-]{1,100}$/.test(rawCode) ? normalizeGatewayErrorCode(rawCode) : undefined;
    const retryable = typeof errObj?.retryable === 'boolean' ? errObj.retryable : undefined;
    return { code, retryable };
  } catch {
    return {};
  }
}

// AMR billing summaries report a tier only while paid coverage lasts. Inside that
// window the entitlement can already be canceled (auto-renew turned off) or
// past_due (payment retry grace), and both keep the paid tier until it expires.
const ENTITLING_SUBSCRIPTION_STATUSES = new Set(['active', 'past_due', 'canceled']);

function normalizePlanTier(
  raw: unknown,
  options?: {
    hasKnownBalance?: boolean;
    subscriptionEntitlementStatus?: unknown;
  },
): {
  plan: string;
  mediaEntitlement: 'included' | 'not-included' | 'unknown';
} {
  const entitlementStatus =
    typeof options?.subscriptionEntitlementStatus === 'string'
      ? options.subscriptionEntitlementStatus.trim().toLowerCase()
      : null;
  if (entitlementStatus && !ENTITLING_SUBSCRIPTION_STATUSES.has(entitlementStatus)) {
    return { plan: 'free', mediaEntitlement: 'not-included' };
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    // AMR `/api/internal/billing/summary/:appUserId` returns `membershipTier: null`
    // for accounts on the Free tier without an active paid subscription.
    if (options?.hasKnownBalance) {
      return { plan: 'free', mediaEntitlement: 'not-included' };
    }
    return { plan: 'unknown', mediaEntitlement: 'unknown' };
  }
  const tier = raw.trim().toLowerCase();
  if (
    ['plus', 'pro', 'max', 'team', 'enterprise'].includes(tier) ||
    tier.startsWith('team_')
  ) {
    return { plan: tier, mediaEntitlement: 'included' };
  }
  if (['free', 'go'].includes(tier)) {
    return { plan: tier, mediaEntitlement: 'not-included' };
  }
  return { plan: tier, mediaEntitlement: 'unknown' };
}

function isTimeoutErrorLike(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
    const candidate = current as { name?: unknown; cause?: unknown };
    if (candidate.name === 'TimeoutError') return true;
    current = candidate.cause;
  }
  return false;
}

function bufferToStream(buf: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from([buf])) as ReadableStream<Uint8Array>;
}

function wrapStreamWithCleanup(
  stream: ReadableStream<Uint8Array>,
  cleanup: () => void,
): ReadableStream<Uint8Array> {
  let cleaned = false;
  const done = () => {
    if (!cleaned) {
      cleaned = true;
      cleanup();
    }
  };
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          done();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (err) {
        done();
        controller.error(err);
      }
    },
    async cancel(reason) {
      done();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function createCacheThrottleAdapter(cache: ModelCatalogCache): ThrottleStateAdapter {
  return {
    async getCooldown(laneKey: string): Promise<SharedThrottleSnapshot | null> {
      try {
        const raw = await cache.get(`${THROTTLE_KEY_PREFIX}${laneKey}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<SharedThrottleSnapshot>;
        if (typeof parsed.cooldownUntil !== 'number' || !Number.isFinite(parsed.cooldownUntil)) {
          return null;
        }
        return {
          cooldownUntil: parsed.cooldownUntil,
          consecutive429s:
            typeof parsed.consecutive429s === 'number' && Number.isFinite(parsed.consecutive429s)
              ? parsed.consecutive429s
              : 1,
        };
      } catch {
        return null;
      }
    },
    async recordThrottle(laneKey, update): Promise<SharedThrottleSnapshot | undefined> {
      const ttlSec = Math.max(1, Math.ceil((update.cooldownUntil - update.now) / 1000) + 5);
      const snapshot: SharedThrottleSnapshot = {
        cooldownUntil: update.cooldownUntil,
        consecutive429s: update.consecutive429s,
      };
      try {
        await cache.set(`${THROTTLE_KEY_PREFIX}${laneKey}`, JSON.stringify(snapshot), ttlSec);
      } catch {
        // Never fail media generation on best-effort throttle sharing.
      }
      return snapshot;
    },
    async recordSuccess(laneKey: string): Promise<void> {
      try {
        await cache.del?.(`${THROTTLE_KEY_PREFIX}${laneKey}`);
      } catch {
        // Best-effort clear.
      }
    },
  };
}

function rethrowIfCallerAborted(error: unknown, signal?: AbortSignal): void {
  if (isMediaSdkError(error) && error.code === 'aborted') {
    if (error.cause instanceof Error) throw error.cause;
    if (signal?.reason instanceof Error) throw signal.reason;
    throw new DOMException('Aborted', 'AbortError');
  }
  if (signal?.aborted) {
    throw error;
  }
}

function mapSdkErrorToGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (isMediaSdkError(error)) {
    const rawCode = error.code;
    let code: string;
    let status = error.status;
    let retryable = error.retryable;
    if (rawCode === 'http_401' || (error.status === 401 && rawCode.startsWith('http_'))) {
      code = 'unauthorized';
    } else if (rawCode === 'http_402' || (error.status === 402 && rawCode.startsWith('http_'))) {
      code = 'insufficient_balance';
    } else if (rawCode === 'http_403' || (error.status === 403 && rawCode.startsWith('http_'))) {
      code = 'forbidden_api_key';
    } else if (rawCode === 'http_408' || (error.status === 408 && rawCode.startsWith('http_'))) {
      code = 'provider_error';
      retryable = true;
    } else if (rawCode === 'http_429' || (error.status === 429 && rawCode.startsWith('http_'))) {
      code = 'rate_limited';
    } else if (rawCode === 'http_400' || rawCode === 'invalid_request') {
      code = 'invalid_request';
    } else if (rawCode === 'timeout' || rawCode === 'network_error') {
      code = 'provider_error';
      status = status ?? 503;
      if (rawCode === 'timeout') retryable = true;
    } else if (
      rawCode === 'invalid_catalog_response' ||
      rawCode === 'invalid_upload_target' ||
      rawCode === 'empty_media_output' ||
      rawCode === 'invalid_json_response' ||
      rawCode.startsWith('http_5') ||
      rawCode.startsWith('storage_http_')
    ) {
      code = 'provider_error';
    } else if (rawCode.startsWith('http_4')) {
      code = 'invalid_request';
    } else if (/^[a-zA-Z0-9_-]{1,100}$/.test(rawCode)) {
      code = normalizeGatewayErrorCode(rawCode);
    } else if (error.status === 401) {
      code = 'unauthorized';
    } else if (error.status === 402) {
      code = 'insufficient_balance';
    } else if (error.status === 403) {
      code = 'forbidden_api_key';
    } else if (error.status === 408) {
      code = 'provider_error';
      retryable = true;
    } else if (error.status === 429) {
      code = 'rate_limited';
    } else if (error.status && error.status >= 400 && error.status < 500) {
      code = 'invalid_request';
    } else {
      code = 'provider_error';
    }

    const preserveMessage =
      error.source === 'local' ||
      code === 'asset_too_large' ||
      code === 'unsupported_media_type' ||
      (code === 'invalid_request' && !rawCode.startsWith('http_') && Boolean(error.message));

    const upstreamCode =
      rawCode.startsWith('http_') || rawCode.startsWith('storage_http_')
        ? (status !== undefined ? `http_${status}` : undefined)
        : error.source !== 'local' &&
            rawCode !== 'network_error' &&
            rawCode !== 'timeout' &&
            rawCode !== 'aborted' &&
            rawCode !== 'invalid_catalog_response' &&
            rawCode !== 'invalid_upload_target' &&
            rawCode !== 'empty_media_output' &&
            rawCode !== 'invalid_json_response' &&
            /^[a-zA-Z0-9_-]{1,100}$/.test(rawCode)
          ? rawCode
          : status !== undefined
            ? `http_${status}`
            : undefined;

    return new GatewayError(
      code,
      preserveMessage ? error.message : normalizeGatewayErrorMessage(code, status, error.category),
      {
        status: status ?? (error.source === 'local' ? 400 : undefined),
        retryable,
        outcomeUnknown: OUTCOME_UNKNOWN_CODES.has(code),
        category: error.category,
        ...(upstreamCode ? { upstreamCode } : {}),
      },
    );
  }
  if (error instanceof ProviderError) {
    const status = error.status;
    const code =
      status === 401
        ? 'unauthorized'
        : status === 402
          ? 'insufficient_balance'
          : status === 403
            ? 'forbidden_api_key'
            : status === 429
              ? 'rate_limited'
              : 'provider_error';
    const upstreamCode = error.upstreamCode ?? (status !== undefined ? `http_${status}` : undefined);
    return new GatewayError(code, normalizeGatewayErrorMessage(code, status), {
      status,
      retryable: status === 408 || status === 429 || (status !== undefined && status >= 500),
      category: classifyMediaErrorCategory({ code, status, source: 'api' }),
      ...(upstreamCode ? { upstreamCode } : {}),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new GatewayError('provider_error', message || normalizeGatewayErrorMessage('provider_error'), {
    category: 'infra_error',
  });
}

function isModelInvalidationError(error: unknown): boolean {
  if (!isMediaSdkError(error)) return false;
  return (
    error.code === 'model_not_found' ||
    error.code === 'model_unavailable' ||
    error.invalidReason === 'model_unavailable' ||
    error.invalidReason === 'model_not_found'
  );
}

/**
 * Direct HTTP S2S adapter for the unified OpenDesign Model Gateway (`amr-api` + `amr-link`),
 * backed by `@powerformer-internal/media-sdk`.
 * Uses ZERO `vela-cli` subprocess spawning and ZERO BYOK secret storage.
 */
export class OpenDesignModelGateway implements PlatformModelGateway {
  readonly providerId = 'opendesign' as const;
  readonly mode = 'opendesign' as const;

  private readonly apiUrl: string;
  private readonly apiOrigin: string;
  private readonly linkUrl: string;
  private readonly internalToken: string;
  private readonly bearerToken?: string;
  private readonly asrUrl?: string;
  private readonly billingSyncEnabled: boolean;
  private readonly maxRefImageBytes: number;
  private readonly workspaceHeaderName: string;
  private readonly userHeaderName: string;
  private readonly rawFetcher: Fetcher;
  private readonly fetcher: Fetcher;
  private readonly mediaStreamer: (url: string, init: RequestInit) => Promise<Response>;
  private readonly cache?: ModelCatalogCache;
  private readonly retryBaseDelayMs?: number;
  private readonly requestTimeoutMs: number;
  private readonly allowHttpTargets: boolean;
  private readonly sdkClient: MediaClient;
  private readonly inFlightModelCatalog = new Map<string, Promise<Model[]>>();
  private readonly liveCatalogSnapshots = new WeakSet<Model[]>();
  private readonly inFlightBillingSummary = new Map<string, Promise<GatewayBillingSummary>>();
  private readonly lastGoodModels = new Map<string, Model[]>();

  constructor(options: OpenDesignGatewayOptions) {
    this.apiUrl = options.apiUrl.replace(/\/$/, '');
    this.apiOrigin = new URL(this.apiUrl).origin;
    this.linkUrl = options.linkUrl.replace(/\/$/, '');
    this.internalToken = options.internalToken ?? options.s2sApiKey ?? '';
    this.bearerToken = !this.internalToken ? options.bearerToken : undefined;
    this.asrUrl = options.asrUrl?.replace(/\/$/, '');
    this.billingSyncEnabled = options.billingSyncEnabled ?? false;
    this.maxRefImageBytes = options.maxRefImageBytes ?? DEFAULT_MAX_REF_IMAGE_BYTES;
    this.workspaceHeaderName = options.workspaceHeaderName ?? 'x-vela-workspace-id';
    this.userHeaderName = options.userHeaderName ?? 'X-OpenDesign-User-Id';
    this.allowHttpTargets = Boolean(options.fetcher) || this.apiUrl.startsWith('http://');
    const baseFetcher: Fetcher =
      options.fetcher ??
      (this.apiUrl.startsWith('https://') ? publicProviderFetch : fetch);
    const internalTargets = [this.apiUrl, this.linkUrl, ...(this.asrUrl ? [this.asrUrl] : [])];
    this.rawFetcher = baseFetcher;
    this.fetcher = options.wrapFetcher ? options.wrapFetcher(baseFetcher, internalTargets) : baseFetcher;
    this.mediaStreamer =
      options.mediaStreamer ??
      (options.fetcher
        ? (url, init) => options.fetcher!(url, { ...init, redirect: 'follow' })
        : (url, init) => streamMedia(url, init));
    this.cache = options.cache;
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;

    const auth: AuthProvider = this.bearerToken
      ? { kind: 'bearer', token: this.bearerToken }
      : this.internalToken
        ? { kind: 'internal', internalToken: this.internalToken }
        : { kind: 'none' };

    // Bridge fetcher: internal API calls use `this.fetcher` (with `wrapFetcher` tracing + SSRF pinning);
    // presigned storage PUTs use `this.rawFetcher` (ZERO correlation/auth headers);
    // cross-origin credential-free media GETs use `this.mediaStreamer`.
    const sdkFetcher: typeof fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        try {
          if (new URL(url).origin !== this.apiOrigin) {
            return await this.rawFetcher(url, init);
          }
        } catch {
          // Fall through to default fetcher on malformed URL.
        }
      }
      if (method === 'GET') {
        try {
          if (new URL(url).origin !== this.apiOrigin) {
            return await this.mediaStreamer(url, init);
          }
        } catch {
          // Fall through to default fetcher on malformed URL.
        }
      }
      return this.fetcher(url, init);
    };

    this.sdkClient = createMediaClient({
      baseUrl: this.apiUrl,
      auth,
      fetcher: sdkFetcher,
      allowPrivateUrls: this.allowHttpTargets,
      timeouts: { request: this.requestTimeoutMs },
      submitRetry: { policy: 'conservative', maxBusyRetries: 0 },
      idempotentRetries: false,
      ...(this.cache
        ? {
            concurrency: {
              throttleAdapter: createCacheThrottleAdapter(this.cache),
              maxBusyRequeues: 0,
            },
          }
        : {}),
    });
  }

  /**
   * Builds per-call tenant headers (`x-workspace-*` 4-tuple + user/workspace headers) for S2S internal mode.
   * CRITICAL: NEVER attach `Authorization: Bearer` in internal mode — AMR's `createAuthenticateRequest`
   * prioritizes Bearer and routes it into the control-key branch instead of internal trust.
   */
  private buildTenantHeaders(
    ctx: GatewayCallContext,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    if (this.bearerToken) {
      return { ...extra };
    }
    const headers: Record<string, string> = {};
    if (ctx.externalWorkspaceId) {
      headers['x-workspace-team-id'] = ctx.externalWorkspaceId;
      headers[this.workspaceHeaderName] = ctx.externalWorkspaceId;
    }
    if (ctx.amrWorkspaceMemberId) {
      headers['x-workspace-member-id'] = ctx.amrWorkspaceMemberId;
    }
    if (ctx.amrWorkspaceRole) {
      headers['x-workspace-role'] = ctx.amrWorkspaceRole;
    }
    if (ctx.amrWorkspaceLifecycleState) {
      headers['x-workspace-lifecycle-state'] = ctx.amrWorkspaceLifecycleState;
    }
    if (ctx.externalUserId) {
      headers[this.userHeaderName] = ctx.externalUserId;
    }
    return {
      ...headers,
      ...extra,
    };
  }

  /** Builds full headers (including auth) for non-media endpoints (Link, Billing, ASR). */
  private buildHeaders(
    ctx: GatewayCallContext,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const authHeaders: Record<string, string> = this.bearerToken
      ? { Authorization: `Bearer ${this.bearerToken}`, Accept: 'application/json' }
      : { 'x-internal-token': this.internalToken, Accept: 'application/json' };
    return {
      ...authHeaders,
      ...this.buildTenantHeaders(ctx),
      ...extra,
    };
  }

  private rememberLastGoodModels(cacheKey: string, models: Model[]): void {
    if (this.lastGoodModels.has(cacheKey)) {
      this.lastGoodModels.delete(cacheKey);
    } else if (this.lastGoodModels.size >= MAX_LOCAL_STALE_CATALOGS) {
      const oldest = this.lastGoodModels.keys().next().value;
      if (oldest !== undefined) this.lastGoodModels.delete(oldest);
    }
    this.lastGoodModels.set(cacheKey, models);
  }

  private async invalidateCatalogForContext(ctx: GatewayCallContext): Promise<void> {
    const cacheKey = modelCatalogCacheKey(ctx);
    this.lastGoodModels.delete(cacheKey);
    this.sdkClient.models.invalidateCache();
    if (this.cache?.del) {
      await this.cache.del(cacheKey).catch(() => {});
    }
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const callerSignal = init.signal;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    let rawText: string;
    try {
      response = await this.fetcher(url, {
        ...init,
        redirect: 'error',
        signal,
      });
      rawText = await readCappedText(response, MAX_JSON_BYTES);
    } catch (error) {
      // Node's https.request (used by publicProviderFetch) reports AbortSignal.timeout expiry
      // as AbortError (code: ABORT_ERR) with a TimeoutError cause. Normalize per-request
      // deadlines into TimeoutError while preserving genuine caller cancellation.
      if (!callerSignal?.aborted && (timeoutSignal.aborted || isTimeoutErrorLike(error))) {
        throw new DOMException(
          `OpenDesign gateway request timed out after ${timeoutMs}ms`,
          'TimeoutError',
        );
      }
      throw error;
    }

    if (!response.ok) {
      const parsedErr = parseErrorBody(rawText);
      const upstreamCode = parsedErr.code ?? `http_${response.status}`;
      const code =
        parsedErr.code ??
        (response.status === 401
          ? 'unauthorized'
          : response.status === 403
            ? 'forbidden_api_key'
            : response.status === 402
              ? 'insufficient_balance'
              : response.status === 429
                ? 'rate_limited'
                : response.status === 408 || response.status >= 500
                  ? 'provider_error'
                  : 'invalid_request');
      throw new GatewayError(code, normalizeGatewayErrorMessage(code, response.status), {
        status: response.status,
        upstreamCode,
        retryable:
          parsedErr.retryable ??
          (response.status === 408 || response.status === 429 || response.status >= 500),
        category: classifyMediaErrorCategory({ code, status: response.status, source: 'api' }),
      });
    }

    if (!rawText.trim()) return {};
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected JSON object');
      }
      return parsed as Record<string, unknown>;
    } catch {
      throw new GatewayError('provider_error', 'OpenDesign gateway returned invalid JSON', {
        status: response.status,
        category: 'infra_error',
      });
    }
  }

  async listMediaModels(
    ctx: GatewayCallContext,
    options: { refresh?: boolean } = {},
  ): Promise<Model[]> {
    return this.loadMediaModels(ctx, { refresh: options.refresh, allowStaleFallback: true });
  }

  private async loadMediaModels(
    ctx: GatewayCallContext,
    options: { refresh?: boolean; allowStaleFallback: boolean },
  ): Promise<Model[]> {
    const cacheKey = modelCatalogCacheKey(ctx);
    if (this.cache && !options.refresh) {
      let cached: string | null = null;
      try {
        cached = await this.cache.get(cacheKey);
      } catch {
        // Cache read failed; fall through to live fetch.
      }
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as Model[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            this.rememberLastGoodModels(cacheKey, parsed);
            return parsed;
          }
        } catch {
          // Cache corrupt; fall through to live fetch.
        }
      }
    }

    const fetchLiveModels = async (upstreamSignal: AbortSignal): Promise<Model[]> => {
      let rows: MediaCatalogModel[];
      try {
        rows = await retryRead(
          () =>
            this.sdkClient.models.list({
              includeAudio: true,
              enabledOnly: true,
              headers: this.buildTenantHeaders(ctx),
              signal: upstreamSignal,
              timeoutMs: this.requestTimeoutMs,
              maxResponseBytes: MAX_JSON_BYTES,
              maxAttempts: 1,
            }),
          upstreamSignal,
          3,
          undefined,
          undefined,
          this.retryBaseDelayMs !== undefined ? { baseDelayMs: this.retryBaseDelayMs } : undefined,
        );
      } catch (error) {
        rethrowIfCallerAborted(error, upstreamSignal);
        throw mapSdkErrorToGatewayError(error);
      }

      const liveModels: Model[] = [];
      const seen = new Set<string>();

      for (const row of rows) {
        if (row.enabled === false) continue;
        if (typeof row.model !== 'string' || !VALID_MODEL_ID_REGEX.test(row.model)) continue;
        if (
          typeof row.kind !== 'string' ||
          !['image', 'video', 'audio', 'audio_speech', 'audio_music'].includes(row.kind)
        ) {
          continue;
        }

        const id = `opendesign:${row.model}`;
        if (seen.has(id)) continue;

        const modality: Modality = row.kind.startsWith('audio')
          ? 'audio'
          : (row.kind as 'image' | 'video');
        const mode =
          row.kind === 'audio_music'
            ? 'text-to-audio'
            : row.kind.startsWith('audio')
              ? 'text-to-speech'
              : `text-to-${row.kind}`;

        const model: Model = {
          id,
          provider: 'opendesign',
          modelId: row.model,
          label: typeof row.label === 'string' && row.label.trim() ? row.label.trim() : row.model,
          modality,
          mode,
          source: 'live',
          ...normalizeCapabilities(row),
        };
        const opts = generationOptions(model);
        if (opts) model.generationOptions = opts;

        seen.add(id);
        liveModels.push(model);
      }

      if (liveModels.length > 0) {
        this.rememberLastGoodModels(cacheKey, liveModels);
      } else {
        this.lastGoodModels.delete(cacheKey);
      }

      if (this.cache) {
        try {
          if (liveModels.length > 0) {
            await this.cache.set(cacheKey, JSON.stringify(liveModels), MODEL_CACHE_TTL_SEC);
          } else {
            await this.cache.del?.(cacheKey);
          }
        } catch {
          // Cache write is best-effort; live catalog data remains usable.
        }
      }

      this.liveCatalogSnapshots.add(liveModels);
      return liveModels;
    };

    if (options.refresh) {
      return fetchLiveModels(ctx.signal ?? new AbortController().signal);
    }

    let pending = this.inFlightModelCatalog.get(cacheKey);
    if (!pending) {
      pending = fetchLiveModels(new AbortController().signal).finally(() => {
        if (this.inFlightModelCatalog.get(cacheKey) === pending) {
          this.inFlightModelCatalog.delete(cacheKey);
        }
      });
      // Prevent unhandled rejection if every waiting caller aborts before upstream settles.
      pending.catch(() => {});
      this.inFlightModelCatalog.set(cacheKey, pending);
    }
    try {
      return await raceWithAbort(pending, ctx.signal);
    } catch (error) {
      if (ctx.signal?.aborted) {
        throw error;
      }
      // SWR resilience: serve last-good live catalog ONLY on retryable transient failures
      // (never mask 401/403 auth or entitlement rejections or explicit refresh).
      if (options.allowStaleFallback && error instanceof GatewayError) {
        const stale = this.lastGoodModels.get(cacheKey);
        if (stale && stale.length > 0 && error.retryable && error.status !== 401 && error.status !== 403) {
          return stale;
        }
      }
      throw error;
    }
  }

  async listLinkModels(ctx: GatewayCallContext): Promise<LinkModelEntry[]> {
    const signal = ctx.signal ?? new AbortController().signal;
    const body = await retryRead(
      () =>
        this.requestJson(`${this.linkUrl}/v1/models`, {
          method: 'GET',
          headers: this.buildHeaders(ctx),
          signal,
        }),
      signal,
      3,
    );
    if (!Array.isArray(body.data)) return [];
    return body.data
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string',
      )
      .map((item) => ({
        id: String(item.id),
        label: typeof item.label === 'string' && item.label.trim() ? item.label : String(item.id),
        enabled: item.enabled !== false,
      }));
  }

  /**
   * 3-step OpenDesign reference upload via `@powerformer-internal/media-sdk`:
   * 1. POST /api/v1/media/uploads (authenticated + Idempotency-Key)
   * 2. PUT <upload_url> (NO Authorization or correlation headers, redirect: 'error', retries transient 5xx/429)
   * 3. POST /api/v1/media/uploads/{asset_id}/commit (authenticated + Idempotency-Key)
   */
  async uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }> {
    if (input.bytes.byteLength === 0 || input.bytes.byteLength > this.maxRefImageBytes) {
      throw new GatewayError(
        'asset_too_large',
        `Reference upload must be between 1 and ${this.maxRefImageBytes} bytes`,
        { status: 400, category: 'user_input' },
      );
    }

    try {
      const uploaded = await this.sdkClient.uploads.upload(
        { bytes: new Uint8Array(input.bytes), mimeType: input.mimeType },
        {
          mimeType: input.mimeType,
          idempotencyKey: `${input.idempotencyKey}-upload`,
          commitIdempotencyKey: `${input.idempotencyKey}-commit`,
          headers: this.buildTenantHeaders(ctx),
          signal: ctx.signal,
          maxResponseBytes: MAX_JSON_BYTES,
        },
      );
      if (!VALID_REMOTE_ID_REGEX.test(uploaded.assetId)) {
        throw new GatewayError('provider_error', 'OpenDesign did not return a valid upload target', {
          category: 'infra_error',
        });
      }
      return { remoteAssetId: uploaded.assetId };
    } catch (error) {
      rethrowIfCallerAborted(error, ctx.signal);
      throw mapSdkErrorToGatewayError(error);
    }
  }

  /**
   * Hydrate live image model metadata (including published `nativeOptions.profiles`)
   * from the workspace/actor-scoped catalog before shared option validation.
   * Refreshes once on a cached catalog miss (skipping a redundant live re-fetch when
   * the initial read was already live), surfaces transient failures as retryable,
   * preserves genuine caller cancellation, and rejects models still absent after
   * refresh with a clear non-retryable `model_unavailable` error.
   */
  private async hydrateImageModel(
    ctx: GatewayCallContext,
    modelId: string,
  ): Promise<Model> {
    ctx.signal?.throwIfAborted();

    const findMatch = (models: readonly Model[]): Model | undefined =>
      models.find((m) => m.modelId === modelId && m.modality === 'image');

    const loadCatalog = async (refresh: boolean): Promise<Model[]> => {
      try {
        return await this.loadMediaModels(ctx, { refresh, allowStaleFallback: false });
      } catch (error) {
        if (ctx.signal?.aborted) {
          throw error;
        }
        if (
          error instanceof Error &&
          !isTimeoutErrorLike(error) &&
          (error.name === 'AbortError' || error.message === 'COMMAND_CANCELLED')
        ) {
          throw error;
        }
        if (error instanceof GatewayError) {
          throw error;
        }
        const status =
          typeof (error as { status?: unknown })?.status === 'number'
            ? (error as { status: number }).status
            : undefined;
        if (status !== undefined) {
          const retryable = status === 408 || status === 429 || status >= 500;
          const code =
            status === 401
              ? 'unauthorized'
              : status === 403
                ? 'forbidden_api_key'
                : status === 402
                  ? 'insufficient_balance'
                  : status === 429
                    ? 'rate_limited'
                    : retryable
                      ? 'provider_error'
                      : 'invalid_request';
          throw new GatewayError(code, normalizeGatewayErrorMessage(code, status), {
            status,
            retryable,
            category: classifyMediaErrorCategory({ code, status, source: 'api' }),
            upstreamCode: `http_${status}`,
          });
        }
        const retryable = isTransientNetworkError(error) || isTimeoutErrorLike(error);
        throw new GatewayError(
          'provider_error',
          retryable
            ? 'Temporarily unable to load OpenDesign media model metadata. Please try again.'
            : 'Failed to load OpenDesign media model metadata.',
          { status: 503, retryable, category: 'infra_error' },
        );
      }
    };

    const initial = await loadCatalog(false);
    const match = findMatch(initial);
    if (match) return match;

    if (!this.liveCatalogSnapshots.has(initial)) {
      const refreshed = await loadCatalog(true);
      const refreshedMatch = findMatch(refreshed);
      if (refreshedMatch) return refreshedMatch;
    }

    throw new GatewayError(
      'model_unavailable',
      `Model opendesign:${modelId} is unavailable for image generation in this workspace. Refresh models or choose another model.`,
      { status: 400, retryable: false, category: 'user_input' },
    );
  }

  /**
   * Submit a paid generation task with stable `Idempotency-Key` via `@powerformer-internal/media-sdk`.
   * NEVER wrapped in automatic retry to prevent silent double-billing.
   */
  async submitTask(
    ctx: GatewayCallContext,
    input: GatewaySubmitInput,
  ): Promise<{ remoteTaskId: string }> {
    const modelForValidation: Model =
      input.model ??
      (input.modality === 'image'
        ? await this.hydrateImageModel(ctx, input.modelId)
        : {
            id: `opendesign:${input.modelId}`,
            provider: 'opendesign',
            modelId: input.modelId,
            label: input.modelId,
            modality: input.modality,
            mode: input.mode,
            source: 'live',
          });

    const hasInputs = input.inputs.length > 0;
    let resolved: Record<string, unknown>;
    try {
      resolved = resolveGenerationParameters(modelForValidation, input.parameters, hasInputs);
      validateGenerationOptions(modelForValidation, resolved, hasInputs);
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError(
        'invalid_request',
        error instanceof Error ? error.message : 'Invalid generation parameters',
        { status: 400, retryable: false, category: 'user_input' },
      );
    }

    const idempotencyKey = ctx.idempotencyKey ?? input.jobId;
    const attributionHeaders: Record<string, string> =
      this.apiUrl === 'https://amr-api.open-design.ai'
        ? {
            'X-Source-Product': 'openmotion',
            'X-OpenMotion-Job-Id': input.jobId,
          }
        : {};
    const headers = this.buildTenantHeaders(ctx, attributionHeaders);
    const baseControls = {
      idempotencyKey,
      headers,
      signal: ctx.signal,
      maxResponseBytes: MAX_JSON_BYTES,
    };

    const executeSubmit = async (): Promise<{ readonly taskId: string }> => {
      if (input.modality === 'audio') {
        if (input.mode === 'text-to-speech') {
          const { voice, ...speechOptions } = resolved;
          if (typeof voice !== 'string' || !voice.trim()) {
            throw new GatewayError('invalid_request', 'Choose a provider voice ID in parameters.voice', {
              status: 400,
              category: 'user_input',
            });
          }
          if (input.modelId === 'elevenlabs-v3' && typeof speechOptions.speed === 'number') {
            const settings = speechOptions.voice_settings ?? {};
            if (typeof settings !== 'object' || Array.isArray(settings)) {
              throw new GatewayError('invalid_request', 'voice_settings must be an object', {
                status: 400,
                category: 'user_input',
              });
            }
            speechOptions.voice_settings = { ...settings, speed: speechOptions.speed };
            delete speechOptions.speed;
          }
          return this.sdkClient.audio.submitSpeech({
            model: input.modelId,
            voice: voice.trim(),
            text: input.prompt,
            parameters: speechOptions,
            ...baseControls,
          });
        }
        return this.sdkClient.audio.submitMusic({
          model: input.modelId,
          prompt: input.prompt,
          parameters: musicWireParameters(resolved),
          ...baseControls,
        });
      }
      if (input.modality === 'image') {
        const wireParams = this.buildImageWireParameters(resolved);
        const { output, size, quality, images: paramImages, ...restParams } = wireParams;
        const imageIds = input.inputs.map((entry) => entry.remoteAssetId);
        const paramImageIds = Array.isArray(paramImages)
          ? paramImages.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          : [];
        const allImageIds = imageIds.length > 0 ? imageIds : paramImageIds;
        const imageBase = {
          model: input.modelId,
          prompt: input.prompt,
          parameters: restParams,
          ...(output && typeof output === 'object' && !Array.isArray(output)
            ? { output: output as { aspect_ratio: string; resolution: string } }
            : {}),
          ...(typeof size === 'string' ? { size } : {}),
          ...(typeof quality === 'string' ? { quality } : {}),
          ...baseControls,
        };
        return allImageIds.length > 0
          ? this.sdkClient.images.submitEdit({
              ...imageBase,
              images: allImageIds.map((assetId) => ({ assetId })),
            })
          : this.sdkClient.images.submit(imageBase);
      }
      const videoImages = input.inputs.map((entry) => ({
        input: { assetId: entry.remoteAssetId },
        role: entry.role ?? ('first_frame' as const),
      }));
      return this.sdkClient.videos.submit({
        model: input.modelId,
        prompt: input.prompt,
        parameters: resolved,
        ...(videoImages.length > 0 ? { images: videoImages } : {}),
        ...baseControls,
      });
    };

    try {
      const scopeKey = ctx.externalWorkspaceId || ctx.workspaceId || 'global';
      const receipt = this.sdkClient.scheduler
        ? await this.sdkClient.scheduler.run(
            {
              scopeKey,
              modality: input.modality,
              model: input.modelId,
              signal: ctx.signal,
            },
            executeSubmit,
          )
        : await executeSubmit();

      if (typeof receipt.taskId !== 'string' || !VALID_REMOTE_ID_REGEX.test(receipt.taskId)) {
        throw new GatewayError('provider_error', 'OpenDesign gateway did not return a valid task ID', {
          category: 'infra_error',
        });
      }
      return { remoteTaskId: receipt.taskId };
    } catch (error) {
      rethrowIfCallerAborted(error, ctx.signal);
      if (isModelInvalidationError(error)) {
        await this.invalidateCatalogForContext(ctx);
      }
      throw mapSdkErrorToGatewayError(error);
    }
  }

  private buildImageWireParameters(parameters: Record<string, unknown>): Record<string, unknown> {
    const hasRatio = parameters.aspect_ratio !== undefined;
    const hasResolution = parameters.resolution !== undefined;
    if (!hasRatio && !hasResolution) return parameters;
    if (parameters.size !== undefined) {
      throw new GatewayError('invalid_request', 'Cannot combine size with aspect_ratio or resolution.', {
        status: 400,
        category: 'user_input',
      });
    }
    if (parameters.output !== undefined) {
      throw new GatewayError('invalid_request', 'Cannot combine output with aspect_ratio or resolution.', {
        status: 400,
        category: 'user_input',
      });
    }
    if (
      typeof parameters.aspect_ratio !== 'string' ||
      !parameters.aspect_ratio.trim() ||
      typeof parameters.resolution !== 'string' ||
      !parameters.resolution.trim()
    ) {
      throw new GatewayError(
        'invalid_request',
        'OpenDesign Cloud image requests require both aspect_ratio and resolution together, or an explicit output object.',
        { status: 400, category: 'user_input' },
      );
    }
    const { aspect_ratio, resolution, ...rest } = parameters;
    return { ...rest, output: { aspect_ratio, resolution } };
  }

  async pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult> {
    if (!VALID_REMOTE_ID_REGEX.test(input.remoteTaskId)) {
      throw new GatewayError('invalid_request', 'Invalid OpenDesign task ID', {
        status: 400,
        category: 'user_input',
      });
    }

    const signal = ctx.signal ?? new AbortController().signal;
    const pollOptions = {
      headers: this.buildTenantHeaders(ctx),
      signal,
      maxResponseBytes: MAX_JSON_BYTES,
    };

    let state: {
      readonly status: string;
      readonly raw: Record<string, unknown>;
      readonly error?: { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
      readonly assets?: ReadonlyArray<{
        readonly assetId?: string;
        readonly url: string;
        readonly mimeType?: string;
        readonly sizeBytes?: number;
      }>;
    };

    try {
      state = await retryRead(async () => {
        if (input.modality === 'image') {
          return this.sdkClient.images.getTask(input.remoteTaskId, pollOptions);
        }
        if (input.modality === 'audio') {
          return this.sdkClient.audio.getTask(input.remoteTaskId, pollOptions);
        }
        return this.sdkClient.videos.getTask(input.remoteTaskId, pollOptions);
      }, signal, 5);
    } catch (error) {
      rethrowIfCallerAborted(error, ctx.signal);
      throw mapSdkErrorToGatewayError(error);
    }

    const status = typeof state.status === 'string' ? state.status.toLowerCase() : '';
    if (['queued', 'pending', 'submitted'].includes(status)) {
      return { remoteTaskId: input.remoteTaskId, status: 'pending' };
    }
    if (['running', 'processing', 'in_progress'].includes(status)) {
      return { remoteTaskId: input.remoteTaskId, status: 'running' };
    }

    if (status === 'succeeded' || status === 'completed') {
      let metadata: Record<string, unknown> | undefined;
      const rawResult = state.raw.result;
      if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
        const serialized = JSON.stringify(rawResult);
        if (serialized.length <= MAX_METADATA_BYTES) {
          metadata = rawResult as Record<string, unknown>;
        }
      }

      if (input.modality === 'video') {
        return {
          remoteTaskId: input.remoteTaskId,
          status: 'succeeded',
          outputs: [{ contentPath: `/api/v1/media/videos/tasks/${input.remoteTaskId}/content` }],
          ...(metadata ? { metadata } : {}),
        };
      }

      const sdkAssets = state.assets ?? [];
      const outputs: GatewayTaskOutput[] = sdkAssets.map((asset) => ({
        remoteAssetId: asset.assetId,
        downloadUrl: asset.url,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
      }));
      if (outputs.length === 0) {
        throw new GatewayError('provider_error', 'OpenDesign completed without media outputs', {
          category: 'infra_error',
        });
      }
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'succeeded',
        outputs,
        ...(metadata ? { metadata } : {}),
      };
    }

    if (status === 'failed' || status === 'expired' || status === 'cancelled' || status === 'canceled') {
      const rawErrObj =
        state.raw.error && typeof state.raw.error === 'object' && !Array.isArray(state.raw.error)
          ? (state.raw.error as Record<string, unknown>)
          : undefined;
      const errStatus =
        typeof rawErrObj?.status === 'number' &&
        Number.isInteger(rawErrObj.status) &&
        rawErrObj.status >= 100 &&
        rawErrObj.status <= 599
          ? rawErrObj.status
          : undefined;
      const rawCode = state.error?.code;
      const rawAmrCode =
        typeof rawCode === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(rawCode)
          ? normalizeGatewayErrorCode(rawCode)
          : undefined;
      const code =
        rawAmrCode ??
        (status === 'failed'
          ? 'provider_error'
          : status === 'expired'
            ? 'expired'
            : 'cancelled');
      const upstreamCode = rawAmrCode ?? (errStatus !== undefined ? `http_${errStatus}` : undefined);
      const retryable = Boolean(state.error?.retryable);
      const category = classifyMediaErrorCategory({ code, status: errStatus, source: 'provider' });
      return {
        remoteTaskId: input.remoteTaskId,
        status: status === 'failed' || status === 'expired' ? 'failed' : 'cancelled',
        error: {
          code,
          message: normalizeGatewayErrorMessage(code, errStatus, category),
          retryable,
          outcomeUnknown: OUTCOME_UNKNOWN_CODES.has(code),
          category,
          ...(upstreamCode ? { upstreamCode } : {}),
        },
      };
    }

    // Forward-compatible unknown intermediate status: keep polling gently instead of aborting.
    return { remoteTaskId: input.remoteTaskId, status: 'running' };
  }

  /**
   * Streams generated media bytes from OpenDesign via `@powerformer-internal/media-sdk`.
   * Video `/content` 302 redirects are followed WITHOUT forwarding `Authorization` or internal tokens!
   */
  async downloadOutput(
    ctx: GatewayCallContext,
    output: GatewayTaskOutput,
  ): Promise<ReadableStream<Uint8Array>> {
    if (output.inlineBytes) {
      return bufferToStream(output.inlineBytes);
    }

    const signal = ctx.signal ?? new AbortController().signal;
    const targetUrl = output.contentPath
      ? `${this.apiUrl}${output.contentPath}`
      : output.downloadUrl;
    if (!targetUrl) {
      throw new GatewayError('provider_error', 'Output contains no downloadable source', {
        category: 'delivery_failed',
      });
    }

    const authenticated = Boolean(output.contentPath);
    try {
      const opened = await retryRead(
        () =>
          this.sdkClient.openDownloadStream(targetUrl, {
            authenticated,
            headers: authenticated ? this.buildTenantHeaders(ctx) : undefined,
            signal,
          }),
        signal,
        authenticated ? 5 : 1,
      );
      if (opened.body) {
        return wrapStreamWithCleanup(opened.body, opened.cleanup);
      }
      try {
        const bytes = Buffer.from(await opened.response.arrayBuffer());
        return bufferToStream(bytes);
      } finally {
        opened.cleanup();
      }
    } catch (error) {
      rethrowIfCallerAborted(error, ctx.signal);
      const mapped = mapSdkErrorToGatewayError(error);
      throw new GatewayError(mapped.code, mapped.message, {
        status: mapped.status,
        retryable: mapped.retryable,
        outcomeUnknown: mapped.outcomeUnknown,
        category: mapped.category ?? 'delivery_failed',
      });
    }
  }

  async getBillingSummary(
    ctx: GatewayCallContext,
    options?: { refresh?: boolean },
  ): Promise<GatewayBillingSummary> {
    if (!this.billingSyncEnabled) {
      return {
        plan: 'cloud',
        mediaEntitlement: 'unknown',
        unavailable: true,
      };
    }

    const path = this.bearerToken
      ? '/api/v1/billing/summary'
      : ctx.appUserId
        ? `/api/internal/billing/summary/${encodeURIComponent(ctx.appUserId)}`
        : ctx.externalWorkspaceId
          ? `/api/v1/workspaces/${encodeURIComponent(ctx.externalWorkspaceId)}/billing/snapshot`
          : '/api/v1/billing/summary';
    // Billing determines the visible plan gate. A settled snapshot can outlive an
    // AMR subscription change (including an upgrade or expiry) and mislabel a paid
    // user as Free. Share concurrent reads only; the next read must consult AMR.
    const billingKey = `${modelCatalogCacheKey(ctx)}:${path}`;
    const fetchBilling = async (upstreamSignal: AbortSignal): Promise<GatewayBillingSummary> => {
      try {
        const body = await this.requestJson(`${this.apiUrl}${path}`, {
          method: 'GET',
          headers: this.buildHeaders(ctx),
          signal: upstreamSignal,
        });
        const rawBalance =
          body.totalAvailableCreditsUsd ??
          body.balanceUsd ??
          (body.wallet && typeof body.wallet === 'object'
            ? (body.wallet as Record<string, unknown>).balanceUsd
            : undefined);
        const balanceStr =
          typeof rawBalance === 'number' || typeof rawBalance === 'string'
            ? String(rawBalance)
            : null;
        const numericBalance = balanceStr !== null ? Number(balanceStr) : NaN;
        const tier = normalizePlanTier(body.membershipTier ?? body.plan, {
          hasKnownBalance: balanceStr !== null,
          subscriptionEntitlementStatus: body.subscriptionEntitlementStatus,
        });
        const rawInterval = [
          body.billingInterval,
          body.billingCycle,
          body.subscriptionInterval,
          body.interval,
          body.period,
        ]
          .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
          ?.trim()
          .toLowerCase();
        const billingInterval: 'month' | 'year' | undefined =
          rawInterval && /(year|annual)/.test(rawInterval)
            ? 'year'
            : rawInterval && /month/.test(rawInterval)
              ? 'month'
              : undefined;
        const signupGrant = parseSignupGrant(body.signupGrant);
        const summary: GatewayBillingSummary = {
          plan: tier.plan,
          mediaEntitlement: tier.mediaEntitlement,
          hasBalance: Number.isFinite(numericBalance) ? numericBalance > 0 : undefined,
          balanceUsd: balanceStr,
          ...(billingInterval ? { billingInterval } : {}),
          ...(signupGrant !== undefined ? { signupGrant } : {}),
        };
        return summary;
      } catch (error) {
        const errorStatus = error instanceof GatewayError ? error.status : undefined;
        return {
          plan: 'unknown',
          mediaEntitlement: 'unknown',
          unavailable: true,
          ...(errorStatus ? { errorStatus } : {}),
        };
      }
    };

    if (options?.refresh) {
      return fetchBilling(ctx.signal ?? new AbortController().signal);
    }

    let pending = this.inFlightBillingSummary.get(billingKey);
    if (!pending) {
      pending = fetchBilling(new AbortController().signal).finally(() => {
        if (this.inFlightBillingSummary.get(billingKey) === pending) {
          this.inFlightBillingSummary.delete(billingKey);
        }
      });
      pending.catch(() => {});
      this.inFlightBillingSummary.set(billingKey, pending);
    }
    try {
      return await raceWithAbort(pending, ctx.signal);
    } catch {
      return {
        plan: 'unknown',
        mediaEntitlement: 'unknown',
        unavailable: true,
      };
    }
  }

  async transcribeAudio(
    ctx: GatewayCallContext,
    input: {
      audioWav: Buffer;
      modelId?: string;
      language?: string;
      parameters?: Record<string, unknown>;
    },
  ): Promise<TranscriptSegment[]> {
    if (!this.asrUrl) {
      throw featureDeferredP2('transcript.submit');
    }
    const form = new FormData();
    form.set(
      'file',
      new Blob([new Uint8Array(input.audioWav)], { type: 'audio/wav' }),
      'audio.wav',
    );
    if (input.modelId) form.set('model', input.modelId);
    if (input.language) form.set('language', input.language);
    form.set('response_format', 'verbose_json');

    const response = await this.fetcher(this.asrUrl, {
      method: 'POST',
      headers: this.buildHeaders(ctx),
      body: form,
      redirect: 'error',
      signal: ctx.signal,
    });
    if (!response.ok) {
      throw new GatewayError('provider_error', `OpenDesign ASR HTTP ${response.status}`, {
        status: response.status,
        category: classifyMediaErrorCategory({ status: response.status, source: 'api' }),
      });
    }
    const json = (await response.json()) as {
      segments?: Array<{ start?: number; end?: number; text?: string }>;
      text?: string;
    };
    if (Array.isArray(json.segments)) {
      return json.segments
        .filter((s) => typeof s.text === 'string')
        .map((s) => ({
          start: Number(s.start ?? 0),
          end: Number(s.end ?? 0),
          text: String(s.text ?? '').trim(),
        }));
    }
    return json.text ? [{ start: 0, end: 0, text: json.text.trim() }] : [];
  }

  /** Expose the underlying `@powerformer-internal/media-sdk` client for paired `/server` BFF mounts. */
  getMediaSdkClient(): MediaClient {
    return this.sdkClient;
  }

  /** Build S2S multi-tenant headers (`x-workspace-*` / user headers) for paired `/server` BFF mounts. */
  getMediaSdkTenantHeaders(ctx: GatewayCallContext): Record<string, string> {
    return this.buildTenantHeaders(ctx);
  }

  /** Expose the shared Redis/memory cache backing multi-pod throttle and BFF task ownership. */
  getMediaSdkCache(): ModelCatalogCache | undefined {
    return this.cache;
  }
}
