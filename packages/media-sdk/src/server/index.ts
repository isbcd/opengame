/**
 * `@opendesignai/media-sdk/server` — Standard Web Fetch BFF handler paired with
 * `@opendesignai/media-sdk/browser` and `@opendesignai/media-sdk/react`.
 *
 * Mount on any Node.js, Cloudflare Workers, Next.js App Router, Hono, Express, or Fastify backend:
 *   - `GET    {base}/models`                         — Normalized model catalog (Schema-First)
 *   - `GET    {base}/voices`                         — Speech voice list
 *   - `POST   {base}/estimate`                       — Pre-flight credit estimation
 *   - `POST   {base}/uploads`                        — Streaming multipart or raw binary upload
 *   - `POST   {base}/tasks`                          — Validated, idempotent task submission (all 5 modalities)
 *   - `GET    {base}/tasks/:modality/:taskId`        — Single task status poll + single-flight host delivery hook
 *   - `DELETE {base}/tasks/:modality/:taskId`        — Cancel task remotely (when supported) + stop background watcher
 *   - `POST   {base}/tasks/:modality/:taskId/recover`— Explicit idempotent delivery recovery for succeeded tasks
 *   - `GET    {base}/tasks/:modality/:taskId/content`— Authenticated streaming artifact proxy (HTTP Range & TTL cached)
 *
 * Strictly runtime-agnostic (zero `node:*` imports). For raw `node:http` servers, wrap with
 * `toNodeMediaHandler()` from `@opendesignai/media-sdk/node`.
 */

import { validateModelParameters } from '../capabilities/normalize.ts';
import type { NormalizedMediaModel } from '../capabilities/types.ts';
import type { MediaClient } from '../client.ts';
import { MediaSdkError, SAFE_TASK_ID_PATTERN, isMediaSdkError } from '../errors.ts';
import { detectMediaType } from '../media-type.ts';
import {
  classifyMediaUiAction,
  normalizeBasePath,
  serializeMediaFrontendError,
  toMediaFrontendError,
  type MediaFrontendCancelResponse,
  type MediaFrontendCatalogResponse,
  type MediaFrontendError,
  type MediaFrontendEstimateRequest,
  type MediaFrontendOutputItem,
  type MediaFrontendReferenceInput,
  type MediaFrontendSubmitRequest,
  type MediaFrontendTaskSnapshot,
  type MediaFrontendTaskStatus,
  type MediaFrontendUploadResponse,
  type MediaFrontendVoicesResponse,
} from '../protocol/index.ts';
import type {
  AuthProvider,
  MediaAttribution,
  MediaModality,
  MediaRegistry,
  SpatialArtifact,
} from '../types.ts';

export * from '../protocol/index.ts';

export type MediaServerRequestContext = {
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly headers?: Record<string, string>;
  readonly attribution?: MediaAttribution;
  readonly userId?: string;
  readonly tenantId?: string;
};

export type MediaServerResolvedOutputSource = {
  readonly output: MediaFrontendOutputItem;
  readonly url: string;
  readonly authenticated: boolean;
};

export type MediaServerTaskSuccessHelpers = {
  /** Server-only resolved upstream download descriptors (never serialized to browser responses). */
  readonly sources: readonly MediaServerResolvedOutputSource[];
  /** Open a download stream for a succeeded output directly without a second `getTask` round-trip. */
  readonly openOutputStream: (
    outputOrIndex: MediaFrontendOutputItem | number,
    options?: { readonly range?: string; readonly signal?: AbortSignal },
  ) => ReturnType<MediaClient['openDownloadStream']>;
};

export type MediaServerHandlerOptions = {
  readonly client: MediaClient;
  /** URL mount prefix (default `'/api/media'`). */
  readonly basePath?: string;
  /** Resolve per-request auth/workspace/tenant context from the incoming HTTP request. */
  readonly resolveRequestContext?: (
    request: Request,
  ) => Promise<MediaServerRequestContext> | MediaServerRequestContext;
  /** Enforce tenant/user ownership before reading task state or streaming task artifacts. */
  readonly assertTaskAccess?: (
    ctx: MediaServerRequestContext,
    target: { readonly modality: MediaModality; readonly taskId: string },
    request: Request,
  ) => Promise<void> | void;
  /** Optional hook invoked right after AMR accepts a task (e.g. persist ownership & taskId in DB). */
  readonly onTaskSubmitted?: (
    ctx: MediaServerRequestContext,
    snapshot: MediaFrontendTaskSnapshot,
    payload: MediaFrontendSubmitRequest,
    request: Request,
  ) => Promise<void> | void;
  /**
   * Optional hook invoked when a task reaches `succeeded` (e.g. persist into Asset Library).
   * Deduplicated single-flight per tenant/task so concurrent browser tabs or repeated polls never
   * double-write. Receives server-only `helpers` (`sources` + `openOutputStream`) so hosts never
   * need a second `getTask` round-trip. Returned value is attached as `snapshot.delivered`. If this
   * hook throws, the response surfaces `delivery_failed` with `uiAction: 'recover_delivery'` while
   * preserving `taskId` and `outputs`.
   */
  readonly onTaskSucceeded?: (
    ctx: MediaServerRequestContext,
    snapshot: MediaFrontendTaskSnapshot,
    request: Request,
    helpers: MediaServerTaskSuccessHelpers,
  ) => Promise<unknown> | unknown;
  /**
   * Optional hook invoked on `DELETE {base}/tasks/:modality/:taskId` (e.g. mark cancelled in DB or
   * cancel non-image upstream workflows). Return `true` if remote cancellation was confirmed.
   */
  readonly onTaskCancelled?: (
    ctx: MediaServerRequestContext,
    target: { readonly modality: MediaModality; readonly taskId: string },
    request: Request,
  ) => Promise<boolean | void> | boolean | void;
  /**
   * Optional server-side background watcher for long-lived Node.js BFFs.
   * When enabled alongside `onTaskSucceeded`, tasks submitted via `POST /tasks` are automatically
   * watched in the background so `onTaskSucceeded` still fires even if the user closes their
   * browser tab before completion. Call `handler.close()` on graceful shutdown.
   * Default `false` (keeps Edge/Serverless handlers stateless).
   */
  readonly backgroundDelivery?:
    | boolean
    | {
        readonly pollIntervalMs?: number;
        readonly timeoutMs?: number;
        readonly maxConcurrentWatchers?: number;
        readonly onError?: (
          error: unknown,
          ctx: MediaServerRequestContext,
          target: { readonly modality: MediaModality; readonly taskId: string },
        ) => void;
      };
  /** Whether catalog listing fetches live public schema (default `true`). */
  readonly livePublicCatalog?: boolean;
  /** Registry override for model normalization (`false` disables built-in fallbacks). */
  readonly registry?: MediaRegistry | false;
  /** Max JSON body size in bytes (default 1 MiB). */
  readonly maxJsonBodyBytes?: number;
  /** Max upload body size in bytes (default 200 MiB). */
  readonly maxUploadBytes?: number;
  /**
   * Tenant-scoped TTL in milliseconds for caching resolved artifact download targets on
   * `GET /tasks/:modality/:taskId/content` so repeated image loads and HTTP Range video seeks do
   * not hammer upstream `getTask()`. Default `60_000` (60s); set `0` to disable.
   */
  readonly artifactCacheTtlMs?: number;
  /**
   * Tenant-scoped TTL in milliseconds for caching successful `onTaskSucceeded` delivery results
   * to prevent duplicate persistence across concurrent tabs/polls. Default `600_000` (10 min); set `0` to disable.
   */
  readonly deliveryCacheTtlMs?: number;
};

export type MediaServerHandler = ((request: Request) => Promise<Response>) & {
  readonly basePath: string;
  matches(requestOrUrl: Request | URL | string): boolean;
  /** Abort all active background delivery watchers and clear internal bounded caches. */
  close(): void;
};

const VALID_MODALITIES: ReadonlySet<string> = new Set(['image', 'video', 'audio', '3d', 'world']);
const DEFAULT_MAX_JSON_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const DEFAULT_ARTIFACT_CACHE_TTL_MS = 60_000;
const DEFAULT_DELIVERY_CACHE_TTL_MS = 10 * 60_000;
const MAX_SERVER_CACHE_ENTRIES = 512;

type CachedArtifactTarget = {
  readonly targetUrl: string;
  readonly authenticateUpstream: boolean;
  readonly expiresAt: number;
};

type CachedDeliveryEntry = {
  readonly value: unknown;
  readonly expiresAt: number;
};

function setBoundedLru<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getBoundedLru<V extends { readonly expiresAt: number }>(map: Map<string, V>, key: string): V | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return undefined;
  }
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function tenantCachePrefix(ctx: MediaServerRequestContext): string {
  return `${ctx.scopeKey ?? ''}|${ctx.workspaceId ?? ''}|${ctx.tenantId ?? ''}|${ctx.userId ?? ''}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (timer && typeof timer === 'object' && 'unref' in timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    unrefTimer(timer);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function errorResponse(error: unknown): Response {
  const { status, body } = serializeMediaFrontendError(error);
  const headers: Record<string, string> = {};
  if (body.error.retryAfterMs !== undefined && body.error.retryAfterMs > 0) {
    headers['retry-after'] = String(Math.ceil(body.error.retryAfterMs / 1000));
  }
  return jsonResponse(body, status, headers);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTaskStatus(rawStatus: string | undefined): MediaFrontendTaskStatus {
  const s = (rawStatus ?? '').trim().toLowerCase();
  if (s === 'succeeded' || s === 'completed' || s === 'done') return 'succeeded';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'failed' || s === 'error' || s === 'expired') {
    return 'failed';
  }
  if (s === 'queued' || s === 'pending' || s === 'submitted') return 'queued';
  return 'running';
}

function buildFrontendTaskError(
  rawError: { readonly code?: string; readonly message?: string; readonly retryable?: boolean } | undefined,
  taskId: string,
): MediaFrontendError | undefined {
  if (!rawError) return undefined;
  const code = rawError.code?.trim() || 'task_failed';
  const message = rawError.message?.trim() || 'Media generation task failed';
  const retryable = rawError.retryable === true;
  const err = new MediaSdkError(message, {
    code,
    source: 'provider',
    retryable,
    remoteTerminal: true,
    taskId,
  });
  return toMediaFrontendError(err);
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new MediaSdkError(`Request body exceeds ${maxBytes} bytes limit`, {
        code: 'payload_too_large',
        source: 'local',
        status: 413,
      });
    }
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MediaSdkError(`Request body exceeds ${maxBytes} bytes limit`, {
          code: 'payload_too_large',
          source: 'local',
          status: 413,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readJsonBody<T>(request: Request, maxBytes: number): Promise<T> {
  const bytes = await readBoundedBytes(request, maxBytes);
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) {
    throw new MediaSdkError('Request body must be a non-empty JSON object', {
      code: 'invalid_request',
      source: 'local',
      status: 400,
    });
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new MediaSdkError('Request body contains invalid JSON', {
      code: 'invalid_request',
      source: 'local',
      status: 400,
    });
  }
}

function makeContentUrl(
  basePath: string,
  modality: MediaModality,
  taskId: string,
  query?: Record<string, string>,
): string {
  const base = `${basePath}/tasks/${encodeURIComponent(modality)}/${encodeURIComponent(taskId)}/content`;
  if (!query || Object.keys(query).length === 0) return base;
  const qs = new URLSearchParams(query).toString();
  return `${base}?${qs}`;
}

function buildSpatialOutputs(
  basePath: string,
  modality: '3d' | 'world',
  taskId: string,
  artifacts: readonly SpatialArtifact[],
): MediaFrontendOutputItem[] {
  return artifacts.map((art, index) => ({
    index,
    kind: modality,
    artifactKey: art.name,
    ...(art.mime_type ? { mimeType: art.mime_type } : {}),
    filename: art.name,
    contentUrl: makeContentUrl(basePath, modality, taskId, { artifact: art.name }),
  }));
}

function parseRelativePath(urlString: string, basePath: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(urlString, 'http://localhost').pathname;
  } catch {
    return null;
  }
  if (!basePath) return pathname || '/';
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) {
    return pathname.slice(basePath.length);
  }
  return null;
}

function requestControlsFromContext(ctx: MediaServerRequestContext, signal?: AbortSignal) {
  return {
    ...(signal ? { signal } : {}),
    ...(ctx.auth !== undefined ? { auth: ctx.auth } : {}),
    ...(ctx.workspaceId !== undefined ? { workspaceId: ctx.workspaceId } : {}),
    ...(ctx.scopeKey !== undefined ? { scopeKey: ctx.scopeKey } : {}),
    ...(ctx.headers ? { headers: ctx.headers } : {}),
    ...(ctx.attribution ? { attribution: ctx.attribution } : {}),
  };
}

function validateReferences(refs: readonly MediaFrontendReferenceInput[] | undefined): readonly MediaFrontendReferenceInput[] {
  if (!refs || refs.length === 0) return [];
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i];
    if (!ref || typeof ref.assetId !== 'string' || !SAFE_TASK_ID_PATTERN.test(ref.assetId.trim())) {
      throw new MediaSdkError(`Invalid reference assetId at index ${i}`, {
        code: 'invalid_request',
        source: 'local',
        status: 400,
        invalidParam: 'references',
      });
    }
  }
  return refs;
}

export function createMediaServerHandler(options: MediaServerHandlerOptions): MediaServerHandler {
  const { client } = options;
  const basePath = normalizeBasePath(options.basePath ?? '/api/media');
  const maxJsonBodyBytes = options.maxJsonBodyBytes ?? DEFAULT_MAX_JSON_BYTES;
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const livePublicCatalog = options.livePublicCatalog ?? true;
  const artifactCacheTtlMs = Math.max(0, options.artifactCacheTtlMs ?? DEFAULT_ARTIFACT_CACHE_TTL_MS);
  const deliveryCacheTtlMs = Math.max(0, options.deliveryCacheTtlMs ?? DEFAULT_DELIVERY_CACHE_TTL_MS);

  const bgConfig =
    options.backgroundDelivery === true
      ? { pollIntervalMs: 2_000, timeoutMs: 15 * 60_000, maxConcurrentWatchers: 256 }
      : options.backgroundDelivery && typeof options.backgroundDelivery === 'object'
        ? {
            pollIntervalMs: Math.max(50, options.backgroundDelivery.pollIntervalMs ?? 2_000),
            timeoutMs: Math.max(500, options.backgroundDelivery.timeoutMs ?? 15 * 60_000),
            maxConcurrentWatchers: Math.max(1, options.backgroundDelivery.maxConcurrentWatchers ?? 256),
            onError: options.backgroundDelivery.onError,
          }
        : null;

  const artifactTargetCache = new Map<string, CachedArtifactTarget>();
  const deliveredCache = new Map<string, CachedDeliveryEntry>();
  const deliveryInFlight = new Map<string, Promise<unknown>>();
  const activeWatchers = new Map<string, AbortController>();
  let closed = false;

  const artifactKey = (ctx: MediaServerRequestContext, modality: MediaModality, taskId: string, variant: string): string =>
    `${tenantCachePrefix(ctx)}:${modality}:${taskId}:${variant}`;

  const deliveryKey = (ctx: MediaServerRequestContext, modality: MediaModality, taskId: string): string =>
    `${tenantCachePrefix(ctx)}:${modality}:${taskId}`;

  const evictTaskArtifactCache = (ctx: MediaServerRequestContext, modality: MediaModality, taskId: string): void => {
    const prefix = `${tenantCachePrefix(ctx)}:${modality}:${taskId}:`;
    for (const key of artifactTargetCache.keys()) {
      if (key.startsWith(prefix)) artifactTargetCache.delete(key);
    }
  };

  const cacheArtifactTarget = (
    ctx: MediaServerRequestContext,
    modality: MediaModality,
    taskId: string,
    variant: string,
    targetUrl: string,
    authenticateUpstream: boolean,
  ): void => {
    if (artifactCacheTtlMs <= 0) return;
    setBoundedLru(
      artifactTargetCache,
      artifactKey(ctx, modality, taskId, variant),
      { targetUrl, authenticateUpstream, expiresAt: Date.now() + artifactCacheTtlMs },
      MAX_SERVER_CACHE_ENTRIES,
    );
  };

  const buildSuccessHelpers = (
    taskId: string,
    resolvedSources: readonly MediaServerResolvedOutputSource[],
    controls: ReturnType<typeof requestControlsFromContext>,
  ): MediaServerTaskSuccessHelpers => ({
    sources: resolvedSources,
    openOutputStream: (outputOrIndex, streamOpts) => {
      const idx = typeof outputOrIndex === 'number' ? outputOrIndex : outputOrIndex.index;
      const found = resolvedSources.find(s => s.output.index === idx);
      if (!found) {
        throw new MediaSdkError(`Output index ${String(idx)} has no downloadable source`, {
          code: 'not_found',
          source: 'delivery',
          status: 404,
          taskId,
        });
      }
      return client.openDownloadStream(found.url, {
        ...controls,
        authenticated: found.authenticated,
        ...(streamOpts?.range ? { range: streamOpts.range } : {}),
        ...(streamOpts?.signal ? { signal: streamOpts.signal } : {}),
      });
    },
  });

  const deliverOnce = async (
    ctx: MediaServerRequestContext,
    snapshot: MediaFrontendTaskSnapshot,
    request: Request,
    helpers: MediaServerTaskSuccessHelpers,
    opts: { readonly force?: boolean } = {},
  ): Promise<unknown> => {
    if (!options.onTaskSucceeded) return undefined;
    const key = deliveryKey(ctx, snapshot.modality, snapshot.taskId);
    if (!opts.force && deliveryCacheTtlMs > 0) {
      const cached = getBoundedLru(deliveredCache, key);
      if (cached) return cached.value;
    }
    // Always honor in-flight single-flight lock even when `force: true` so concurrent POST /recover
    // never races with an already-running onTaskSucceeded write for the same (tenant, modality, taskId).
    const pending = deliveryInFlight.get(key);
    if (pending) return await pending;
    const run = Promise.resolve()
      .then(() => options.onTaskSucceeded!(ctx, snapshot, request, helpers))
      .then(result => {
        if (deliveryCacheTtlMs > 0) {
          setBoundedLru(
            deliveredCache,
            key,
            { value: result, expiresAt: Date.now() + deliveryCacheTtlMs },
            MAX_SERVER_CACHE_ENTRIES,
          );
        }
        return result;
      })
      .finally(() => {
        if (deliveryInFlight.get(key) === run) {
          deliveryInFlight.delete(key);
        }
      });
    deliveryInFlight.set(key, run);
    return await run;
  };

  const resolveCtx = async (request: Request): Promise<MediaServerRequestContext> => {
    if (!options.resolveRequestContext) return {};
    return (await options.resolveRequestContext(request)) ?? {};
  };

  const handleModels = async (request: Request, url: URL): Promise<Response> => {
    const ctx = await resolveCtx(request);
    const controls = requestControlsFromContext(ctx, request.signal);
    const rawModality = url.searchParams.get('modality')?.trim();
    const modalityFilter = rawModality
      ? rawModality
          .split(',')
          .map(s => s.trim())
          .filter((s): s is MediaModality => VALID_MODALITIES.has(s))
      : undefined;
    if (rawModality && (!modalityFilter || modalityFilter.length === 0)) {
      throw new MediaSdkError(`Unsupported modality filter: ${rawModality}`, {
        code: 'invalid_request',
        source: 'local',
        status: 400,
        invalidParam: 'modality',
      });
    }

    const allModels = await client.models.listNormalized({
      ...controls,
      livePublicCatalog,
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
    });

    const filtered = modalityFilter?.length
      ? allModels.filter(m => modalityFilter.includes(m.modality))
      : allModels;

    const status: MediaFrontendCatalogResponse['status'] =
      allModels.length === 0
        ? 'no_entitlement'
        : filtered.length === 0
          ? 'filter_empty'
          : 'ok';

    const payload: MediaFrontendCatalogResponse = {
      models: filtered,
      status,
      fetchedAt: new Date().toISOString(),
    };
    return jsonResponse(payload, 200);
  };

  const handleVoices = async (request: Request, url: URL): Promise<Response> => {
    const ctx = await resolveCtx(request);
    const controls = requestControlsFromContext(ctx, request.signal);
    const modelId = url.searchParams.get('model')?.trim() || undefined;
    if (modelId) {
      const described = await client.models.describe(modelId, {
        ...controls,
        livePublicCatalog,
        allowSnapshotFallback: true,
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
      });
      const payload: MediaFrontendVoicesResponse = {
        voices: described?.audio?.voices ?? [],
        model: modelId,
      };
      return jsonResponse(payload, 200);
    }
    const audioModels = await client.models.listNormalized({
      ...controls,
      modality: 'audio',
      livePublicCatalog,
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
    });
    const seen = new Set<string>();
    const voices = [];
    for (const m of audioModels) {
      for (const v of m.audio?.voices ?? []) {
        if (seen.has(v.value)) continue;
        seen.add(v.value);
        voices.push(v);
      }
    }
    const payload: MediaFrontendVoicesResponse = { voices };
    return jsonResponse(payload, 200);
  };

  const handleEstimate = async (request: Request): Promise<Response> => {
    const ctx = await resolveCtx(request);
    const controls = requestControlsFromContext(ctx, request.signal);
    const body = await readJsonBody<MediaFrontendEstimateRequest>(request, maxJsonBodyBytes);
    if (!isPlainRecord(body) || typeof body.model !== 'string' || !body.model.trim()) {
      throw new MediaSdkError('Estimate request requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        status: 400,
        invalidParam: 'model',
      });
    }
    const estimate = await client.pricing.estimate({
      ...controls,
      model: body.model.trim(),
      ...(body.operation !== undefined ? { operation: body.operation } : {}),
      ...(body.taskOperation !== undefined ? { taskOperation: body.taskOperation } : {}),
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
      ...(body.size !== undefined ? { size: body.size } : {}),
      ...(body.resolution !== undefined ? { resolution: body.resolution } : {}),
      ...(body.ratio !== undefined ? { ratio: body.ratio } : {}),
      ...(body.duration !== undefined ? { duration: body.duration } : {}),
      ...(body.inputImages !== undefined ? { inputImages: body.inputImages } : {}),
      ...(body.hasVideoInput !== undefined ? { hasVideoInput: body.hasVideoInput } : {}),
      ...(body.audio !== undefined ? { audio: body.audio } : {}),
      ...(body.quality !== undefined ? { quality: body.quality } : {}),
      ...(body.webSearch !== undefined ? { webSearch: body.webSearch } : {}),
      ...(body.highThinking !== undefined ? { highThinking: body.highThinking } : {}),
      ...(body.inputCharacters !== undefined ? { inputCharacters: body.inputCharacters } : {}),
      ...(body.audioDurationMillis !== undefined ? { audioDurationMillis: body.audioDurationMillis } : {}),
    });
    return jsonResponse(estimate, 200);
  };

  const handleUpload = async (request: Request): Promise<Response> => {
    const ctx = await resolveCtx(request);
    const controls = requestControlsFromContext(ctx, request.signal);
    const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

    if (contentType.includes('multipart/form-data')) {
      const contentLength = Number(request.headers.get('content-length') ?? '0');
      if (Number.isFinite(contentLength) && contentLength > maxUploadBytes + 1024 * 1024) {
        throw new MediaSdkError(`Upload exceeds ${maxUploadBytes} bytes limit`, {
          code: 'payload_too_large',
          source: 'local',
          status: 413,
        });
      }
      const form = await request.formData();
      const entry = form.get('file') ?? form.get('asset') ?? [...form.values()].find(v => typeof v !== 'string');
      if (!entry || typeof entry === 'string') {
        throw new MediaSdkError('Multipart upload requires a file field', {
          code: 'invalid_request',
          source: 'local',
          status: 400,
          invalidParam: 'file',
        });
      }
      if (entry.size <= 0) {
        throw new MediaSdkError('Uploaded file cannot be empty', {
          code: 'invalid_request',
          source: 'local',
          status: 400,
          invalidParam: 'file',
        });
      }
      if (entry.size > maxUploadBytes) {
        throw new MediaSdkError(`Uploaded file exceeds ${maxUploadBytes} bytes limit`, {
          code: 'payload_too_large',
          source: 'local',
          status: 413,
        });
      }
      const filename = typeof (entry as File).name === 'string' && (entry as File).name ? (entry as File).name : undefined;
      const mimeType = entry.type?.trim() || undefined;
      let uploaded;
      if (mimeType) {
        uploaded = await client.uploads.upload(
          {
            stream: entry.stream() as ReadableStream<Uint8Array>,
            byteLength: entry.size,
            mimeType,
            ...(filename ? { filename } : {}),
          },
          controls,
        );
      } else {
        const bytes = new Uint8Array(await entry.arrayBuffer());
        const detected = detectMediaType(bytes);
        uploaded = await client.uploads.upload(
          {
            bytes,
            mimeType: detected?.mimeType ?? 'application/octet-stream',
            ...(filename ? { filename } : {}),
          },
          controls,
        );
      }
      const resBody: MediaFrontendUploadResponse = {
        assetId: uploaded.assetId,
        mimeType: uploaded.mimeType,
        bytes: uploaded.bytes,
        ...(filename ? { filename } : {}),
      };
      return jsonResponse(resBody, 201);
    }

    // Raw binary upload (streams directly when Content-Length + MIME are known)
    const rawMime = contentType.split(';')[0]?.trim() || '';
    const filename = request.headers.get('x-media-filename')?.trim() || undefined;
    const declaredLen = Number(request.headers.get('content-length') ?? '');
    let uploaded;
    if (
      request.body &&
      rawMime &&
      rawMime !== 'application/octet-stream' &&
      Number.isInteger(declaredLen) &&
      declaredLen > 0
    ) {
      if (declaredLen > maxUploadBytes) {
        throw new MediaSdkError(`Uploaded file exceeds ${maxUploadBytes} bytes limit`, {
          code: 'payload_too_large',
          source: 'local',
          status: 413,
        });
      }
      uploaded = await client.uploads.upload(
        {
          stream: request.body,
          byteLength: declaredLen,
          mimeType: rawMime,
          ...(filename ? { filename } : {}),
        },
        controls,
      );
    } else {
      const bytes = await readBoundedBytes(request, maxUploadBytes);
      if (bytes.byteLength === 0) {
        throw new MediaSdkError('Uploaded file cannot be empty', {
          code: 'invalid_request',
          source: 'local',
          status: 400,
          invalidParam: 'file',
        });
      }
      const detected = detectMediaType(bytes);
      uploaded = await client.uploads.upload(
        {
          bytes,
          mimeType:
            rawMime && rawMime !== 'application/octet-stream'
              ? rawMime
              : (detected?.mimeType ?? 'application/octet-stream'),
          ...(filename ? { filename } : {}),
        },
        controls,
      );
    }

    const resBody: MediaFrontendUploadResponse = {
      assetId: uploaded.assetId,
      mimeType: uploaded.mimeType,
      bytes: uploaded.bytes,
      ...(filename ? { filename } : {}),
    };
    return jsonResponse(resBody, 201);
  };

  const handleSubmitTask = async (request: Request): Promise<Response> => {
    const ctx = await resolveCtx(request);
    const controls = requestControlsFromContext(ctx, request.signal);
    const body = await readJsonBody<MediaFrontendSubmitRequest>(request, maxJsonBodyBytes);
    if (!isPlainRecord(body)) {
      throw new MediaSdkError('Task payload must be a JSON object', {
        code: 'invalid_request',
        source: 'local',
        status: 400,
      });
    }
    const modality = typeof body.modality === 'string' ? (body.modality.trim() as MediaModality) : ('' as MediaModality);
    if (!VALID_MODALITIES.has(modality)) {
      throw new MediaSdkError(`Unsupported modality: ${String(body.modality ?? '')}`, {
        code: 'invalid_request',
        source: 'local',
        status: 400,
        invalidParam: 'modality',
      });
    }
    const modelId = typeof body.model === 'string' ? body.model.trim() : '';
    if (!modelId) {
      throw new MediaSdkError('Task payload requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        status: 400,
        invalidParam: 'model',
      });
    }

    const refs = validateReferences(body.references);
    const rawParams = isPlainRecord(body.parameters) ? { ...body.parameters } : {};
    const isImageEdit = modality === 'image' && (refs.length > 0 || Boolean(body.maskAssetId));

    // Schema-First validation & normalization before hitting AMR
    let normalizedModel: NormalizedMediaModel | undefined;
    try {
      normalizedModel = await client.models.describe(modelId, {
        ...controls,
        livePublicCatalog,
        allowSnapshotFallback: true,
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
      });
    } catch {
      // If catalog lookup fails transiently, continue and let AMR validate authoritatively.
    }

    let preparedParams: Record<string, unknown> = rawParams;
    let packedOutput: { readonly aspect_ratio?: string; readonly resolution?: string } | undefined;
    if (normalizedModel) {
      const checked = validateModelParameters(normalizedModel, rawParams, {
        mode: isImageEdit ? 'edit' : 'generate',
        operation: body.operation,
        convertMusicDurationToMs: true,
        packImageOutput: true,
        registry: options.registry,
        topLevel: {
          ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
          ...(refs.length > 0 ? { image_asset_ids: refs.map(r => r.assetId) } : {}),
        },
        checkTopLevel: modality === '3d' || modality === 'world',
      });
      if (!checked.ok) {
        const first = checked.issues[0];
        throw new MediaSdkError(first?.message ?? 'Invalid model parameters', {
          code: 'invalid_request',
          source: 'local',
          status: 400,
          invalidParam: first?.key,
          invalidReason: first?.code,
          issues: checked.issues.map(issue => ({ path: issue.key, message: issue.message })),
        });
      }
      preparedParams = { ...checked.prepared.parameters };
      packedOutput = checked.prepared.output;
    }

    const submitControls = {
      ...controls,
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
    };

    let receipt: { readonly taskId: string; readonly status: string; readonly idempotencyKey?: string; readonly requestId?: string };

    if (modality === 'image') {
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        throw new MediaSdkError('Image generation requires a non-empty prompt', {
          code: 'invalid_request',
          source: 'local',
          status: 400,
          invalidParam: 'prompt',
        });
      }
      const {
        aspect_ratio: aspectRatio,
        resolution,
        size,
        quality,
        n,
        background,
        output_format: outputFormat,
        output,
        ...restParams
      } = preparedParams;
      const rawOutput = isPlainRecord(output) ? output : packedOutput;
      const resolvedOutput =
        rawOutput &&
        typeof rawOutput.aspect_ratio === 'string' &&
        typeof rawOutput.resolution === 'string'
          ? { aspect_ratio: rawOutput.aspect_ratio, resolution: rawOutput.resolution }
          : undefined;
      const extraImageParams: Record<string, unknown> = {
        ...restParams,
        ...(typeof n === 'number' ? { n } : {}),
        ...(typeof background === 'string' ? { background } : {}),
        ...(typeof outputFormat === 'string' ? { output_format: outputFormat } : {}),
      };
      const common = {
        ...submitControls,
        model: modelId,
        prompt,
        ...(typeof aspectRatio === 'string' ? { aspectRatio } : {}),
        ...(typeof resolution === 'string' ? { resolution } : {}),
        ...(resolvedOutput ? { output: resolvedOutput } : {}),
        ...(typeof size === 'string' ? { size } : {}),
        ...(typeof quality === 'string' ? { quality } : {}),
        ...(Object.keys(extraImageParams).length > 0 ? { parameters: extraImageParams } : {}),
      };
      if (isImageEdit) {
        receipt = await client.images.submitEdit({
          ...common,
          images: refs.map(r => ({ assetId: r.assetId })),
          ...(body.maskAssetId ? { mask: { assetId: body.maskAssetId } } : {}),
        });
      } else {
        receipt = await client.images.submit(common);
      }
    } else if (modality === 'video') {
      const imageRefs = refs
        .filter(r => !r.kind || r.kind === 'image')
        .map(r => ({ input: { assetId: r.assetId }, ...(r.role ? { role: r.role } : {}) }));
      const videoRefs = refs.filter(r => r.kind === 'video').map(r => ({ assetId: r.assetId }));
      const audioRefs = refs.filter(r => r.kind === 'audio').map(r => ({ assetId: r.assetId }));
      const {
        ratio,
        duration,
        resolution,
        generate_audio: generateAudio,
        watermark,
        output_format: outputFormat,
        return_last_frame: returnLastFrame,
        omni_reference_task_type: omniReferenceTaskType,
        ...restParams
      } = preparedParams;
      receipt = await client.videos.submit({
        ...submitControls,
        model: modelId,
        ...(typeof body.prompt === 'string' && body.prompt.trim() ? { prompt: body.prompt.trim() } : {}),
        ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
        ...(videoRefs.length > 0 ? { videos: videoRefs } : {}),
        ...(audioRefs.length > 0 ? { audios: audioRefs } : {}),
        ...(typeof ratio === 'string' ? { ratio } : {}),
        ...(typeof duration === 'number' ? { duration } : {}),
        ...(typeof resolution === 'string' ? { resolution } : {}),
        ...(typeof generateAudio === 'boolean' ? { generateAudio } : {}),
        ...(typeof watermark === 'boolean' ? { watermark } : {}),
        ...(typeof outputFormat === 'string' ? { outputFormat } : {}),
        ...(typeof returnLastFrame === 'boolean' ? { returnLastFrame } : {}),
        ...(typeof omniReferenceTaskType === 'string'
          ? { omniReferenceTaskType: omniReferenceTaskType as 'auto' | 'reference' | 'edit' | 'extend' }
          : {}),
        ...(Object.keys(restParams).length > 0 ? { parameters: restParams } : {}),
      });
    } else if (modality === 'audio') {
      const audioKind = body.audioKind ?? normalizedModel?.audio?.audioKind ?? 'speech';
      if (audioKind === 'speech') {
        const text = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const voice =
          typeof body.voice === 'string' && body.voice.trim()
            ? body.voice.trim()
            : typeof preparedParams.voice === 'string'
              ? preparedParams.voice.trim()
              : '';
        if (!text) {
          throw new MediaSdkError('Speech generation requires non-empty prompt text', {
            code: 'invalid_request',
            source: 'local',
            status: 400,
            invalidParam: 'prompt',
          });
        }
        if (!voice) {
          throw new MediaSdkError('Speech generation requires a non-empty voice', {
            code: 'invalid_request',
            source: 'local',
            status: 400,
            invalidParam: 'voice',
          });
        }
        const { voice: _v, text: _t, ...restParams } = preparedParams;
        receipt = await client.audio.submitSpeech({
          ...submitControls,
          model: modelId,
          voice,
          text,
          ...(Object.keys(restParams).length > 0 ? { parameters: restParams } : {}),
        });
      } else if (audioKind === 'music') {
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          throw new MediaSdkError('Music generation requires a non-empty prompt', {
            code: 'invalid_request',
            source: 'local',
            status: 400,
            invalidParam: 'prompt',
          });
        }
        const usesSecondsWire = normalizedModel?.audio?.durationBounds?.unit === 'seconds';
        const {
          music_length_ms: musicLengthMs,
          duration,
          prompt: _p,
          ...restParams
        } = preparedParams;
        receipt = await client.audio.submitMusic({
          ...submitControls,
          model: modelId,
          prompt,
          ...(usesSecondsWire
            ? {
                durationWireKey: 'duration' as const,
                ...(typeof duration === 'number'
                  ? { durationSeconds: duration }
                  : typeof musicLengthMs === 'number'
                    ? { durationSeconds: Math.round(musicLengthMs / 1000) }
                    : {}),
              }
            : {
                ...(typeof musicLengthMs === 'number'
                  ? { musicLengthMs }
                  : typeof duration === 'number'
                    ? { durationSeconds: duration }
                    : {}),
              }),
          ...(Object.keys(restParams).length > 0 ? { parameters: restParams } : {}),
        });
      } else {
        const text = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!text) {
          throw new MediaSdkError('Sound effects generation requires a non-empty prompt', {
            code: 'invalid_request',
            source: 'local',
            status: 400,
            invalidParam: 'prompt',
          });
        }
        const {
          duration_seconds: durationSeconds,
          loop,
          prompt_influence: promptInfluence,
          text: _t,
          ...restParams
        } = preparedParams;
        receipt = await client.audio.submitSoundEffects({
          ...submitControls,
          model: modelId,
          text,
          ...(typeof durationSeconds === 'number' ? { durationSeconds } : {}),
          ...(typeof loop === 'boolean' ? { loop } : {}),
          ...(typeof promptInfluence === 'number' ? { promptInfluence } : {}),
          ...(Object.keys(restParams).length > 0 ? { parameters: restParams } : {}),
        });
      }
    } else {
      const spatial = modality === '3d' ? client.threeD : client.worlds;
      const operation =
        typeof body.operation === 'string' && body.operation.trim()
          ? body.operation.trim()
          : refs.length > 0
            ? 'image_to_model'
            : 'text_to_model';
      receipt = await spatial.submit({
        ...submitControls,
        model: modelId,
        operation,
        ...(typeof body.prompt === 'string' && body.prompt.trim() ? { prompt: body.prompt.trim() } : {}),
        ...(refs.length > 0 ? { images: refs.map(r => ({ assetId: r.assetId })) } : {}),
        ...(Object.keys(preparedParams).length > 0 ? { parameters: preparedParams } : {}),
      });
    }

    const snapshot: MediaFrontendTaskSnapshot = {
      taskId: receipt.taskId,
      modality,
      model: modelId,
      status: normalizeTaskStatus(receipt.status),
      rawStatus: receipt.status,
      ...(receipt.idempotencyKey ? { idempotencyKey: receipt.idempotencyKey } : {}),
      ...(receipt.requestId ? { requestId: receipt.requestId } : {}),
      outputs: [],
    };

    if (options.onTaskSubmitted) {
      await options.onTaskSubmitted(ctx, snapshot, body, request);
    }

    if (bgConfig && options.onTaskSucceeded && snapshot.status !== 'succeeded' && snapshot.status !== 'failed') {
      startBackgroundWatcher(ctx, modality, snapshot.taskId);
    }

    return jsonResponse(snapshot, 202);
  };

  const resolveSpatialArtifactTarget = (
    modality: '3d' | 'world',
    taskId: string,
    artifact: SpatialArtifact,
  ): { readonly targetUrl: string; readonly authenticateUpstream: boolean } => {
    const mediaApiBase = client.config.mediaApiBase;
    const routeBase = modality === '3d' ? '3d' : 'world';
    if (artifact.content_path) {
      const cleanPath = artifact.content_path.startsWith('/') ? artifact.content_path : `/${artifact.content_path}`;
      if (
        mediaApiBase.endsWith('/api/v1/media') &&
        (cleanPath === '/api/v1/media' || cleanPath.startsWith('/api/v1/media/'))
      ) {
        return {
          targetUrl: `${mediaApiBase}${cleanPath.slice('/api/v1/media'.length)}`,
          authenticateUpstream: true,
        };
      }
      if (/^https?:\/\//i.test(artifact.content_path)) {
        return {
          targetUrl: artifact.content_path,
          authenticateUpstream: artifact.content_path.startsWith(`${mediaApiBase}/`),
        };
      }
      return {
        targetUrl: `${mediaApiBase}${cleanPath}`,
        authenticateUpstream: true,
      };
    }
    return {
      targetUrl: `${mediaApiBase}/${routeBase}/tasks/${encodeURIComponent(taskId)}/content?artifact=${encodeURIComponent(artifact.name)}`,
      authenticateUpstream: true,
    };
  };

  const fetchTaskSnapshot = async (
    ctx: MediaServerRequestContext,
    modality: MediaModality,
    taskId: string,
    controls: ReturnType<typeof requestControlsFromContext>,
  ): Promise<{
    readonly snapshot: MediaFrontendTaskSnapshot;
    readonly resolvedSources: readonly MediaServerResolvedOutputSource[];
  }> => {
    const mediaApiBase = client.config.mediaApiBase;
    const resolvedSources: MediaServerResolvedOutputSource[] = [];

    if (modality === 'image') {
      const state = await client.images.getTask(taskId, controls);
      const status = normalizeTaskStatus(state.status);
      const outputs: MediaFrontendOutputItem[] =
        status === 'succeeded'
          ? state.assets.map((asset, index) => {
              const item: MediaFrontendOutputItem = {
                index,
                kind: 'image',
                ...(asset.asset_id ? { assetId: asset.asset_id } : {}),
                ...(asset.mime_type ? { mimeType: asset.mime_type } : {}),
                contentUrl: makeContentUrl(basePath, 'image', state.taskId, { index: String(index) }),
              };
              if (asset.url) {
                const authenticated = asset.url.startsWith(`${mediaApiBase}/`);
                cacheArtifactTarget(ctx, 'image', state.taskId, `index:${index}`, asset.url, authenticated);
                resolvedSources.push({ output: item, url: asset.url, authenticated });
              } else if (asset.asset_id) {
                const url = `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`;
                cacheArtifactTarget(ctx, 'image', state.taskId, `index:${index}`, url, true);
                resolvedSources.push({ output: item, url, authenticated: true });
              }
              return item;
            })
          : [];
      return {
        snapshot: {
          taskId: state.taskId,
          modality: 'image',
          model: state.model,
          status,
          rawStatus: state.status,
          ...(state.requestId ? { requestId: state.requestId } : {}),
          outputs,
          ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
        },
        resolvedSources,
      };
    }

    if (modality === 'video') {
      const state = await client.videos.getTask(taskId, controls);
      const status = normalizeTaskStatus(state.status);
      const hasLastFrame = Boolean(
        isPlainRecord(state.raw) &&
          (state.raw.last_frame_url || state.raw.last_frame_asset_id || state.raw.has_last_frame),
      );
      const outputs: MediaFrontendOutputItem[] =
        status === 'succeeded'
          ? [
              {
                index: 0,
                kind: 'video',
                mimeType: 'video/mp4',
                contentUrl: makeContentUrl(basePath, 'video', state.taskId),
                ...(hasLastFrame
                  ? { lastFrameUrl: makeContentUrl(basePath, 'video', state.taskId, { lastFrame: '1' }) }
                  : {}),
              },
            ]
          : [];
      if (outputs[0]) {
        resolvedSources.push({
          output: outputs[0],
          url: `${mediaApiBase}/videos/tasks/${encodeURIComponent(state.taskId)}/content`,
          authenticated: true,
        });
      }
      return {
        snapshot: {
          taskId: state.taskId,
          modality: 'video',
          model: state.model ?? '',
          status,
          rawStatus: state.status,
          outputs,
          ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
        },
        resolvedSources,
      };
    }

    if (modality === 'audio') {
      const state = await client.audio.getTask(taskId, controls);
      const status = normalizeTaskStatus(state.status);
      const outputs: MediaFrontendOutputItem[] =
        status === 'succeeded'
          ? state.assets.map((asset, index) => {
              const item: MediaFrontendOutputItem = {
                index,
                kind: 'audio',
                ...(asset.asset_id ? { assetId: asset.asset_id } : {}),
                ...(asset.mime_type ? { mimeType: asset.mime_type } : {}),
                contentUrl: makeContentUrl(basePath, 'audio', state.taskId, { index: String(index) }),
              };
              if (asset.url) {
                const authenticated = asset.url.startsWith(`${mediaApiBase}/`);
                cacheArtifactTarget(ctx, 'audio', state.taskId, `index:${index}`, asset.url, authenticated);
                resolvedSources.push({ output: item, url: asset.url, authenticated });
              } else if (asset.asset_id) {
                const url = `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`;
                cacheArtifactTarget(ctx, 'audio', state.taskId, `index:${index}`, url, true);
                resolvedSources.push({ output: item, url, authenticated: true });
              }
              return item;
            })
          : [];
      return {
        snapshot: {
          taskId: state.taskId,
          modality: 'audio',
          model: state.model,
          status,
          rawStatus: state.status,
          ...(state.requestId ? { requestId: state.requestId } : {}),
          outputs,
          ...(state.result ? { result: state.result } : {}),
          ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
        },
        resolvedSources,
      };
    }

    const spatial = modality === '3d' ? client.threeD : client.worlds;
    const state = await spatial.getTask(taskId, controls);
    const status = normalizeTaskStatus(state.status);
    const outputs =
      status === 'succeeded' ? buildSpatialOutputs(basePath, modality, state.taskId, state.artifacts) : [];
    if (status === 'succeeded') {
      for (let i = 0; i < state.artifacts.length; i += 1) {
        const art = state.artifacts[i]!;
        const resolved = resolveSpatialArtifactTarget(modality, state.taskId, art);
        cacheArtifactTarget(ctx, modality, state.taskId, `artifact:${art.name}`, resolved.targetUrl, resolved.authenticateUpstream);
        if (i === 0) {
          cacheArtifactTarget(ctx, modality, state.taskId, 'artifact:__default__', resolved.targetUrl, resolved.authenticateUpstream);
        }
        const outItem = outputs[i];
        if (outItem) {
          resolvedSources.push({
            output: outItem,
            url: resolved.targetUrl,
            authenticated: resolved.authenticateUpstream,
          });
        }
      }
    }
    return {
      snapshot: {
        taskId: state.taskId,
        modality,
        model: state.model ?? '',
        status,
        rawStatus: state.status,
        outputs,
        ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
      },
      resolvedSources,
    };
  };

  const stopBackgroundWatcher = (ctx: MediaServerRequestContext, modality: MediaModality, taskId: string): void => {
    const key = deliveryKey(ctx, modality, taskId);
    const existing = activeWatchers.get(key);
    if (existing) {
      activeWatchers.delete(key);
      existing.abort();
    }
  };

  const startBackgroundWatcher = (
    ctx: MediaServerRequestContext,
    modality: MediaModality,
    taskId: string,
  ): void => {
    if (!bgConfig || !options.onTaskSucceeded || closed) return;
    const key = deliveryKey(ctx, modality, taskId);
    if (activeWatchers.has(key)) return;
    if (activeWatchers.size >= bgConfig.maxConcurrentWatchers) {
      return;
    }
    const controller = new AbortController();
    activeWatchers.set(key, controller);
    const syntheticReq = new Request(`http://localhost${basePath}/tasks/${encodeURIComponent(modality)}/${encodeURIComponent(taskId)}`, {
      method: 'GET',
    });

    void (async () => {
      const deadline = Date.now() + bgConfig.timeoutMs;
      let consecutiveErrors = 0;
      try {
        while (!controller.signal.aborted && !closed) {
          if (Date.now() > deadline) break;
          await sleepAbortable(bgConfig.pollIntervalMs, controller.signal);
          if (controller.signal.aborted || closed) break;
          try {
            const controls = requestControlsFromContext(ctx, controller.signal);
            const { snapshot, resolvedSources } = await fetchTaskSnapshot(ctx, modality, taskId, controls);
            consecutiveErrors = 0;
            if (snapshot.status === 'succeeded') {
              const helpers = buildSuccessHelpers(snapshot.taskId, resolvedSources, controls);
              await deliverOnce(ctx, snapshot, syntheticReq, helpers);
              break;
            }
            if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
              break;
            }
          } catch (err) {
            if (controller.signal.aborted || closed) break;
            consecutiveErrors += 1;
            const nonRetryable = isMediaSdkError(err) && err.retryable === false;
            if (nonRetryable || consecutiveErrors >= 6) {
              bgConfig.onError?.(err, ctx, { modality, taskId });
              break;
            }
          }
        }
      } catch {
        // Aborted via cancel() or close()
      } finally {
        if (activeWatchers.get(key) === controller) {
          activeWatchers.delete(key);
        }
      }
    })();
  };

  const attachDeliveryOrErrorResponse = async (
    ctx: MediaServerRequestContext,
    snapshot: MediaFrontendTaskSnapshot,
    resolvedSources: readonly MediaServerResolvedOutputSource[],
    controls: ReturnType<typeof requestControlsFromContext>,
    request: Request,
    opts: { readonly force?: boolean } = {},
  ): Promise<Response> => {
    if (snapshot.status === 'succeeded' && options.onTaskSucceeded) {
      stopBackgroundWatcher(ctx, snapshot.modality, snapshot.taskId);
      try {
        const helpers = buildSuccessHelpers(snapshot.taskId, resolvedSources, controls);
        const delivered = await deliverOnce(ctx, snapshot, request, helpers, opts);
        return jsonResponse({ ...snapshot, delivered }, 200);
      } catch (err) {
        const deliveryErr = isMediaSdkError(err)
          ? toMediaFrontendError(err)
          : toMediaFrontendError(
              new MediaSdkError(err instanceof Error ? err.message : 'Host delivery failed', {
                code: 'delivery_failed',
                source: 'delivery',
                category: 'delivery_failed',
                retryable: true,
                taskId: snapshot.taskId,
                cause: err,
              }),
            );
        return jsonResponse(
          {
            ...snapshot,
            error: {
              ...deliveryErr,
              category: 'delivery_failed',
              uiAction: classifyMediaUiAction({ category: 'delivery_failed', code: deliveryErr.code }),
              taskId: snapshot.taskId,
            },
          },
          200,
        );
      }
    }
    if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
      stopBackgroundWatcher(ctx, snapshot.modality, snapshot.taskId);
    }
    return jsonResponse(snapshot, 200);
  };

  const handleGetTask = async (
    request: Request,
    modality: MediaModality,
    taskId: string,
  ): Promise<Response> => {
    const ctx = await resolveCtx(request);
    if (options.assertTaskAccess) {
      await options.assertTaskAccess(ctx, { modality, taskId }, request);
    }
    const controls = requestControlsFromContext(ctx, request.signal);
    const { snapshot, resolvedSources } = await fetchTaskSnapshot(ctx, modality, taskId, controls);
    return await attachDeliveryOrErrorResponse(ctx, snapshot, resolvedSources, controls, request);
  };

  const handleRecoverTask = async (
    request: Request,
    modality: MediaModality,
    taskId: string,
  ): Promise<Response> => {
    const ctx = await resolveCtx(request);
    if (options.assertTaskAccess) {
      await options.assertTaskAccess(ctx, { modality, taskId }, request);
    }
    evictTaskArtifactCache(ctx, modality, taskId);
    const controls = requestControlsFromContext(ctx, request.signal);
    const { snapshot, resolvedSources } = await fetchTaskSnapshot(ctx, modality, taskId, controls);
    if (snapshot.status !== 'succeeded') {
      throw new MediaSdkError(`Task ${taskId} is in status '${snapshot.status}', cannot recover delivery`, {
        code: 'task_not_succeeded',
        source: 'local',
        status: 409,
        taskId,
      });
    }
    return await attachDeliveryOrErrorResponse(ctx, snapshot, resolvedSources, controls, request, { force: true });
  };

  const handleCancelTask = async (
    request: Request,
    modality: MediaModality,
    taskId: string,
  ): Promise<Response> => {
    const ctx = await resolveCtx(request);
    if (options.assertTaskAccess) {
      await options.assertTaskAccess(ctx, { modality, taskId }, request);
    }
    stopBackgroundWatcher(ctx, modality, taskId);
    evictTaskArtifactCache(ctx, modality, taskId);

    const controls = requestControlsFromContext(ctx, request.signal);
    let remoteCancelled = false;

    if (modality === 'image') {
      try {
        await client.images.cancel(taskId, controls);
        remoteCancelled = true;
      } catch (err) {
        // Treat already-terminal/already-cancelled 409/404 gracefully; bubble auth/network failures
        if (isMediaSdkError(err) && (err.status === 409 || err.status === 404)) {
          remoteCancelled = false;
        } else {
          throw err;
        }
      }
    }

    if (options.onTaskCancelled) {
      const hookResult = await options.onTaskCancelled(ctx, { modality, taskId }, request);
      if (hookResult === true) {
        remoteCancelled = true;
      }
    }

    const body: MediaFrontendCancelResponse = {
      taskId,
      modality,
      status: 'cancelled',
      remoteCancelled,
    };
    return jsonResponse(body, 200);
  };

  const resolveContentTargetFresh = async (
    ctx: MediaServerRequestContext,
    url: URL,
    modality: MediaModality,
    taskId: string,
    controls: ReturnType<typeof requestControlsFromContext>,
  ): Promise<{ readonly targetUrl: string; readonly authenticateUpstream: boolean; readonly variantKey: string | null }> => {
    const mediaApiBase = client.config.mediaApiBase;
    if (modality === 'video') {
      const lastFrame = url.searchParams.get('lastFrame') === '1' || url.searchParams.get('lastFrame') === 'true';
      return {
        targetUrl: `${mediaApiBase}/videos/tasks/${encodeURIComponent(taskId)}/${lastFrame ? 'last-frame' : 'content'}`,
        authenticateUpstream: true,
        variantKey: null,
      };
    }
    if (modality === 'image') {
      const state = await client.images.getTask(taskId, controls);
      const index = Number(url.searchParams.get('index') ?? '0');
      const asset = Number.isInteger(index) && index >= 0 ? state.assets[index] : undefined;
      if (!asset) {
        throw new MediaSdkError(`Image output index ${String(url.searchParams.get('index') ?? '0')} not found`, {
          code: 'not_found',
          source: 'local',
          status: 404,
          taskId,
        });
      }
      if (asset.url) {
        const authenticateUpstream = asset.url.startsWith(`${mediaApiBase}/`);
        cacheArtifactTarget(ctx, 'image', taskId, `index:${index}`, asset.url, authenticateUpstream);
        return { targetUrl: asset.url, authenticateUpstream, variantKey: `index:${index}` };
      }
      if (asset.asset_id) {
        const targetUrl = `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`;
        cacheArtifactTarget(ctx, 'image', taskId, `index:${index}`, targetUrl, true);
        return { targetUrl, authenticateUpstream: true, variantKey: `index:${index}` };
      }
      throw new MediaSdkError('Image output has neither url nor asset_id', {
        code: 'not_found',
        source: 'api',
        status: 404,
        taskId,
      });
    }
    if (modality === 'audio') {
      const state = await client.audio.getTask(taskId, controls);
      const index = Number(url.searchParams.get('index') ?? '0');
      const asset = Number.isInteger(index) && index >= 0 ? state.assets[index] : undefined;
      if (!asset) {
        throw new MediaSdkError(`Audio output index ${String(url.searchParams.get('index') ?? '0')} not found`, {
          code: 'not_found',
          source: 'local',
          status: 404,
          taskId,
        });
      }
      if (asset.url) {
        const authenticateUpstream = asset.url.startsWith(`${mediaApiBase}/`);
        cacheArtifactTarget(ctx, 'audio', taskId, `index:${index}`, asset.url, authenticateUpstream);
        return { targetUrl: asset.url, authenticateUpstream, variantKey: `index:${index}` };
      }
      if (asset.asset_id) {
        const targetUrl = `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`;
        cacheArtifactTarget(ctx, 'audio', taskId, `index:${index}`, targetUrl, true);
        return { targetUrl, authenticateUpstream: true, variantKey: `index:${index}` };
      }
      throw new MediaSdkError('Audio output has neither url nor asset_id', {
        code: 'not_found',
        source: 'api',
        status: 404,
        taskId,
      });
    }

    const spatial = modality === '3d' ? client.threeD : client.worlds;
    const state = await spatial.getTask(taskId, controls);
    const requestedKey = url.searchParams.get('artifact')?.trim();
    const artifact = requestedKey
      ? state.artifacts.find(a => a.name === requestedKey)
      : state.artifacts[0];
    if (!artifact) {
      throw new MediaSdkError(`Artifact ${requestedKey ?? 'default'} not found`, {
        code: 'not_found',
        source: 'local',
        status: 404,
        taskId,
      });
    }
    const resolved = resolveSpatialArtifactTarget(modality, taskId, artifact);
    const variantKey = `artifact:${requestedKey || '__default__'}`;
    cacheArtifactTarget(ctx, modality, taskId, variantKey, resolved.targetUrl, resolved.authenticateUpstream);
    return { ...resolved, variantKey };
  };

  const handleGetContent = async (
    request: Request,
    url: URL,
    modality: MediaModality,
    taskId: string,
  ): Promise<Response> => {
    const ctx = await resolveCtx(request);
    if (options.assertTaskAccess) {
      await options.assertTaskAccess(ctx, { modality, taskId }, request);
    }
    const controls = requestControlsFromContext(ctx, request.signal);
    const range = request.headers.get('range') || undefined;

    let variantKey: string | null = null;
    if (modality === 'image' || modality === 'audio') {
      const idx = Number(url.searchParams.get('index') ?? '0');
      if (Number.isInteger(idx) && idx >= 0) {
        variantKey = `index:${idx}`;
      }
    } else if (modality === '3d' || modality === 'world') {
      const requestedKey = url.searchParams.get('artifact')?.trim();
      variantKey = `artifact:${requestedKey || '__default__'}`;
    }

    let cachedEntry: CachedArtifactTarget | undefined;
    if (artifactCacheTtlMs > 0 && variantKey) {
      cachedEntry = getBoundedLru(artifactTargetCache, artifactKey(ctx, modality, taskId, variantKey));
    }

    const resolvedTarget = cachedEntry
      ? { targetUrl: cachedEntry.targetUrl, authenticateUpstream: cachedEntry.authenticateUpstream, fromCache: true }
      : { ...(await resolveContentTargetFresh(ctx, url, modality, taskId, controls)), fromCache: false };

    const openStream = (targetUrl: string, authenticateUpstream: boolean) =>
      client.openDownloadStream(targetUrl, {
        authenticated: authenticateUpstream,
        ...(range ? { range } : {}),
        signal: request.signal,
        ...(ctx.auth !== undefined ? { auth: ctx.auth } : {}),
        ...(ctx.workspaceId !== undefined ? { workspaceId: ctx.workspaceId } : {}),
        ...(ctx.scopeKey !== undefined ? { scopeKey: ctx.scopeKey } : {}),
        ...(ctx.headers ? { headers: ctx.headers } : {}),
      });

    let upstream: Awaited<ReturnType<typeof openStream>>;
    try {
      upstream = await openStream(resolvedTarget.targetUrl, resolvedTarget.authenticateUpstream);
    } catch (err) {
      // If a cached signed URL expired (403/404/410), evict stale cache, re-fetch task metadata once, and retry.
      const isStaleStatus = isMediaSdkError(err) && (err.status === 403 || err.status === 404 || err.status === 410);
      if (resolvedTarget.fromCache && isStaleStatus && variantKey) {
        artifactTargetCache.delete(artifactKey(ctx, modality, taskId, variantKey));
        const refreshed = await resolveContentTargetFresh(ctx, url, modality, taskId, controls);
        upstream = await openStream(refreshed.targetUrl, refreshed.authenticateUpstream);
      } else {
        throw err;
      }
    }

    const outHeaders = new Headers();
    outHeaders.set('content-type', upstream.headers.get('content-type') || 'application/octet-stream');
    const upstreamLength = upstream.headers.get('content-length');
    if (upstreamLength) {
      outHeaders.set('content-length', upstreamLength);
    }
    const upstreamRange = upstream.headers.get('content-range');
    if (upstreamRange) outHeaders.set('content-range', upstreamRange);
    const acceptRanges = upstream.headers.get('accept-ranges');
    if (acceptRanges) outHeaders.set('accept-ranges', acceptRanges);
    outHeaders.set('cache-control', 'private, max-age=300');

    let cleaned = false;
    const cleanupOnce = () => {
      if (cleaned) return;
      cleaned = true;
      upstream.cleanup();
    };
    const bodyStream = upstream.body
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            const reader = upstream.body!.getReader();
            const pump = async () => {
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) {
                    controller.close();
                    cleanupOnce();
                    return;
                  }
                  if (value) controller.enqueue(value);
                }
              } catch (err) {
                cleanupOnce();
                controller.error(err);
              } finally {
                reader.releaseLock();
              }
            };
            void pump();
          },
          cancel() {
            cleanupOnce();
          },
        })
      : (cleanupOnce(), null);

    return new Response(bodyStream, {
      status: upstream.status,
      headers: outHeaders,
    });
  };

  const handler = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const rel = parseRelativePath(request.url, basePath);
      if (rel === null) {
        return errorResponse(
          new MediaSdkError('Not found', { code: 'not_found', source: 'local', status: 404 }),
        );
      }

      const method = request.method.toUpperCase();

      if (rel === '/models') {
        if (method !== 'GET') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use GET' } }, 405, { allow: 'GET' });
        return await handleModels(request, url);
      }

      if (rel === '/voices') {
        if (method !== 'GET') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use GET' } }, 405, { allow: 'GET' });
        return await handleVoices(request, url);
      }

      if (rel === '/estimate') {
        if (method !== 'POST') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use POST' } }, 405, { allow: 'POST' });
        return await handleEstimate(request);
      }

      if (rel === '/uploads') {
        if (method !== 'POST') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use POST' } }, 405, { allow: 'POST' });
        return await handleUpload(request);
      }

      if (rel === '/tasks') {
        if (method !== 'POST') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use POST' } }, 405, { allow: 'POST' });
        return await handleSubmitTask(request);
      }

      const taskMatch = /^\/tasks\/([^/]+)\/([^/]+)(\/content|\/recover)?$/.exec(rel);
      if (taskMatch) {
        const modality = decodeURIComponent(taskMatch[1]!) as MediaModality;
        const taskId = decodeURIComponent(taskMatch[2]!);
        const suffix = taskMatch[3] ?? '';
        if (!VALID_MODALITIES.has(modality)) {
          throw new MediaSdkError(`Unsupported modality: ${modality}`, {
            code: 'invalid_request',
            source: 'local',
            status: 400,
            invalidParam: 'modality',
          });
        }
        if (!SAFE_TASK_ID_PATTERN.test(taskId)) {
          throw new MediaSdkError('Invalid taskId format', {
            code: 'invalid_request',
            source: 'local',
            status: 400,
            invalidParam: 'taskId',
          });
        }
        if (suffix === '/content') {
          if (method !== 'GET') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use GET' } }, 405, { allow: 'GET' });
          return await handleGetContent(request, url, modality, taskId);
        }
        if (suffix === '/recover') {
          if (method !== 'POST') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use POST' } }, 405, { allow: 'POST' });
          return await handleRecoverTask(request, modality, taskId);
        }
        if (method === 'GET') {
          return await handleGetTask(request, modality, taskId);
        }
        if (method === 'DELETE') {
          return await handleCancelTask(request, modality, taskId);
        }
        return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use GET or DELETE' } }, 405, { allow: 'GET, DELETE' });
      }

      return errorResponse(
        new MediaSdkError('Not found', { code: 'not_found', source: 'local', status: 404 }),
      );
    } catch (error) {
      if (error instanceof Response) return error;
      return errorResponse(error);
    }
  };

  return Object.assign(handler, {
    basePath,
    matches(requestOrUrl: Request | URL | string): boolean {
      const target =
        typeof requestOrUrl === 'string'
          ? requestOrUrl
          : requestOrUrl instanceof URL
            ? requestOrUrl.toString()
            : requestOrUrl.url;
      return parseRelativePath(target, basePath) !== null;
    },
    close(): void {
      closed = true;
      for (const controller of activeWatchers.values()) {
        controller.abort();
      }
      activeWatchers.clear();
      artifactTargetCache.clear();
      deliveredCache.clear();
    },
  });
}
