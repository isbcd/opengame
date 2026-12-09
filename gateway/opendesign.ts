import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { videoReferenceRoles, type AssetReferenceRole } from '../shared/asset-library.ts';
import { modelReferenceLimit, type GenerationJob, type MediaModalityLimit, type MediaModelLimits, type Model } from '../shared/gateway.ts';
import { isSfxModel, isSpeechModel } from '../shared/audio-kind.ts';
import { openDesignImageReferenceCap } from '../shared/opendesign-models.ts';
import { assertOpenDesignMediaRequestParameters, resolveGenerationParameters } from '../shared/generation-options.ts';
import {
  applyAmrSpatialRowPatch,
  getAmrSpatialFallbackLabel,
  getAmrSpatialParameters,
  type AmrSpatialParameter,
} from '../shared/amr-media-contract.ts';
import {
  createOpenGameMediaSdkClient,
  deterministicAttributionUuid,
  isMediaSdkError,
  OFFICIAL_AMR_ORIGIN,
  toOpenGameProviderError,
} from './media-sdk-bridge.ts';
import { isPreConnectNetworkError, publicProviderFetch, ProviderError, readUpstreamErrorCode, retryRead, withErrorMeta, type Fetcher } from './network.ts';
import { resolveRemoteTaskUpstreamCode } from '../tracking/tool-fields.ts';
import type { ProviderAdapter, ProviderContext } from './providers.ts';
import {
  computeOpenDesignPerImageBudget,
  normalizeUploadLimitOrigin,
  resolveOpenDesignUploadConstraints,
  uploadOpenDesignReference,
  type OpenDesignUploadConstraints,
} from './reference-upload.ts';

export const productionApi = OFFICIAL_AMR_ORIGIN;
export const OPEN_DESIGN_MEDIA_MODELS_PATH = '/api/v1/media/models?include_audio=true';
const CLOUD_MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,179}$/;
const ACCOUNT_MODEL_ID_PATTERN = /^[\w./:-]{1,180}$/;

const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isOfficialProductionBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed === productionApi) return true;
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return parsed.origin === productionApi && (cleanPath === '' || cleanPath === '/api/v1/media');
  } catch {
    return false;
  }
}

function normalizeAttributionJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (CANONICAL_UUID_PATTERN.test(trimmed)) return trimmed;
  return deterministicAttributionUuid(trimmed);
}

/** Fetch the native ADR 0005 `/api/v1/media/models` catalogue via `@opendesignai/media-sdk`. */
export async function fetchOpenDesignMediaModels(
  baseUrl: string,
  bearer: string,
  fetcher: Fetcher = publicProviderFetch,
  options: { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ models: unknown[] }> {
  const effectiveFetcher: Fetcher =
    options.maxBytes !== undefined && (fetcher === publicProviderFetch || fetcher === fetch)
      ? (input, requestInit) =>
          publicProviderFetch(
            input,
            requestInit ?? {},
            Math.max(60_000, options.timeoutMs ?? 20_000),
            options.maxBytes,
          )
      : fetcher;
  const sdk = createOpenGameMediaSdkClient({
    baseUrl,
    auth: bearer,
    fetcher: effectiveFetcher,
    ...(options.maxBytes !== undefined ? { maxResponseBytes: options.maxBytes } : {}),
  });
  try {
    const models = await sdk.models.list({
      includeAudio: true,
      enabledOnly: false,
      registry: false,
      maxAttempts: 1,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      ...(options.maxBytes !== undefined ? { maxResponseBytes: options.maxBytes } : {}),
    });
    return { models };
  } catch (error) {
    if (isMediaSdkError(error) && error.code === 'invalid_catalog_response') {
      throw new Error('OpenDesign Cloud catalogue format changed', { cause: error });
    }
    throw toOpenGameProviderError(error);
  }
}

/** Custom Cloud gateways keep their existing idempotency protocol. */
export function mediaSubmitHeaders(baseUrl: string, jobId: string, idempotencyKey = jobId): Record<string, string> {
  return {
    'Idempotency-Key': idempotencyKey,
    ...(isOfficialProductionBaseUrl(baseUrl)
      ? { 'X-Source-Product': 'openmotion', 'X-OpenMotion-Job-Id': normalizeAttributionJobId(jobId) }
      : {}),
  };
}

export type ParsedOpenDesignMediaModel = Model & { enabled: boolean };

const MAX_MODEL_DESCRIPTION_CHARS = 1500;
const MAX_MODEL_LABEL_CHARS = 120;
const MAX_RECOMMENDED_CAPABILITIES = 16;
const MAX_CAPABILITY_TAG_CHARS = 64;
const SAFE_OPERATION_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/i;
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parseMimeTypes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = [...new Set(
    raw
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => entry.trim().toLowerCase())
      .filter(entry => MIME_TYPE_PATTERN.test(entry)),
  )].slice(0, 32);
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseModalityLimit(raw: unknown): MediaModalityLimit | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const maxFileBytes = parsePositiveInt(raw.max_file_bytes);
  const allowedMimeTypes = parseMimeTypes(raw.allowed_mime_types);
  if (maxFileBytes === undefined && !allowedMimeTypes) return undefined;
  return {
    ...(maxFileBytes !== undefined ? { max_file_bytes: maxFileBytes } : {}),
    ...(allowedMimeTypes ? { allowed_mime_types: allowedMimeTypes } : {}),
  };
}

export function parseMediaModelLimits(raw: unknown): MediaModelLimits | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const maxFileBytes = parsePositiveInt(raw.max_file_bytes);
  const maxPromptLength = parsePositiveInt(raw.max_prompt_length);
  const motionMaxPromptLength = parsePositiveInt(raw.motion_max_prompt_length);
  const allowedMimeTypes = parseMimeTypes(raw.allowed_mime_types);
  let byModality: Partial<Record<'image' | 'video' | 'audio', MediaModalityLimit>> | undefined;
  if (isPlainRecord(raw.by_modality)) {
    const collected: Partial<Record<'image' | 'video' | 'audio', MediaModalityLimit>> = {};
    for (const key of ['image', 'video', 'audio'] as const) {
      const parsed = parseModalityLimit(raw.by_modality[key]);
      if (parsed) collected[key] = parsed;
    }
    if (Object.keys(collected).length > 0) byModality = collected;
  }
  if (
    maxFileBytes === undefined
    && maxPromptLength === undefined
    && motionMaxPromptLength === undefined
    && !allowedMimeTypes
    && !byModality
  ) {
    return undefined;
  }
  return {
    ...(maxFileBytes !== undefined ? { max_file_bytes: maxFileBytes } : {}),
    ...(allowedMimeTypes ? { allowed_mime_types: allowedMimeTypes } : {}),
    ...(maxPromptLength !== undefined ? { max_prompt_length: maxPromptLength } : {}),
    ...(motionMaxPromptLength !== undefined ? { motion_max_prompt_length: motionMaxPromptLength } : {}),
    ...(byModality ? { by_modality: byModality } : {}),
  };
}

export function extractSpatialOperations(row: any): string[] | undefined {
  const ops = new Set<string>();
  const addList = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (SAFE_OPERATION_NAME_PATTERN.test(trimmed)) ops.add(trimmed);
    }
  };
  addList(row?.capabilities?.operations);
  addList(row?.operations);
  return ops.size > 0 ? [...ops] : undefined;
}

function publishedDisplayName(row: any): string | undefined {
  if (typeof row?.display_name === 'string' && row.display_name.trim()) {
    return row.display_name.trim().slice(0, MAX_MODEL_LABEL_CHARS);
  }
  return undefined;
}

/** Parse server-published `llm_description` / `description` and `recommended_capabilities` tags from `/api/v1/media/models`. */
function routingMetadata(row: any): { description?: string; recommendedCapabilities?: string[] } {
  const rawDescription: string | undefined = typeof row?.llm_description === 'string' && row.llm_description.trim()
    ? row.llm_description.trim()
    : typeof row?.description === 'string' && row.description.trim()
      ? row.description.trim()
      : undefined;
  const description = rawDescription ? rawDescription.slice(0, MAX_MODEL_DESCRIPTION_CHARS) : undefined;
  const rawTags: unknown[] | undefined = Array.isArray(row?.recommended_capabilities) ? row.recommended_capabilities : undefined;
  const recommendedCapabilities: string[] | undefined = rawTags
    ? [...new Set<string>(
        rawTags
          .filter((tag: unknown): tag is string => typeof tag === 'string')
          .map(tag => tag.trim().slice(0, MAX_CAPABILITY_TAG_CHARS))
          .filter(Boolean),
      )].slice(0, MAX_RECOMMENDED_CAPABILITIES)
    : undefined;
  return {
    ...(description ? { description } : {}),
    ...(recommendedCapabilities?.length ? { recommendedCapabilities } : {}),
  };
}

/** Shared parser for `/api/v1/media/models` rows across OpenDesign Cloud (API key) and signed-in Account. */
function openDesignAudioKind(kind: unknown): 'speech' | 'music' | 'sfx' | undefined {
  if (kind === 'audio_sound_effects') return 'sfx';
  if (kind === 'audio_music') return 'music';
  if (kind === 'audio_speech' || kind === 'audio') return 'speech';
  return undefined;
}

export function parseOpenDesignMediaCatalog(rows: unknown[], provider: 'opendesign' | 'account'): ParsedOpenDesignMediaModel[] {
  const idPattern = provider === 'account' ? ACCOUNT_MODEL_ID_PATTERN : CLOUD_MODEL_ID_PATTERN;
  return rows
    .filter((row: any) => typeof row?.model === 'string' && idPattern.test(row.model)
      && ['image', 'video', 'audio', 'audio_speech', 'audio_music', 'audio_sound_effects'].includes(row.kind))
    .map((row: any) => {
      const audioKind = openDesignAudioKind(row.kind);
      const limits = parseMediaModelLimits(row.limits);
      return {
        id: `${provider}:${row.model}`,
        provider,
        modelId: row.model,
        label: publishedDisplayName(row) ?? row.model,
        modality: row.kind.startsWith('audio') ? 'audio' : row.kind,
        mode: row.kind === 'audio_music' || row.kind === 'audio_sound_effects' ? 'text-to-audio' : row.kind.startsWith('audio') ? 'text-to-speech' : 'text-to-' + row.kind,
        ...(audioKind ? { audioKind } : {}),
        enabled: row.enabled !== false,
        source: 'live' as const,
        ...routingMetadata(row),
        ...inputImages(row, provider),
        ...(limits ? { limits } : {}),
      };
    });
}

export async function cloudModels(baseUrl: string, key: string, fetcher: Fetcher = publicProviderFetch, signal?: AbortSignal): Promise<Model[]> {
  const body = await fetchOpenDesignMediaModels(baseUrl, key, fetcher, { signal, timeoutMs: 15_000 });
  if (!Array.isArray(body.models)) throw new Error('OpenDesign Cloud catalogue format changed');
  return parseOpenDesignMediaCatalog(body.models, 'opendesign')
    .filter(model => model.enabled)
    .map(({ enabled: _enabled, ...model }) => model);
}

export type Cloud3dModelEntry = {
  modelId: string;
  label: string;
  capabilities?: Record<string, unknown>;
  operations?: string[];
  limits?: MediaModelLimits;
  parameters?: AmrSpatialParameter[];
  description?: string;
  recommendedCapabilities?: string[];
  tier?: 'flagship' | 'balanced' | 'fast';
  bestFor?: string[];
  defaultRank?: number;
};

function filterSpatialEntries(
  models: unknown[],
  kind: '3d_generations' | 'world_generations',
): Cloud3dModelEntry[] {
  return models
    .filter((row: any) => row?.enabled !== false && typeof row?.model === 'string' && CLOUD_MODEL_ID_PATTERN.test(row.model) && row.kind === kind)
    .map((rawRow: any) => {
      const row = applyAmrSpatialRowPatch(rawRow) as any;
      const limits = parseMediaModelLimits(row.limits);
      const operations = extractSpatialOperations(row);
      const parameters = getAmrSpatialParameters(row.model);
      const rawDefaultRank = typeof row.default_rank === 'number'
        ? row.default_rank
        : typeof row.defaultRank === 'number'
          ? row.defaultRank
          : undefined;
      const defaultRank = typeof rawDefaultRank === 'number' && Number.isFinite(rawDefaultRank)
        ? rawDefaultRank
        : undefined;
      return {
        modelId: row.model,
        label: publishedDisplayName(row) ?? getAmrSpatialFallbackLabel(row.model) ?? row.model,
        ...routingMetadata(row),
        ...(row.capabilities && typeof row.capabilities === 'object' && !Array.isArray(row.capabilities) ? { capabilities: row.capabilities } : {}),
        ...(operations ? { operations } : {}),
        ...(limits ? { limits } : {}),
        ...(parameters?.length ? { parameters } : {}),
        ...(defaultRank !== undefined ? { defaultRank } : {}),
      };
    });
}

export async function cloudSpatialCatalog(
  baseUrl: string,
  bearer: string,
  fetcher: Fetcher = publicProviderFetch,
): Promise<{ models3d: Cloud3dModelEntry[]; modelsWorld: Cloud3dModelEntry[] }> {
  const body = await fetchOpenDesignMediaModels(baseUrl, bearer, fetcher);
  if (!Array.isArray(body.models)) return { models3d: [], modelsWorld: [] };
  return {
    models3d: filterSpatialEntries(body.models, '3d_generations'),
    modelsWorld: filterSpatialEntries(body.models, 'world_generations'),
  };
}

export async function cloud3dModels(baseUrl: string, bearer: string, fetcher: Fetcher = publicProviderFetch): Promise<Cloud3dModelEntry[]> {
  return (await cloudSpatialCatalog(baseUrl, bearer, fetcher)).models3d;
}

export async function cloudWorldModels(baseUrl: string, bearer: string, fetcher: Fetcher = publicProviderFetch): Promise<Cloud3dModelEntry[]> {
  return (await cloudSpatialCatalog(baseUrl, bearer, fetcher)).modelsWorld;
}

/** Edit-capable image models accept references; video models with input images accept a first frame. */
function inputImages(row: any, provider: 'opendesign' | 'account' = 'opendesign'): Partial<Model> {
  const capabilities = row.capabilities && typeof row.capabilities === 'object' && !Array.isArray(row.capabilities) ? row.capabilities as Record<string, unknown> : undefined;
  if (!capabilities) return {};
  if (row.kind === 'image' && capabilities.max_input_images === 0) {
    return {
      nativeOptions: capabilities,
      maxInputImages: 0,
      ...(provider === 'opendesign' || capabilities.edits === true ? { supportsImageReference: false } : {}),
    };
  }
  const max = Number.isInteger(capabilities.max_input_images) && (capabilities.max_input_images as number) > 0 ? capabilities.max_input_images as number : undefined;
  if (row.kind === 'image' && capabilities.edits === true) {
    const cap = max ?? (provider === 'opendesign' ? openDesignImageReferenceCap(row.model) ?? 1 : undefined);
    return { nativeOptions: capabilities, supportsImageReference: true, ...(cap !== undefined ? { maxInputImages: cap } : {}) };
  }
  if (row.kind === 'video' && max) return { nativeOptions: capabilities, maxInputImages: max };
  return { nativeOptions: capabilities, ...(provider === 'opendesign' && row.kind === 'image' && capabilities.edits === false ? { supportsImageReference: false } : {}) };
}

/** Shared OpenDesign `/api/v1/media/*` endpoint and request payload builder for Cloud API key and signed-in Account. */
export function buildOpenDesignMediaRequest(
  job: Pick<GenerationJob, 'modality' | 'model' | 'prompt'>,
  parameters: Record<string, unknown>,
  uploadedIds: string[],
  referenceRoles?: readonly (AssetReferenceRole | undefined)[],
): { endpoint: string; payload: Record<string, unknown> } {
  const audio = job.modality === 'audio';
  const speech = audio && isSpeechModel(job.model);
  const soundEffects = audio && !speech && isSfxModel(job.model);
  if (audio) {
    const { voice, ...audioOptions } = parameters;
    if (speech) {
      return {
        endpoint: '/audio/speech',
        payload: { model: job.model.modelId, voice: typeof voice === 'string' ? voice.trim() : voice, parameters: { ...audioOptions, text: job.prompt } },
      };
    }
    if (soundEffects) {
      return {
        endpoint: '/audio/sound-effects',
        payload: { model: job.model.modelId, parameters: { ...audioOptions, text: job.prompt } },
      };
    }
    const { duration, ...rest } = parameters;
    const musicParameters = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 && rest.music_length_ms === undefined
      ? { ...rest, music_length_ms: Math.round(duration * 1000) }
      : parameters;
    return {
      endpoint: '/audio/music',
      payload: { model: job.model.modelId, parameters: { ...musicParameters, prompt: job.prompt } },
    };
  }
  if (job.modality === 'image') {
    const wireParameters = cloudImageParameters(parameters);
    const hasImages = uploadedIds.length > 0 || (Array.isArray(parameters.images) && parameters.images.length > 0);
    return {
      endpoint: hasImages ? '/images/edits' : '/images/generations',
      payload: { ...wireParameters, model: job.model.modelId, prompt: job.prompt, ...(uploadedIds.length ? { images: uploadedIds } : {}) },
    };
  }
  const singleVideoInputOnly = modelReferenceLimit(job.model) <= 1;
  const images = uploadedIds.length
    ? {
        images: uploadedIds.map((asset_id, index) => {
          const explicitRole = referenceRoles?.[index];
          const role: AssetReferenceRole = singleVideoInputOnly
            ? 'first_frame'
            : explicitRole && videoReferenceRoles.includes(explicitRole)
              ? explicitRole
              : uploadedIds.length === 1
                ? 'first_frame'
                : 'reference';
          return { asset_id, role };
        }),
      }
    : {};
  return {
    endpoint: '/videos/tasks',
    payload: { ...parameters, model: job.model.modelId, prompt: job.prompt, ...images },
  };
}

/** Cloud image requests carry ratio and resolution together as one `output` object. */
export function cloudImageParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const hasRatio = parameters.aspect_ratio !== undefined, hasResolution = parameters.resolution !== undefined;
  if (!hasRatio && !hasResolution) return parameters;
  if (parameters.size !== undefined) throw new Error('Cannot combine size with aspect_ratio or resolution.');
  if (parameters.output !== undefined) throw new Error('Cannot combine output with aspect_ratio or resolution.');
  if (typeof parameters.aspect_ratio !== 'string' || !parameters.aspect_ratio.trim() || typeof parameters.resolution !== 'string' || !parameters.resolution.trim()) {
    throw new Error('OpenDesign Cloud image requests require both aspect_ratio and resolution together, or an explicit output object.');
  }
  const { aspect_ratio, resolution, ...rest } = parameters;
  return { ...rest, output: { aspect_ratio: aspect_ratio.trim(), resolution: resolution.trim() } };
}

function bearerFromHeaders(headers: Record<string, string>): string {
  const auth = headers.Authorization ?? headers.authorization ?? '';
  return auth.replace(/^Bearer\s+/i, '').trim();
}

/**
 * Three-step Cloud upload powered by `@opendesignai/media-sdk` (`sdk.uploads.upload`).
 * Keeps OpenGame's local encoder soft budget (8 MiB/image, 32 MiB/job) and pre-OPEND-5519
 * 413 origin-cache recovery via `uploadOpenDesignReference`.
 */
export async function uploadInputs(
  fetcher: Fetcher,
  api: string,
  headers: Record<string, string>,
  jobId: string,
  ctx: Pick<ProviderContext, 'references' | 'progress' | 'signal'>,
  constraints: Partial<OpenDesignUploadConstraints> = {},
  retryOptions?: { baseDelayMs?: number; verifyBeforeRetry?: () => Promise<void> },
): Promise<string[]> {
  const references = ctx.references ?? [];
  if (!references.length) return [];
  const origin = normalizeUploadLimitOrigin(api);
  for (const input of references) {
    const info = await stat(input.file);
    if (info.size !== input.bytes) throw new Error('Reference image changed after it was queued');
  }
  const budgetBytes = computeOpenDesignPerImageBudget(
    references.map(item => item.bytes),
    { origin, knownMaxBytes: constraints.maxInputImageBytes },
  );

  const extraHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'authorization' && k.toLowerCase() !== 'content-type') {
      extraHeaders[k] = v;
    }
  }
  const baseFetcher: Fetcher = fetcher === fetch ? publicProviderFetch : fetcher;
  let currentAttemptUploadCreated = false;
  let skipNextInitialUploading = false;
  let retryUploadingEmitted = false;
  const trackedFetcher: Fetcher = async (url, init) => {
    const response = await baseFetcher(url, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && response.ok) {
      try {
        const pathname = new URL(String(url)).pathname.replace(/\/+$/, '');
        if (pathname.endsWith('/uploads')) {
          currentAttemptUploadCreated = true;
        }
      } catch {
        // Leave currentAttemptUploadCreated unchanged if URL cannot be parsed.
      }
    }
    return response;
  };
  const sdk = createOpenGameMediaSdkClient({
    baseUrl: origin,
    auth: bearerFromHeaders(headers),
    fetcher: trackedFetcher,
    headers: Object.keys(extraHeaders).length ? extraHeaders : undefined,
    submitRetryPolicy: 'conservative',
    ...(retryOptions?.baseDelayMs !== undefined
      ? { submitRetry: { policy: 'conservative', baseDelayMs: retryOptions.baseDelayMs } }
      : {}),
    verifyBeforeRetry: async () => {
      retryUploadingEmitted = true;
      await ctx.progress('uploading');
      await retryOptions?.verifyBeforeRetry?.();
    },
    onProgress: async event => {
      if (event.phase === 'reconnecting') {
        retryUploadingEmitted = false;
        await ctx.progress('reconnecting');
      } else if (event.phase === 'uploading') {
        if (event.attempt !== undefined && event.attempt > 1 && retryUploadingEmitted) {
          retryUploadingEmitted = false;
          return;
        }
        if (event.attempt === undefined && skipNextInitialUploading) {
          skipNextInitialUploading = false;
          return;
        }
        await ctx.progress('uploading');
      }
    },
  });

  const ids: string[] = [];
  for (const [index, input] of references.entries()) {
    const bytes = await readFile(input.file);
    if (bytes.length !== input.bytes) throw new Error('Reference image changed after it was queued');
    const { assetId } = await uploadOpenDesignReference({
      origin,
      bytes,
      filename: path.basename(input.file),
      budgetBytes,
      knownMaxBytes: constraints.maxInputImageBytes,
      preserveAlpha: constraints.preserveAlpha,
      transport: {
        uploadAttempt: async (prepared, keySuffix) => {
          const maxCreateAttempts = 3;
          for (let createAttempt = 1; ; createAttempt++) {
            currentAttemptUploadCreated = false;
            retryUploadingEmitted = false;
            skipNextInitialUploading = false;
            try {
              if (createAttempt > 1) {
                skipNextInitialUploading = true;
                await ctx.progress('uploading');
                await retryOptions?.verifyBeforeRetry?.();
              }
              const uploaded = await sdk.uploads.upload(
                {
                  bytes: prepared.bytes,
                  mimeType: prepared.mimeType,
                  filename: path.basename(input.file),
                },
                {
                  mimeType: prepared.mimeType,
                  idempotencyKey: `${jobId}-upload-${index}${keySuffix}`,
                  commitIdempotencyKey: `${jobId}-commit-${index}${keySuffix}`,
                  signal: ctx.signal,
                },
              );
              return uploaded.assetId;
            } catch (error) {
              const cause = isMediaSdkError(error) ? (error.cause ?? error) : error;
              if (
                !currentAttemptUploadCreated &&
                !ctx.signal.aborted &&
                isPreConnectNetworkError(cause) &&
                createAttempt < maxCreateAttempts &&
                (!isMediaSdkError(error) || error.source !== 'storage')
              ) {
                await ctx.progress('reconnecting');
                ctx.signal.throwIfAborted();
                const baseDelayMs = retryOptions?.baseDelayMs ?? 2000;
                await delay(Math.min(baseDelayMs * createAttempt, 10_000), undefined, { signal: ctx.signal });
                continue;
              }
              throw toOpenGameProviderError(error);
            }
          }
        },
      },
    });
    ids.push(assetId);
  }
  return ids;
}

export const opendesign: ProviderAdapter = {
  async generate(job, ctx) {
    if (!ctx.baseUrl) throw new Error('OpenDesign Cloud API origin required');
    const fetcher = ctx.fetcher === fetch ? publicProviderFetch : ctx.fetcher;
    const headers = { Authorization: `Bearer ${ctx.key}`, 'Content-Type': 'application/json' };
    const api = ctx.baseUrl + '/api/v1/media';
    const audio = job.modality === 'audio';

    const sdk = createOpenGameMediaSdkClient({
      baseUrl: ctx.baseUrl,
      auth: ctx.key,
      fetcher,
      pollIntervalMs: ctx.pollMs ?? 2000,
      submitRetryPolicy: 'conservative',
      onProgress: async event => {
        if (event.phase === 'reconnecting') await ctx.progress('reconnecting');
        else if (event.phase === 'submitting') await ctx.progress('submitting');
      },
    });

    let remoteId = job.remoteId;
    if (!remoteId) {
      let parameters: Record<string, unknown>;
      try {
        parameters = resolveGenerationParameters(job.model, job.parameters, !!ctx.references?.length);
        assertOpenDesignMediaRequestParameters(job.model, parameters, job.prompt);
        if (job.modality === 'image') cloudImageParameters(parameters);
      } catch (error) {
        throw withErrorMeta(error instanceof Error ? error : new Error(String(error)), { upstreamCode: 'invalid_request', errorSource: 'local' });
      }
      const submitKey = job.submitIdempotencyKey ?? job.id;
      const inputs = audio ? [] : await uploadInputs(
        fetcher,
        api,
        headers,
        submitKey,
        ctx,
        resolveOpenDesignUploadConstraints(job, parameters),
      );
      const submitHeaders = mediaSubmitHeaders(ctx.baseUrl, job.id, submitKey);

      try {
        if (audio) {
          const speech = isSpeechModel(job.model);
          const soundEffects = !speech && isSfxModel(job.model);
          const { voice, duration, music_length_ms, ...audioOptions } = parameters;
          const receipt = speech
            ? await sdk.audio.submitSpeech({
                model: job.model.modelId,
                voice: typeof voice === 'string' ? voice.trim() : String(voice ?? ''),
                text: job.prompt,
                parameters: audioOptions,
                idempotencyKey: submitKey,
                headers: submitHeaders,
                signal: ctx.signal,
              })
            : soundEffects
              ? await sdk.audio.submitSoundEffects({
                  model: job.model.modelId,
                  text: job.prompt,
                  parameters: audioOptions,
                  idempotencyKey: submitKey,
                  headers: submitHeaders,
                  signal: ctx.signal,
                })
              : await sdk.audio.submitMusic({
                  model: job.model.modelId,
                  prompt: job.prompt,
                  ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0 && music_length_ms === undefined
                    ? { durationSeconds: duration }
                    : {}),
                  ...(typeof music_length_ms === 'number' ? { musicLengthMs: music_length_ms } : {}),
                  parameters: audioOptions,
                  idempotencyKey: submitKey,
                  headers: submitHeaders,
                  signal: ctx.signal,
                });
          remoteId = receipt.taskId;
        } else if (job.modality === 'image') {
          const wireParameters = { ...cloudImageParameters(parameters) };
          const explicitImages = Array.isArray(wireParameters.images)
            ? (wireParameters.images as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
          delete wireParameters.images;
          const output = wireParameters.output as { aspect_ratio: string; resolution: string } | undefined;
          delete wireParameters.output;
          const size = typeof wireParameters.size === 'string' ? wireParameters.size : undefined;
          delete wireParameters.size;
          const quality = typeof wireParameters.quality === 'string' ? wireParameters.quality : undefined;
          delete wireParameters.quality;

          const allImageIds = inputs.length ? inputs : explicitImages;
          const receipt = allImageIds.length
            ? await sdk.images.submitEdit({
                model: job.model.modelId,
                prompt: job.prompt,
                images: allImageIds.map(assetId => ({ assetId })),
                ...(output ? { output } : {}),
                ...(size ? { size } : {}),
                ...(quality ? { quality } : {}),
                parameters: wireParameters,
                idempotencyKey: submitKey,
                headers: submitHeaders,
                signal: ctx.signal,
              })
            : await sdk.images.submit({
                model: job.model.modelId,
                prompt: job.prompt,
                ...(output ? { output } : {}),
                ...(size ? { size } : {}),
                ...(quality ? { quality } : {}),
                parameters: wireParameters,
                idempotencyKey: submitKey,
                headers: submitHeaders,
                signal: ctx.signal,
              });
          remoteId = receipt.taskId;
        } else {
          const singleVideoInputOnly = modelReferenceLimit(job.model) <= 1;
          const referenceRoles = ctx.references?.map(item => item.role);
          const videoImages = inputs.length
            ? inputs.map((assetId, index) => {
                const explicitRole = referenceRoles?.[index];
                const role: AssetReferenceRole = singleVideoInputOnly
                  ? 'first_frame'
                  : explicitRole && videoReferenceRoles.includes(explicitRole)
                    ? explicitRole
                    : inputs.length === 1
                      ? 'first_frame'
                      : 'reference';
                return { input: { assetId }, role };
              })
            : undefined;
          const receipt = await sdk.videos.submit({
            model: job.model.modelId,
            prompt: job.prompt,
            ...(videoImages ? { images: videoImages } : {}),
            parameters,
            idempotencyKey: submitKey,
            headers: submitHeaders,
            signal: ctx.signal,
          });
          remoteId = receipt.taskId;
        }
      } catch (rawError) {
        const error = toOpenGameProviderError(rawError);
        if (isOfficialProductionBaseUrl(ctx.baseUrl) && error instanceof ProviderError && error.status === 400 && error.upstreamCode === 'invalid_request') {
          if (error.invalidReason === 'model_unavailable') {
            throw new ProviderError(
              'This model is no longer available on OpenDesign Cloud. Refresh models or choose another model.',
              error.status,
              error.upstreamCode,
              error.errorSource,
              error.retryAfterMs,
              error.invalidParam,
              error.invalidReason,
            );
          }
          if (error.invalidReason === 'model_edits_unsupported') {
            throw new ProviderError(
              'This model does not support image editing.',
              error.status,
              error.upstreamCode,
              error.errorSource,
              error.retryAfterMs,
              error.invalidParam,
              error.invalidReason,
            );
          }
          if (error.invalidParam && error.invalidParam !== 'model') {
            throw new ProviderError(
              `OpenDesign Cloud rejected the "${error.invalidParam}" parameter for this model. Adjust your options and try again.`,
              error.status,
              error.upstreamCode,
              error.errorSource,
              error.retryAfterMs,
              error.invalidParam,
              error.invalidReason,
            );
          }
        }
        throw error;
      }
      if (typeof remoteId !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(remoteId)) {
        throw new Error('OpenDesign Cloud did not return a task ID');
      }
      await ctx.progress('submitted', remoteId);
    }

    if (!/^[a-zA-Z0-9_-]{1,180}$/.test(remoteId)) throw new Error('Invalid Cloud task ID');
    const taskUrl = api + `/${audio ? 'audio' : job.modality === 'image' ? 'images' : 'videos'}/tasks/${remoteId}`;

    for (;;) {
      await delay(ctx.pollMs ?? 2000, undefined, { signal: ctx.signal });
      const taskState = await retryRead(
        async () => {
          try {
            if (audio) return await sdk.audio.getTask(remoteId!, { signal: ctx.signal });
            if (job.modality === 'image') return await sdk.images.getTask(remoteId!, { signal: ctx.signal });
            return await sdk.videos.getTask(remoteId!, { signal: ctx.signal });
          } catch (error) {
            throw toOpenGameProviderError(error);
          }
        },
        ctx.signal,
        5,
        () => ctx.progress('reconnecting'),
        () => ctx.progress('generating'),
      );
      ctx.signal.throwIfAborted();
      const raw = taskState.raw;

      if (taskState.status === 'succeeded') {
        if (raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result) && JSON.stringify(raw.result).length <= 2_000_000) {
          await ctx.result?.(raw.result as Record<string, unknown>);
        }
        if (job.modality === 'video') {
          await ctx.progress('downloading');
          try {
            return [await retryRead(async () => {
              const response = await fetcher(taskUrl + '/content', { headers, redirect: 'error', signal: ctx.signal });
              if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
                return new URL(response.headers.get('location')!, taskUrl).href;
              }
              if (!response.ok) {
                const upstreamCode = await readUpstreamErrorCode(response);
                const isExpired = response.status === 410 || upstreamCode === 'video_content_expired' || upstreamCode === 'video_task_not_found';
                throw new ProviderError(`OpenDesign Cloud content HTTP ${response.status}`, response.status, upstreamCode, isExpired ? 'api' : 'download');
              }
              return Buffer.from(await response.arrayBuffer());
            }, ctx.signal, 5, () => ctx.progress('reconnecting'), () => ctx.progress('downloading'))];
          } catch (error) {
            const status = (error as { status?: number }).status;
            const upstreamCode = (error as { upstreamCode?: string }).upstreamCode;
            const errorSource = (error as { errorSource?: string }).errorSource;
            if (errorSource === 'api' && (status === 410 || upstreamCode === 'video_content_expired' || upstreamCode === 'video_task_not_found')) {
              const code = upstreamCode ?? 'video_content_expired';
              await ctx.progress('remote_failed');
              await ctx.result?.({ error: { code } }, true);
              throw withErrorMeta(new Error(`OpenDesign Cloud video content expired (${code}); the remote task is terminal`, { cause: error }), { status, upstreamCode: code, errorSource: 'api' });
            }
            throw error;
          }
        }
        const assets = 'assets' in taskState && Array.isArray(taskState.assets) ? taskState.assets : [];
        const urls = assets
          .map(asset => (asset && typeof asset === 'object' ? (asset as { url?: unknown }).url : undefined))
          .filter((url): url is string => typeof url === 'string');
        if (!urls.length) throw new Error('OpenDesign Cloud completed without media output');
        return urls;
      }
      if (['failed', 'expired', 'cancelled', 'canceled'].includes(taskState.status)) {
        const code = resolveRemoteTaskUpstreamCode(taskState.status, taskState.error, 'expired');
        const retryable = typeof taskState.error?.retryable === 'boolean' ? taskState.error.retryable : undefined;
        await ctx.progress('remote_failed');
        await ctx.result?.({ error: { ...(code ? { code } : {}), ...(retryable !== undefined ? { retryable } : {}) } }, true);
        throw withErrorMeta(
          new Error(`OpenDesign Cloud task ${taskState.status}${code ? ` (${code})` : ''}; the remote task is terminal`),
          { upstreamCode: code, ...(retryable !== undefined ? { retryable } : {}) },
        );
      }
      if (!['queued', 'pending', 'running', 'processing', 'submitted'].includes(taskState.status)) {
        throw new Error('OpenDesign Cloud returned an unknown task status');
      }
      await ctx.progress('generating');
    }
  },
};
