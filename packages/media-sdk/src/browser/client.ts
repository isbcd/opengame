/**
 * Framework-agnostic browser HTTP client for `@opendesignai/media-sdk/server`.
 * Strictly zero `node:*` imports and zero React dependencies.
 */

import {
  normalizeBasePath,
  toMediaFrontendError,
  type MediaFrontendCancelResponse,
  type MediaFrontendCatalogResponse,
  type MediaFrontendError,
  type MediaFrontendEstimateRequest,
  type MediaFrontendEstimateResponse,
  type MediaFrontendSubmitRequest,
  type MediaFrontendTaskSnapshot,
  type MediaFrontendUploadResponse,
  type MediaFrontendVoicesResponse,
  type MediaUiAction,
} from '../protocol/index.ts';
import type { MediaModality } from '../types.ts';

export class MediaFrontendClientError extends Error {
  readonly frontendError: MediaFrontendError;
  readonly code: string;
  readonly category: MediaFrontendError['category'];
  readonly uiAction: MediaUiAction;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly invalidParam: string | undefined;
  readonly taskId: string | undefined;

  constructor(frontendError: MediaFrontendError, cause?: unknown) {
    super(frontendError.message, cause !== undefined ? { cause } : undefined);
    this.name = 'MediaFrontendClientError';
    this.frontendError = frontendError;
    this.code = frontendError.code;
    this.category = frontendError.category;
    this.uiAction = frontendError.uiAction;
    this.status = frontendError.status;
    this.retryable = frontendError.retryable;
    this.retryAfterMs = frontendError.retryAfterMs;
    this.invalidParam = frontendError.invalidParam;
    this.taskId = frontendError.taskId;
  }
}

export function isMediaFrontendClientError(value: unknown): value is MediaFrontendClientError {
  return value instanceof MediaFrontendClientError;
}

export type MediaFrontendClientOptions = {
  /** Base URL or relative mount path of `@opendesignai/media-sdk/server` (default `'/api/media'`). */
  readonly endpoint?: string;
  /** Custom Fetch implementation (defaults to global `fetch`). */
  readonly fetcher?: typeof fetch;
  /** Fetch `credentials` mode (default `'same-origin'`). */
  readonly credentials?: RequestCredentials;
  /** Static or dynamic extra request headers (e.g. CSRF token or bearer token). */
  readonly headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
};

export interface MediaFrontendClient {
  readonly endpoint: string;
  listModels(options?: {
    readonly modality?: MediaModality | readonly MediaModality[];
    readonly signal?: AbortSignal;
  }): Promise<MediaFrontendCatalogResponse>;
  listVoices(options?: {
    readonly model?: string;
    readonly signal?: AbortSignal;
  }): Promise<MediaFrontendVoicesResponse>;
  estimate(
    request: MediaFrontendEstimateRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MediaFrontendEstimateResponse>;
  uploadFile(
    file: Blob | File | Uint8Array,
    options?: { readonly filename?: string; readonly mimeType?: string; readonly signal?: AbortSignal },
  ): Promise<MediaFrontendUploadResponse>;
  submitTask(
    request: MediaFrontendSubmitRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MediaFrontendTaskSnapshot>;
  getTask(
    modality: MediaModality,
    taskId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MediaFrontendTaskSnapshot>;
  cancelTask(
    modality: MediaModality,
    taskId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MediaFrontendCancelResponse>;
  recoverDelivery(
    modality: MediaModality,
    taskId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MediaFrontendTaskSnapshot>;
  resolveContentUrl(contentUrl: string): string;
}

function resolveEndpointBase(endpoint = '/api/media'): string {
  const trimmed = endpoint.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/\/+$/, '');
  }
  return normalizeBasePath(trimmed);
}

function extractRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return undefined;
}

export function createMediaFrontendClient(
  options: MediaFrontendClientOptions = {},
): MediaFrontendClient {
  const endpoint = resolveEndpointBase(options.endpoint ?? '/api/media');
  const credentials = options.credentials ?? 'same-origin';

  const getFetcher = (): typeof fetch => {
    const fn = options.fetcher ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new MediaFrontendClientError({
        code: 'fetch_unavailable',
        category: 'infra_error',
        uiAction: 'retry',
        message: 'No global fetch implementation available; pass options.fetcher',
        retryable: false,
      });
    }
    return fn;
  };

  const resolveHeaders = async (extra?: Record<string, string>): Promise<Record<string, string>> => {
    const base =
      typeof options.headers === 'function'
        ? await options.headers()
        : options.headers
          ? { ...options.headers }
          : {};
    return { ...base, ...(extra ?? {}) };
  };

  const buildUrl = (subpath: string): string => {
    const clean = subpath.startsWith('/') ? subpath : `/${subpath}`;
    return `${endpoint}${clean}`;
  };

  const requestJson = async <T>(
    subpath: string,
    init: {
      readonly method: string;
      readonly body?: BodyInit;
      readonly headers?: Record<string, string>;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> => {
    const fetcher = getFetcher();
    const headers = await resolveHeaders(init.headers);
    let response: Response;
    try {
      response = await fetcher(buildUrl(subpath), {
        method: init.method,
        headers,
        credentials,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
    } catch (err) {
      if (init.signal?.aborted) {
        throw new MediaFrontendClientError(
          {
            code: 'request_aborted',
            category: 'infra_error',
            uiAction: 'none',
            message: 'Request aborted',
            retryable: false,
          },
          err,
        );
      }
      throw new MediaFrontendClientError(
        {
          code: 'network_error',
          category: 'infra_error',
          uiAction: 'retry',
          message: err instanceof Error ? err.message : 'Network request failed',
          retryable: true,
        },
        err,
      );
    }

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      const retryAfterMs = extractRetryAfterMs(response);
      if (parsed && typeof parsed === 'object' && 'error' in parsed) {
        const rawErr = (parsed as { error?: unknown }).error;
        const fe = toMediaFrontendError(rawErr);
        throw new MediaFrontendClientError({
          ...fe,
          status: fe.status ?? response.status,
          ...(fe.retryAfterMs === undefined && retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      throw new MediaFrontendClientError(
        toMediaFrontendError({
          code: `http_${response.status}`,
          status: response.status,
          retryable: response.status >= 500 || response.status === 429,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          message: text.trim().slice(0, 300) || `HTTP ${response.status}`,
        }),
      );
    }

    return parsed as T;
  };

  return {
    endpoint,

    async listModels(opts = {}) {
      const qs = new URLSearchParams();
      if (opts.modality) {
        const mods = Array.isArray(opts.modality) ? opts.modality : [opts.modality];
        if (mods.length > 0) qs.set('modality', mods.join(','));
      }
      const query = qs.toString();
      return requestJson<MediaFrontendCatalogResponse>(`/models${query ? `?${query}` : ''}`, {
        method: 'GET',
        signal: opts.signal,
      });
    },

    async listVoices(opts = {}) {
      const qs = new URLSearchParams();
      if (opts.model) qs.set('model', opts.model);
      const query = qs.toString();
      return requestJson<MediaFrontendVoicesResponse>(`/voices${query ? `?${query}` : ''}`, {
        method: 'GET',
        signal: opts.signal,
      });
    },

    async estimate(request, opts = {}) {
      return requestJson<MediaFrontendEstimateResponse>('/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: opts.signal,
      });
    },

    async uploadFile(file, opts = {}) {
      const isUint8 = file instanceof Uint8Array;
      const mimeType =
        opts.mimeType ??
        (!isUint8 && typeof (file as Blob).type === 'string' && (file as Blob).type
          ? (file as Blob).type
          : 'application/octet-stream');
      const filename =
        opts.filename ??
        (!isUint8 && typeof (file as File).name === 'string' && (file as File).name
          ? (file as File).name
          : undefined);
      const body: BodyInit = isUint8 ? new Blob([file as BlobPart], { type: mimeType }) : file;
      const headers: Record<string, string> = {
        'content-type': mimeType,
        ...(filename ? { 'x-media-filename': filename } : {}),
      };
      return requestJson<MediaFrontendUploadResponse>('/uploads', {
        method: 'POST',
        headers,
        body,
        signal: opts.signal,
      });
    },

    async submitTask(request, opts = {}) {
      return requestJson<MediaFrontendTaskSnapshot>('/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: opts.signal,
      });
    },

    async getTask(modality, taskId, opts = {}) {
      return requestJson<MediaFrontendTaskSnapshot>(
        `/tasks/${encodeURIComponent(modality)}/${encodeURIComponent(taskId)}`,
        {
          method: 'GET',
          signal: opts.signal,
        },
      );
    },

    async cancelTask(modality, taskId, opts = {}) {
      return requestJson<MediaFrontendCancelResponse>(
        `/tasks/${encodeURIComponent(modality)}/${encodeURIComponent(taskId)}`,
        {
          method: 'DELETE',
          signal: opts.signal,
        },
      );
    },

    async recoverDelivery(modality, taskId, opts = {}) {
      return requestJson<MediaFrontendTaskSnapshot>(
        `/tasks/${encodeURIComponent(modality)}/${encodeURIComponent(taskId)}/recover`,
        {
          method: 'POST',
          signal: opts.signal,
        },
      );
    },

    resolveContentUrl(contentUrl: string): string {
      if (/^https?:\/\//i.test(contentUrl)) return contentUrl;
      if (/^https?:\/\//i.test(endpoint)) {
        const origin = new URL(endpoint).origin;
        return contentUrl.startsWith('/') ? `${origin}${contentUrl}` : `${endpoint}/${contentUrl}`;
      }
      return contentUrl;
    },
  };
}
