/**
 * Runtime-agnostic HTTP, retry, idempotency, timeout, and SSRF-safe download primitives.
 *
 * Zero Node-only imports: runs identically in Cloud/Edge workers, browsers, Deno, Bun, and Node 20+.
 */

import {
  MediaSdkError,
  isMediaSdkError,
  isRetryableHttpStatus,
  parseUpstreamError,
} from './errors.ts';
import { detectMediaType, extensionForContentType } from './media-type.ts';
import type {
  AuthProvider,
  DownloadedMedia,
  MediaClientOptions,
  MediaModality,
  MediaProgressEvent,
  MediaTimeouts,
  RequestControlOptions,
} from './types.ts';

export const OFFICIAL_AMR_ORIGIN = 'https://amr-api.open-design.ai';
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const SAFE_TASK_ID_PATTERN = /^[a-zA-Z0-9_~.:-]{1,180}$/;

export const DEFAULT_TIMEOUTS: Readonly<Required<MediaTimeouts>> = Object.freeze({
  request: 90_000,
  upload: 120_000,
  download: 180_000,
  image: 300_000,
  video: 900_000,
  audio: 300_000,
  '3d': 900_000,
  world: 900_000,
});

const TRANSIENT_NETWORK_CODE =
  /^(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_STREAM_PREMATURE_CLOSE|ERR_SSL_(?:BAD_RECORD_MAC|DECRYPTION_FAILED_OR_BAD_RECORD_MAC|UNEXPECTED_EOF_WHILE_READING)|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET|CLOSED|DESTROYED))/;
const TRANSIENT_TLS_CODE = /^ERR_TLS_(?!CERT_)/;
const PERMANENT_TRANSPORT_CODE =
  /^(?:CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_|ERR_SSL_|UND_ERR_)/;
const RETRYABLE_SUBMIT_CODES = new Set([
  'request_in_progress',
  'output_recovery_pending',
  'server_busy',
  'provider_concurrency_exceeded',
  'upstream_capacity_unavailable',
  'upstream_rate_limited',
  'service_unavailable',
]);

export type ResolvedClientContext = {
  readonly originBase: string;
  readonly mediaApiBase: string;
  readonly isOfficialOrigin: boolean;
  readonly idempotentRetries: boolean;
  readonly allowPrivateUrls: boolean;
  readonly pollIntervalMs: number;
  readonly timeouts: Readonly<Required<MediaTimeouts>>;
  readonly defaultHeaders: Readonly<Record<string, string>>;
  readonly fetcher: typeof fetch;
  readonly options: MediaClientOptions;
  getAuthToken(): Promise<string>;
  emitProgress(event: MediaProgressEvent, override?: RequestControlOptions['onProgress']): Promise<void>;
  apiJson<T = Record<string, unknown>>(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      deadlineAt?: number;
      maxErrorBytes?: number;
    },
  ): Promise<{ status: number; data: T; headers: Headers }>;
  openDownloadStream(
    url: string,
    options?: {
      authenticated?: boolean;
      range?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      deadlineAt?: number;
      taskId?: string;
    },
  ): Promise<{
    readonly status: number;
    readonly headers: Headers;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly finalUrl: string;
    readonly response: Response;
    readonly cleanup: () => void;
  }>;
  downloadBytes(
    url: string,
    options?: {
      authenticated?: boolean;
      range?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      deadlineAt?: number;
      maxBytes?: number;
      modality?: MediaModality;
      taskId?: string;
      onProgress?: RequestControlOptions['onProgress'];
    },
  ): Promise<DownloadedMedia>;
};

export function normalizeMediaBaseUrl(raw?: string): { originBase: string; mediaApiBase: string; origin: string } {
  const input = (raw?.trim() || OFFICIAL_AMR_ORIGIN).replace(/\/+$/u, '');
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch (cause) {
    throw new MediaSdkError(`Invalid baseUrl: ${input}`, {
      code: 'invalid_configuration',
      source: 'local',
      cause,
    });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new MediaSdkError(`Unsupported baseUrl protocol: ${parsed.protocol}`, {
      code: 'invalid_configuration',
      source: 'local',
    });
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  const strippedPath = cleanPath.endsWith('/api/v1/media')
    ? cleanPath.slice(0, -'/api/v1/media'.length)
    : cleanPath;
  const originBase = `${parsed.origin}${strippedPath}`.replace(/\/+$/u, '');
  return {
    originBase,
    mediaApiBase: `${originBase}/api/v1/media`,
    origin: parsed.origin,
  };
}

export function createIdempotencyKey(prefix = 'media'): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'media';
  const uuid =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${safePrefix}-${uuid}`.slice(0, MAX_IDEMPOTENCY_KEY_LENGTH);
}

export function validateIdempotencyKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new MediaSdkError(`idempotencyKey must be 1..${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'idempotency_key',
    });
  }
  return trimmed;
}

export function validateTaskId(taskId: string, label = 'taskId'): string {
  const trimmed = taskId.trim();
  if (!trimmed || !SAFE_TASK_ID_PATTERN.test(trimmed)) {
    throw new MediaSdkError(`Invalid ${label}`, {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'task_id',
    });
  }
  return trimmed;
}

export async function resolveAuthToken(auth: AuthProvider): Promise<string> {
  const raw =
    typeof auth === 'string'
      ? auth
      : typeof auth === 'function'
        ? await auth()
        : auth?.token;
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!token) {
    throw new MediaSdkError('Auth provider returned an empty bearer token', {
      code: 'unauthorized',
      source: 'local',
      status: 401,
    });
  }
  return token;
}

export function computeRemainingMs(timeoutMs: number | undefined, deadlineAt: number | undefined): number | undefined {
  const now = Date.now();
  const fromDeadline = deadlineAt !== undefined ? Math.max(0, deadlineAt - now) : undefined;
  if (timeoutMs !== undefined && fromDeadline !== undefined) return Math.min(timeoutMs, fromDeadline);
  return fromDeadline ?? timeoutMs;
}

export function composeRequestSignal(
  userSignal?: AbortSignal,
  timeoutMs?: number,
  deadlineAt?: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onUserAbort = () => {
    controller.abort(userSignal?.reason ?? new Error('Aborted'));
  };

  if (userSignal) {
    if (userSignal.aborted) {
      onUserAbort();
      return { signal: controller.signal, didTimeout: () => false, cleanup: () => {} };
    }
    userSignal.addEventListener('abort', onUserAbort, { once: true });
  }

  const effectiveTimeoutMs = computeRemainingMs(timeoutMs, deadlineAt);
  if (effectiveTimeoutMs !== undefined) {
    if (effectiveTimeoutMs <= 0) {
      timedOut = true;
      controller.abort(new Error('Request timed out'));
    } else {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Request timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);
    }
  }

  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (userSignal) userSignal.removeEventListener('abort', onUserAbort);
  };

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup,
  };
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new MediaSdkError('Operation aborted', {
      code: 'aborted',
      source: 'local',
      cause: signal.reason,
    });
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new MediaSdkError('Operation aborted', {
          code: 'aborted',
          source: 'local',
          cause: signal?.reason,
        }),
      );
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function extractTransportErrorCode(error: unknown): string | undefined {
  let cursor: unknown = error;
  for (let depth = 0; depth < 5 && cursor && typeof cursor === 'object'; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return undefined;
}

export function isTransientTransportError(error: unknown): boolean {
  if (isMediaSdkError(error)) {
    if (error.code === 'aborted' || error.remoteTerminal) return false;
    return error.retryable;
  }
  if (error instanceof Error && error.name === 'AbortError') return false;
  const code = extractTransportErrorCode(error);
  if (code) {
    if (TRANSIENT_NETWORK_CODE.test(code) || TRANSIENT_TLS_CODE.test(code)) return true;
    if (PERMANENT_TRANSPORT_CODE.test(code)) return false;
  }
  if (error instanceof TypeError && /fetch failed|network|socket|terminated/i.test(error.message)) {
    return true;
  }
  return false;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(part => Number(part));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return (
    a === 0
    || a === 10
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
  );
}

function isPrivateIpv6(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1).toLowerCase() : host.toLowerCase();
  if (!bare.includes(':')) return false;
  if (bare === '::1' || bare === '::') return true;
  if (bare.startsWith('fc') || bare.startsWith('fd') || bare.startsWith('fe80:')) return true;
  if (bare.startsWith('::ffff:')) {
    const mapped = bare.slice('::ffff:'.length);
    return isPrivateIpv4(mapped);
  }
  return false;
}

export function assertSafeDownloadUrl(rawUrl: string, allowPrivateUrls: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new MediaSdkError(`Invalid download URL`, {
      code: 'invalid_download_url',
      source: 'download',
      cause,
    });
  }
  if (parsed.username || parsed.password) {
    throw new MediaSdkError('Download URL must not embed credentials', {
      code: 'unsafe_download_url',
      source: 'download',
    });
  }
  if (parsed.protocol !== 'https:' && !(allowPrivateUrls && parsed.protocol === 'http:')) {
    throw new MediaSdkError(`Blocked download URL protocol: ${parsed.protocol}`, {
      code: 'unsafe_download_url',
      source: 'download',
    });
  }
  if (!allowPrivateUrls) {
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost'
      || host.endsWith('.localhost')
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || isPrivateIpv4(host)
      || isPrivateIpv6(host)
    ) {
      throw new MediaSdkError(`Blocked private download host: ${host}`, {
        code: 'unsafe_download_url',
        source: 'download',
      });
    }
  }
  return parsed;
}

export async function retryRead<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
    deadlineAt?: number;
    verifyBeforeRetry?: () => void | Promise<void>;
    onRetry?: (attempt: number, error: unknown) => void | Promise<void>;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = options.baseDelayMs ?? 500;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || options.signal?.aborted || !isTransientTransportError(error)) {
        throw error;
      }
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
        throw error;
      }
      const retryAfter = isMediaSdkError(error) ? error.retryAfterMs : undefined;
      const backoff = retryAfter ?? Math.min(baseDelayMs * Math.pow(2, attempt - 1), 10_000);
      await options.onRetry?.(attempt, error);
      const remaining = computeRemainingMs(backoff, options.deadlineAt);
      if (remaining !== undefined && remaining <= 0) throw error;
      await sleep(remaining ?? backoff, options.signal);
      await options.verifyBeforeRetry?.();
    }
  }
  throw lastError;
}

export async function retryIdempotentSubmit<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    enabled: boolean;
    maxAttempts?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
    deadlineAt?: number;
    verifyBeforeRetry?: () => void | Promise<void>;
    onRetry?: (attempt: number, error: unknown) => void | Promise<void>;
  },
): Promise<T> {
  const maxAttempts = options.enabled ? Math.max(1, options.maxAttempts ?? 5) : 1;
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const shouldRetry =
        options.enabled
        && attempt < maxAttempts
        && !options.signal?.aborted
        && (
          (isMediaSdkError(error) && (error.retryable || RETRYABLE_SUBMIT_CODES.has(error.code)))
          || (!isMediaSdkError(error) && isTransientTransportError(error))
        );
      if (!shouldRetry) throw error;
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) throw error;
      const retryAfter = isMediaSdkError(error) ? error.retryAfterMs : undefined;
      const backoff = retryAfter ?? Math.min(baseDelayMs * Math.pow(2, attempt - 1), 15_000);
      await options.onRetry?.(attempt, error);
      const remaining = computeRemainingMs(backoff, options.deadlineAt);
      if (remaining !== undefined && remaining <= 0) throw error;
      await sleep(remaining ?? backoff, options.signal);
      await options.verifyBeforeRetry?.();
    }
  }
  throw lastError;
}

export function createClientContext(options: MediaClientOptions): ResolvedClientContext {
  const { originBase, mediaApiBase, origin } = normalizeMediaBaseUrl(options.baseUrl);
  const isOfficialOrigin = origin === OFFICIAL_AMR_ORIGIN;
  const fetcher: typeof fetch = options.fetcher ?? globalThis.fetch.bind(globalThis);
  if (typeof fetcher !== 'function') {
    throw new MediaSdkError('No global fetch implementation found; pass options.fetcher', {
      code: 'invalid_configuration',
      source: 'local',
    });
  }
  const timeouts: Readonly<Required<MediaTimeouts>> = Object.freeze({
    ...DEFAULT_TIMEOUTS,
    ...options.timeouts,
  });
  const defaultHeaders: Readonly<Record<string, string>> = Object.freeze({
    ...(options.headers ?? {}),
  });
  const idempotentRetries = options.idempotentRetries ?? isOfficialOrigin;
  const allowPrivateUrls = options.allowPrivateUrls ?? false;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 2_000);

  const getAuthToken = () => resolveAuthToken(options.auth);

  const emitProgress = async (
    event: MediaProgressEvent,
    override?: RequestControlOptions['onProgress'],
  ): Promise<void> => {
    await options.onProgress?.(event);
    await override?.(event);
  };

  const apiJson = async <T = Record<string, unknown>>(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      deadlineAt?: number;
      maxErrorBytes?: number;
    } = {},
  ): Promise<{ status: number; data: T; headers: Headers }> => {
    const token = await getAuthToken();
    const url = path.startsWith('http://') || path.startsWith('https://')
      ? path
      : `${mediaApiBase}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      ...defaultHeaders,
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
    };
    if (init.body !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    const composed = composeRequestSignal(
      init.signal,
      init.timeoutMs ?? timeouts.request,
      init.deadlineAt,
    );
    try {
      const response = await fetcher(url, {
        method: init.method ?? 'GET',
        headers,
        body: init.body,
        signal: composed.signal,
      });
      if (!response.ok) {
        const parsed = await parseUpstreamError(response, init.maxErrorBytes);
        const code = parsed.code ?? `http_${response.status}`;
        const retryable = parsed.retryable ?? isRetryableHttpStatus(response.status, code);
        const message = parsed.message
          ? `OpenDesign Media API HTTP ${response.status} (${code}): ${parsed.message}`
          : `OpenDesign Media API HTTP ${response.status} (${code})`;
        throw new MediaSdkError(message, {
          code,
          source: 'api',
          status: response.status,
          retryable,
          remoteTerminal: response.status === 410,
          invalidParam: parsed.invalidParam,
          invalidReason: parsed.invalidReason,
          issues: parsed.issues,
          retryAfterMs: parsed.retryAfterMs,
          originalTaskId: parsed.originalTaskId,
          requestId: parsed.requestId,
        });
      }
      let data: T;
      try {
        data = (await response.json()) as T;
      } catch (parseErr) {
        throw new MediaSdkError('OpenDesign Media API returned an invalid JSON response', {
          code: 'invalid_json_response',
          source: 'api',
          status: response.status,
          retryable: false,
          cause: parseErr,
        });
      }
      return { status: response.status, data, headers: response.headers };
    } catch (error) {
      if (isMediaSdkError(error)) throw error;
      if (composed.didTimeout()) {
        throw new MediaSdkError('OpenDesign Media API request timed out', {
          code: 'timeout',
          source: 'api',
          retryable: true,
          cause: error,
        });
      }
      if (init.signal?.aborted) {
        throw new MediaSdkError('OpenDesign Media API request aborted', {
          code: 'aborted',
          source: 'local',
          retryable: false,
          cause: error,
        });
      }
      throw new MediaSdkError(
        error instanceof Error ? `OpenDesign Media API network error: ${error.message}` : 'OpenDesign Media API network error',
        {
          code: 'network_error',
          source: 'api',
          retryable: isTransientTransportError(error),
          cause: error,
        },
      );
    } finally {
      composed.cleanup();
    }
  };

  const openDownloadStream: ResolvedClientContext['openDownloadStream'] = async (url, dlOptions = {}) => {
    let currentUrl = assertSafeDownloadUrl(url, allowPrivateUrls);
    const composed = composeRequestSignal(
      dlOptions.signal,
      dlOptions.timeoutMs ?? timeouts.download,
      dlOptions.deadlineAt,
    );
    try {
      let response: Response | undefined;
      for (let hop = 0; hop <= 5; hop++) {
        const headers: Record<string, string> = {};
        if (dlOptions.range) headers.Range = dlOptions.range;
        // Send Authorization ONLY to the API origin when explicitly requested; strip on every cross-origin CDN hop.
        if (dlOptions.authenticated && currentUrl.origin === origin) {
          Object.assign(headers, defaultHeaders);
          headers.Authorization = `Bearer ${await getAuthToken()}`;
        }
        response = await fetcher(currentUrl.href, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: composed.signal,
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => {});
          if (!location) {
            throw new MediaSdkError(`Download redirect HTTP ${response.status} missing Location header`, {
              code: 'invalid_redirect',
              source: 'download',
              status: response.status,
            });
          }
          if (hop === 5) {
            throw new MediaSdkError('Too many download redirects', {
              code: 'too_many_redirects',
              source: 'download',
              status: response.status,
            });
          }
          currentUrl = assertSafeDownloadUrl(new URL(location, currentUrl).href, allowPrivateUrls);
          continue;
        }
        break;
      }
      if (!response) {
        throw new MediaSdkError('Download did not produce a response', {
          code: 'download_failed',
          source: 'download',
          retryable: true,
        });
      }
      if (!response.ok && response.status !== 206) {
        const parsed = await parseUpstreamError(response);
        const code = parsed.code ?? `http_${response.status}`;
        const isTerminalExpired =
          response.status === 410
          || code === 'video_content_expired'
          || code === 'video_task_not_found'
          || code === 'content_expired';
        const isTaskNotReady = response.status === 409 && code === 'task_not_ready';
        const isArtifactNotFound = response.status === 404 && code === 'artifact_not_found';
        const source = isTerminalExpired || isTaskNotReady || isArtifactNotFound ? 'api' : 'download';
        throw new MediaSdkError(`Media download HTTP ${response.status} (${code})`, {
          code,
          source,
          status: response.status,
          retryable: isTerminalExpired || isArtifactNotFound ? false : isRetryableHttpStatus(response.status, code),
          remoteTerminal: isTerminalExpired,
          retryAfterMs: parsed.retryAfterMs,
          taskId: dlOptions.taskId,
          requestId: parsed.requestId,
        });
      }
      return {
        status: response.status,
        headers: response.headers,
        body: response.body,
        finalUrl: currentUrl.href,
        response,
        cleanup: composed.cleanup,
      };
    } catch (error) {
      composed.cleanup();
      if (isMediaSdkError(error)) throw error;
      if (composed.didTimeout()) {
        throw new MediaSdkError('Media download timed out', {
          code: 'timeout',
          source: 'download',
          retryable: true,
          taskId: dlOptions.taskId,
          cause: error,
        });
      }
      if (dlOptions.signal?.aborted) {
        throw new MediaSdkError('Media download aborted', {
          code: 'aborted',
          source: 'local',
          retryable: false,
          taskId: dlOptions.taskId,
          cause: error,
        });
      }
      throw new MediaSdkError(
        error instanceof Error ? `Media download network error: ${error.message}` : 'Media download network error',
        {
          code: 'network_error',
          source: 'download',
          retryable: isTransientTransportError(error),
          taskId: dlOptions.taskId,
          cause: error,
        },
      );
    }
  };

  const downloadBytes: ResolvedClientContext['downloadBytes'] = async (url, dlOptions = {}) => {
    const maxBytes = dlOptions.maxBytes ?? 512 * 1024 * 1024;
    return retryRead(
      async attempt => {
        const opened = await openDownloadStream(url, {
          authenticated: dlOptions.authenticated,
          range: dlOptions.range,
          signal: dlOptions.signal,
          timeoutMs: dlOptions.timeoutMs,
          deadlineAt: dlOptions.deadlineAt,
          taskId: dlOptions.taskId,
        });
        try {
          const contentType = opened.headers.get('content-type')?.trim() || undefined;
          const totalHeader = Number(opened.headers.get('content-length'));
          const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;

          let bytes: Uint8Array;
          if (!opened.body) {
            bytes = new Uint8Array(await opened.response.arrayBuffer());
            if (bytes.byteLength > maxBytes) {
              throw new MediaSdkError(`Downloaded media exceeds max size (${maxBytes} bytes)`, {
                code: 'download_too_large',
                source: 'download',
              });
            }
          } else {
            const reader = opened.body.getReader();
            const chunks: Uint8Array[] = [];
            let downloaded = 0;
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                downloaded += value.byteLength;
                if (downloaded > maxBytes) {
                  await reader.cancel().catch(() => {});
                  throw new MediaSdkError(`Downloaded media exceeds max size (${maxBytes} bytes)`, {
                    code: 'download_too_large',
                    source: 'download',
                  });
                }
                chunks.push(value);
                await emitProgress(
                  {
                    phase: 'downloading',
                    modality: dlOptions.modality,
                    taskId: dlOptions.taskId,
                    attempt,
                    downloadedBytes: downloaded,
                    ...(totalBytes !== undefined ? { totalBytes } : {}),
                  },
                  dlOptions.onProgress,
                );
              }
            } finally {
              reader.releaseLock();
            }
            bytes = new Uint8Array(downloaded);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
          }

          if (totalBytes !== undefined && bytes.byteLength < totalBytes) {
            throw new MediaSdkError(`Truncated download stream (${bytes.byteLength}/${totalBytes} bytes)`, {
              code: 'truncated_download',
              source: 'download',
              retryable: true,
              taskId: dlOptions.taskId,
            });
          }

          const detected = detectMediaType(bytes, contentType);
          const mimeType = detected?.mimeType ?? contentType?.split(';')[0]?.trim() ?? 'application/octet-stream';
          const extension = detected?.extension ?? extensionForContentType(contentType);
          return {
            bytes,
            mimeType,
            extension,
            ...(contentType ? { contentType } : {}),
            finalUrl: opened.finalUrl,
          };
        } catch (error) {
          if (isMediaSdkError(error)) throw error;
          if (dlOptions.signal?.aborted) {
            throw new MediaSdkError('Media download aborted', {
              code: 'aborted',
              source: 'local',
              retryable: false,
              taskId: dlOptions.taskId,
              cause: error,
            });
          }
          throw new MediaSdkError(
            error instanceof Error ? `Media download stream error: ${error.message}` : 'Media download stream error',
            {
              code: 'network_error',
              source: 'download',
              retryable: isTransientTransportError(error),
              taskId: dlOptions.taskId,
              cause: error,
            },
          );
        } finally {
          opened.cleanup();
        }
      },
      {
        maxAttempts: 5,
        signal: dlOptions.signal,
        deadlineAt: dlOptions.deadlineAt,
        verifyBeforeRetry: options.verifyBeforeRetry,
        onRetry: async attempt => {
          await emitProgress(
            { phase: 'reconnecting', modality: dlOptions.modality, taskId: dlOptions.taskId, attempt },
            dlOptions.onProgress,
          );
        },
      },
    );
  };

  return {
    originBase,
    mediaApiBase,
    isOfficialOrigin,
    idempotentRetries,
    allowPrivateUrls,
    pollIntervalMs,
    timeouts,
    defaultHeaders,
    fetcher,
    options,
    getAuthToken,
    emitProgress,
    apiJson,
    openDownloadStream,
    downloadBytes,
  };
}
