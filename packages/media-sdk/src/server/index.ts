/**
 * `@opendesignai/media-sdk/server` — Standard Web Fetch BFF handler paired with
 * `@opendesignai/media-sdk/browser` and `@opendesignai/media-sdk/react`.
 *
 * Mount on any Node.js, Cloudflare Workers, Next.js App Router, Hono, Express, or Fastify backend:
 *   - `GET  {base}/models`                         — Normalized model catalog (Schema-First)
 *   - `GET  {base}/voices`                         — Speech voice list
 *   - `POST {base}/estimate`                       — Pre-flight credit estimation
 *   - `POST {base}/uploads`                        — Streaming multipart or raw binary upload
 *   - `POST {base}/tasks`                          — Validated, idempotent task submission (all 5 modalities)
 *   - `GET  {base}/tasks/:modality/:taskId`        — Single task status poll + optional host delivery hook
 *   - `GET  {base}/tasks/:modality/:taskId/content`— Authenticated streaming artifact proxy (HTTP Range safe)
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
   * Optional hook invoked when a polled task reaches `succeeded` (e.g. persist into Asset Library).
   * Returned value is attached as `snapshot.delivered`. Receives server-only `helpers` with resolved
   * upstream download sources so hosts never need a second `getTask` round-trip. If this hook throws,
   * the response surfaces a `delivery_failed` error with `uiAction: 'recover_delivery'` while
   * preserving `taskId` and `outputs`.
   */
  readonly onTaskSucceeded?: (
    ctx: MediaServerRequestContext,
    snapshot: MediaFrontendTaskSnapshot,
    request: Request,
    helpers: MediaServerTaskSuccessHelpers,
  ) => Promise<unknown> | unknown;
  /** Whether catalog listing fetches live public schema (default `true`). */
  readonly livePublicCatalog?: boolean;
  /** Registry override for model normalization (`false` disables built-in fallbacks). */
  readonly registry?: MediaRegistry | false;
  /** Max JSON body size in bytes (default 1 MiB). */
  readonly maxJsonBodyBytes?: number;
  /** Max upload body size in bytes (default 200 MiB). */
  readonly maxUploadBytes?: number;
};

export type MediaServerHandler = ((request: Request) => Promise<Response>) & {
  readonly basePath: string;
  matches(requestOrUrl: Request | URL | string): boolean;
};

const VALID_MODALITIES: ReadonlySet<string> = new Set(['image', 'video', 'audio', '3d', 'world']);
const DEFAULT_MAX_JSON_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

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
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled' || s === 'expired') {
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
      ...(body.resolution !== undefined ? { resolution: body.resolution } : {}),
      ...(body.ratio !== undefined ? { ratio: body.ratio } : {}),
      ...(body.duration !== undefined ? { duration: body.duration } : {}),
      ...(body.inputImages !== undefined ? { inputImages: body.inputImages } : {}),
      ...(body.hasVideoInput !== undefined ? { hasVideoInput: body.hasVideoInput } : {}),
      ...(body.audio !== undefined ? { audio: body.audio } : {}),
      ...(body.quality !== undefined ? { quality: body.quality } : {}),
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

    return jsonResponse(snapshot, 202);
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

    let snapshot: MediaFrontendTaskSnapshot;
    const resolvedSources: MediaServerResolvedOutputSource[] = [];
    const mediaApiBase = client.config.mediaApiBase;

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
                resolvedSources.push({ output: item, url: asset.url, authenticated: asset.url.startsWith(`${mediaApiBase}/`) });
              } else if (asset.asset_id) {
                resolvedSources.push({
                  output: item,
                  url: `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`,
                  authenticated: true,
                });
              }
              return item;
            })
          : [];
      snapshot = {
        taskId: state.taskId,
        modality: 'image',
        model: state.model,
        status,
        rawStatus: state.status,
        ...(state.requestId ? { requestId: state.requestId } : {}),
        outputs,
        ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
      };
    } else if (modality === 'video') {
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
      snapshot = {
        taskId: state.taskId,
        modality: 'video',
        model: state.model ?? '',
        status,
        rawStatus: state.status,
        outputs,
        ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
      };
    } else if (modality === 'audio') {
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
                resolvedSources.push({ output: item, url: asset.url, authenticated: asset.url.startsWith(`${mediaApiBase}/`) });
              } else if (asset.asset_id) {
                resolvedSources.push({
                  output: item,
                  url: `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`,
                  authenticated: true,
                });
              }
              return item;
            })
          : [];
      snapshot = {
        taskId: state.taskId,
        modality: 'audio',
        model: state.model,
        status,
        rawStatus: state.status,
        ...(state.requestId ? { requestId: state.requestId } : {}),
        outputs,
        ...(state.result ? { result: state.result } : {}),
        ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
      };
    } else {
      const spatial = modality === '3d' ? client.threeD : client.worlds;
      const state = await spatial.getTask(taskId, controls);
      const status = normalizeTaskStatus(state.status);
      const outputs =
        status === 'succeeded' ? buildSpatialOutputs(basePath, modality, state.taskId, state.artifacts) : [];
      if (status === 'succeeded') {
        const prefix = modality === '3d' ? '3d' : 'worlds';
        outputs.forEach((item, idx) => {
          const artifact = state.artifacts[idx];
          if (!artifact) return;
          if (typeof artifact.url === 'string' && artifact.url) {
            resolvedSources.push({ output: item, url: artifact.url, authenticated: artifact.url.startsWith(`${mediaApiBase}/`) });
          } else if (artifact.name) {
            resolvedSources.push({
              output: item,
              url: `${mediaApiBase}/${prefix}/tasks/${encodeURIComponent(state.taskId)}/artifacts/${encodeURIComponent(artifact.name)}`,
              authenticated: true,
            });
          }
        });
      }
      snapshot = {
        taskId: state.taskId,
        modality,
        model: state.model ?? '',
        status,
        rawStatus: state.status,
        outputs,
        ...(status === 'failed' ? { error: buildFrontendTaskError(state.error, state.taskId) } : {}),
      };
    }

    if (snapshot.status === 'succeeded' && options.onTaskSucceeded) {
      const helpers: MediaServerTaskSuccessHelpers = {
        sources: resolvedSources,
        openOutputStream: (outputOrIndex, streamOpts) => {
          const idx = typeof outputOrIndex === 'number' ? outputOrIndex : outputOrIndex.index;
          const found = resolvedSources.find(s => s.output.index === idx);
          if (!found) {
            throw new MediaSdkError(`Output index ${String(idx)} has no downloadable source`, {
              code: 'not_found',
              source: 'delivery',
              status: 404,
              taskId: snapshot.taskId,
            });
          }
          return client.openDownloadStream(found.url, {
            ...controls,
            authenticated: found.authenticated,
            ...(streamOpts?.range ? { range: streamOpts.range } : {}),
            ...(streamOpts?.signal ? { signal: streamOpts.signal } : {}),
          });
        },
      };
      try {
        const delivered = await options.onTaskSucceeded(ctx, snapshot, request, helpers);
        snapshot = { ...snapshot, delivered };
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

    return jsonResponse(snapshot, 200);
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
    const mediaApiBase = client.config.mediaApiBase;

    let targetUrl: string;
    let authenticateUpstream = true;
    if (modality === 'video') {
      const lastFrame = url.searchParams.get('lastFrame') === '1' || url.searchParams.get('lastFrame') === 'true';
      targetUrl = `${mediaApiBase}/videos/tasks/${encodeURIComponent(taskId)}/${lastFrame ? 'last-frame' : 'content'}`;
    } else if (modality === 'image') {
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
        targetUrl = asset.url;
        authenticateUpstream = asset.url.startsWith(`${mediaApiBase}/`);
      } else if (asset.asset_id) {
        targetUrl = `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`;
      } else {
        throw new MediaSdkError('Image output has neither url nor asset_id', {
          code: 'not_found',
          source: 'api',
          status: 404,
          taskId,
        });
      }
    } else if (modality === 'audio') {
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
        targetUrl = asset.url;
        authenticateUpstream = asset.url.startsWith(`${mediaApiBase}/`);
      } else if (asset.asset_id) {
        targetUrl = `${mediaApiBase}/assets/${encodeURIComponent(asset.asset_id)}/content`;
      } else {
        throw new MediaSdkError('Audio output has neither url nor asset_id', {
          code: 'not_found',
          source: 'api',
          status: 404,
          taskId,
        });
      }
    } else {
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
      const routeBase = modality === '3d' ? '3d' : 'world';
      if (artifact.content_path) {
        const cleanPath = artifact.content_path.startsWith('/') ? artifact.content_path : `/${artifact.content_path}`;
        if (mediaApiBase.endsWith('/api/v1/media') && (cleanPath === '/api/v1/media' || cleanPath.startsWith('/api/v1/media/'))) {
          targetUrl = `${mediaApiBase}${cleanPath.slice('/api/v1/media'.length)}`;
        } else if (/^https?:\/\//i.test(artifact.content_path)) {
          targetUrl = artifact.content_path;
          authenticateUpstream = artifact.content_path.startsWith(`${mediaApiBase}/`);
        } else {
          targetUrl = `${mediaApiBase}${cleanPath}`;
        }
      } else {
        targetUrl = `${mediaApiBase}/${routeBase}/tasks/${encodeURIComponent(taskId)}/content?artifact=${encodeURIComponent(artifact.name)}`;
      }
    }

    const upstream = await client.openDownloadStream(targetUrl, {
      authenticated: authenticateUpstream,
      ...(range ? { range } : {}),
      signal: request.signal,
      ...(ctx.auth !== undefined ? { auth: ctx.auth } : {}),
      ...(ctx.workspaceId !== undefined ? { workspaceId: ctx.workspaceId } : {}),
      ...(ctx.scopeKey !== undefined ? { scopeKey: ctx.scopeKey } : {}),
      ...(ctx.headers ? { headers: ctx.headers } : {}),
    });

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

      const taskMatch = /^\/tasks\/([^/]+)\/([^/]+)(\/content)?$/.exec(rel);
      if (taskMatch) {
        if (method !== 'GET') return jsonResponse({ error: { code: 'method_not_allowed', message: 'Use GET' } }, 405, { allow: 'GET' });
        const modality = decodeURIComponent(taskMatch[1]!) as MediaModality;
        const taskId = decodeURIComponent(taskMatch[2]!);
        const isContent = Boolean(taskMatch[3]);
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
        return isContent
          ? await handleGetContent(request, url, modality, taskId)
          : await handleGetTask(request, modality, taskId);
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
  });
}
