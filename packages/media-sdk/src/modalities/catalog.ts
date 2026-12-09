/**
 * Catalog discovery (ADR 0005 native `/models` — never `expand=schema`),
 * unified capability normalization (`models.listNormalized`, `models.describe`, `models.getPublicCatalog`),
 * server-authoritative pricing estimation (`/pricing/estimate`),
 * and asset metadata/content helpers (`/assets/:assetId`).
 */

import {
  describeKnownModel,
  fetchPublicMediaCatalog,
  invalidatePublicCatalogCache,
  normalizeCatalog,
  normalizeMediaModel,
  type FetchPublicCatalogOptions,
  type LoadedPublicCatalog,
  type NormalizedMediaModel,
  type PublicCatalogCacheEntry,
} from '../capabilities/index.ts';
import { isMediaSdkError, MediaSdkError } from '../errors.ts';
import { retryRead, validateTaskId, type ResolvedClientContext } from '../http.ts';
import type {
  AuthProvider,
  DownloadedMedia,
  MediaCatalogModel,
  MediaDownloadOptions,
  MediaModality,
  MediaModelKind,
  MediaRegistry,
  PricingEstimateRequest,
  PricingEstimateResult,
  RemoteMediaAsset,
} from '../types.ts';

export type ListModelsOptions = {
  readonly includeAudio?: boolean;
  readonly kind?: MediaModelKind | readonly MediaModelKind[];
  readonly enabledOnly?: boolean;
  /** Override client-level registry when patching missing audio/3D/World metadata (`false` disables patching). */
  readonly registry?: MediaRegistry | false;
  readonly headers?: Record<string, string>;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly maxResponseBytes?: number;
  readonly maxAttempts?: number;
};

export type ListNormalizedModelsOptions = ListModelsOptions & {
  /** Filter results by high-level modality (`image` | `video` | `audio` | `3d` | `world`). */
  readonly modality?: MediaModality | readonly MediaModality[];
  /**
   * Also fetch live `GET /api/v1/public/media/catalog` (cached 5 min by default, falls back to baked-in snapshot)
   * to pick up newly launched AMR models/parameters/pricing without upgrading SDK.
   * Defaults to `false` (uses fast zero-latency baked-in AMR snapshot).
   */
  readonly livePublicCatalog?: boolean;
  readonly publicCatalogOptions?: Omit<FetchPublicCatalogOptions, 'origin' | 'fetcher'>;
};

export type DescribeModelOptions = Omit<ListNormalizedModelsOptions, 'kind' | 'modality'> & {
  /**
   * When true, falls back to the synced AMR snapshot if `modelId` is not present in the
   * authenticated `/models` response (e.g. upcoming `hy-3d-3.6` or unentitled preview).
   */
  readonly allowSnapshotFallback?: boolean;
};

const MODEL_CATALOG_STALE_ERROR_CODES = new Set(['model_not_found', 'model_unavailable']);

function isModelCatalogInvalidationError(err: unknown): boolean {
  if (!isMediaSdkError(err)) return false;
  return (
    MODEL_CATALOG_STALE_ERROR_CODES.has(err.code)
    || err.invalidReason === 'model_unavailable'
    || err.invalidReason === 'model_not_found'
  );
}

export function createCatalogNamespaces(ctx: ResolvedClientContext) {
  const clientPublicCatalogCache = new Map<string, PublicCatalogCacheEntry>();

  const invalidateCache = (options?: { readonly cacheKey?: string }): boolean => {
    if (options?.cacheKey) {
      const removedClient = invalidatePublicCatalogCache(undefined, {
        cache: clientPublicCatalogCache,
        cacheKey: options.cacheKey,
      });
      const removedGlobal = invalidatePublicCatalogCache(undefined, {
        cacheKey: options.cacheKey,
      });
      return removedClient || removedGlobal;
    }
    const removedClient = invalidatePublicCatalogCache(ctx.originBase, {
      cache: clientPublicCatalogCache,
    });
    const removedGlobalBase = invalidatePublicCatalogCache(ctx.originBase);
    const removedGlobalOrigin =
      ctx.origin !== ctx.originBase ? invalidatePublicCatalogCache(ctx.origin) : false;
    return removedClient || removedGlobalBase || removedGlobalOrigin;
  };

  const listModels = async (options: ListModelsOptions = {}): Promise<MediaCatalogModel[]> => {
    const includeAudio = options.includeAudio ?? true;
    const path = includeAudio ? '/models?include_audio=true' : '/models';
    let data: { models?: unknown };
    try {
      const response = await retryRead(
        () =>
          ctx.apiJson<{ models?: unknown }>(path, {
            method: 'GET',
            headers: options.headers,
            signal: options.signal,
            timeoutMs: options.timeoutMs ?? 20_000,
            deadlineAt: options.deadlineAt,
            auth: options.auth,
            workspaceId: options.workspaceId,
            scopeKey: options.scopeKey,
            maxResponseBytes: options.maxResponseBytes,
          }),
        {
          maxAttempts: Math.max(1, options.maxAttempts ?? 3),
          signal: options.signal,
          deadlineAt: options.deadlineAt,
          verifyBeforeRetry: ctx.options.verifyBeforeRetry,
        },
      );
      data = response.data;
    } catch (err) {
      if (isModelCatalogInvalidationError(err)) {
        invalidateCache();
      }
      throw err;
    }
    if (!Array.isArray(data?.models)) {
      throw new MediaSdkError('OpenDesign Media API /models response did not contain a models array', {
        code: 'invalid_catalog_response',
        source: 'api',
      });
    }

    const activeRegistry = options.registry === false ? undefined : (options.registry ?? ctx.options.registry);
    const kindFilter = options.kind
      ? new Set(Array.isArray(options.kind) ? options.kind : [options.kind])
      : undefined;

    const results: MediaCatalogModel[] = [];
    for (const raw of data.models) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as MediaCatalogModel;
      if (typeof entry.model !== 'string' || typeof entry.kind !== 'string') continue;
      if (options.enabledOnly !== false && entry.enabled === false) continue;
      if (kindFilter && !kindFilter.has(entry.kind)) continue;
      const normalized: MediaCatalogModel = {
        ...entry,
        capabilities:
          entry.capabilities && typeof entry.capabilities === 'object' && !Array.isArray(entry.capabilities)
            ? entry.capabilities
            : {},
      };
      results.push(activeRegistry ? activeRegistry.patchCatalogModel(normalized) : normalized);
    }
    return results;
  };

  const getModel = async (
    modelId: string,
    options: Omit<ListModelsOptions, 'kind'> = {},
  ): Promise<MediaCatalogModel | undefined> => {
    const models = await listModels(options);
    return models.find(item => item.model === modelId);
  };

  const getPublicCatalog = (
    options: Omit<FetchPublicCatalogOptions, 'origin' | 'fetcher'> = {},
  ): Promise<LoadedPublicCatalog> => {
    const hasCustomHeaders = options.headers !== undefined && Object.keys(options.headers).length > 0;
    const useClientCache = !options.cache && !options.cacheKey && !hasCustomHeaders;
    return fetchPublicMediaCatalog({
      ...options,
      origin: ctx.originBase,
      fetcher: ctx.fetcher,
      ...(useClientCache ? { cache: clientPublicCatalogCache } : {}),
    });
  };

  const listNormalized = async (
    options: ListNormalizedModelsOptions = {},
  ): Promise<NormalizedMediaModel[]> => {
    let rawModels: MediaCatalogModel[];
    let loadedPublic: LoadedPublicCatalog | undefined;
    try {
      [rawModels, loadedPublic] = await Promise.all([
        listModels(options),
        options.livePublicCatalog
          ? getPublicCatalog({
              signal: options.signal,
              ...(options.publicCatalogOptions ?? {}),
            })
          : Promise.resolve(undefined),
      ]);
    } catch (err) {
      if (isModelCatalogInvalidationError(err)) {
        invalidateCache(
          options.publicCatalogOptions?.cacheKey ? { cacheKey: options.publicCatalogOptions.cacheKey } : undefined,
        );
      }
      throw err;
    }
    const normalizeRegistry = options.registry === false ? false : (options.registry ?? ctx.options.registry);
    const normalized = normalizeCatalog(rawModels, {
      publicByModel: loadedPublic?.byModel,
      registry: normalizeRegistry,
      authenticated: true,
    });
    if (!options.modality) return normalized;
    const modFilter = new Set(Array.isArray(options.modality) ? options.modality : [options.modality]);
    return normalized.filter(m => modFilter.has(m.modality));
  };

  const describe = async (
    modelId: string,
    options: DescribeModelOptions = {},
  ): Promise<NormalizedMediaModel | undefined> => {
    let rawModel: MediaCatalogModel | undefined;
    let loadedPublic: LoadedPublicCatalog | undefined;
    try {
      [rawModel, loadedPublic] = await Promise.all([
        getModel(modelId, options),
        options.livePublicCatalog
          ? getPublicCatalog({
              signal: options.signal,
              ...(options.publicCatalogOptions ?? {}),
            })
          : Promise.resolve(undefined),
      ]);
    } catch (err) {
      if (isModelCatalogInvalidationError(err)) {
        invalidateCache(
          options.publicCatalogOptions?.cacheKey ? { cacheKey: options.publicCatalogOptions.cacheKey } : undefined,
        );
      }
      throw err;
    }
    const normalizeRegistry = options.registry === false ? false : (options.registry ?? ctx.options.registry);
    if (rawModel) {
      return normalizeMediaModel(rawModel, {
        publicModel: loadedPublic?.byModel.get(modelId),
        registry: normalizeRegistry,
        authenticated: true,
      });
    }
    if (options.allowSnapshotFallback) {
      const pubModel = loadedPublic?.byModel.get(modelId);
      if (pubModel) {
        return normalizeMediaModel(
          {
            model: pubModel.model,
            kind: pubModel.kind as MediaModelKind,
            capabilities: {},
          },
          {
            publicModel: pubModel,
            registry: normalizeRegistry,
            authenticated: false,
          },
        );
      }
      return describeKnownModel(modelId, { registry: normalizeRegistry });
    }
    return undefined;
  };

  const estimatePricing = async (request: PricingEstimateRequest): Promise<PricingEstimateResult> => {
    if (!request.model?.trim()) {
      throw new MediaSdkError('pricing.estimate requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'model',
      });
    }
    const payload: Record<string, unknown> = {
      model: request.model.trim(),
      ...(request.operation !== undefined ? { operation: request.operation } : {}),
      ...(request.taskOperation !== undefined ? { task_operation: request.taskOperation } : {}),
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      ...(request.size !== undefined ? { size: request.size } : {}),
      ...(request.resolution !== undefined ? { resolution: request.resolution } : {}),
      ...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
      ...(request.duration !== undefined ? { duration: request.duration } : {}),
      ...(request.inputImages !== undefined ? { input_images: request.inputImages } : {}),
      ...(request.hasVideoInput !== undefined ? { has_video_input: request.hasVideoInput } : {}),
      ...(request.audio !== undefined ? { audio: request.audio } : {}),
      ...(request.quality !== undefined ? { quality: request.quality } : {}),
      ...(request.webSearch !== undefined ? { web_search: request.webSearch } : {}),
      ...(request.highThinking !== undefined ? { high_thinking: request.highThinking } : {}),
      ...(request.inputCharacters !== undefined ? { input_characters: request.inputCharacters } : {}),
      ...(request.audioDurationMillis !== undefined ? { audio_duration_millis: request.audioDurationMillis } : {}),
    };
    let data: {
      credits?: unknown;
      exact?: unknown;
      is_estimate?: unknown;
      range?: unknown;
    };
    try {
      const response = await retryRead(
        () =>
          ctx.apiJson<{
            credits?: unknown;
            exact?: unknown;
            is_estimate?: unknown;
            range?: unknown;
          }>('/pricing/estimate', {
            method: 'POST',
            headers: request.headers,
            body: JSON.stringify(payload),
            signal: request.signal,
            timeoutMs: request.timeoutMs ?? 15_000,
            deadlineAt: request.deadlineAt,
            auth: request.auth,
            workspaceId: request.workspaceId,
            scopeKey: request.scopeKey,
            maxResponseBytes: request.maxResponseBytes,
          }),
        {
          maxAttempts: 2,
          signal: request.signal,
          deadlineAt: request.deadlineAt,
          verifyBeforeRetry: ctx.options.verifyBeforeRetry,
        },
      );
      data = response.data;
    } catch (err) {
      if (isModelCatalogInvalidationError(err)) {
        invalidateCache();
      }
      throw err;
    }
    if (typeof data.credits !== 'number' || !Number.isFinite(data.credits)) {
      throw new MediaSdkError('OpenDesign Media API /pricing/estimate returned an invalid credits value', {
        code: 'invalid_pricing_response',
        source: 'api',
      });
    }
    return {
      credits: data.credits,
      exact: data.exact === true,
      isEstimate: data.is_estimate !== false,
      range: data.range === true,
    };
  };

  const getAsset = async (
    assetId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly deadlineAt?: number;
      readonly auth?: AuthProvider;
      readonly workspaceId?: string;
      readonly scopeKey?: string;
      readonly headers?: Record<string, string>;
      readonly maxResponseBytes?: number;
    } = {},
  ): Promise<RemoteMediaAsset> => {
    const id = validateTaskId(assetId, 'assetId');
    const { data } = await retryRead(
      () =>
        ctx.apiJson<RemoteMediaAsset>(`/assets/${encodeURIComponent(id)}`, {
          method: 'GET',
          headers: options.headers,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          deadlineAt: options.deadlineAt,
          auth: options.auth,
          workspaceId: options.workspaceId,
          scopeKey: options.scopeKey,
          maxResponseBytes: options.maxResponseBytes,
        }),
      {
        maxAttempts: 3,
        signal: options.signal,
        deadlineAt: options.deadlineAt,
        verifyBeforeRetry: ctx.options.verifyBeforeRetry,
      },
    );
    return data;
  };

  const downloadAsset = async (
    assetId: string,
    options: MediaDownloadOptions = {},
  ): Promise<DownloadedMedia> => {
    const id = validateTaskId(assetId, 'assetId');
    return ctx.downloadBytes(`${ctx.mediaApiBase}/assets/${encodeURIComponent(id)}/content`, {
      authenticated: true,
      range: options.range,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      deadlineAt: options.deadlineAt,
      maxBytes: options.maxBytes,
      auth: options.auth,
      workspaceId: options.workspaceId,
      scopeKey: options.scopeKey,
      onProgress: options.onProgress,
    });
  };

  const deleteAsset = async (
    assetId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly deadlineAt?: number;
      readonly auth?: AuthProvider;
      readonly workspaceId?: string;
      readonly scopeKey?: string;
      readonly headers?: Record<string, string>;
    } = {},
  ): Promise<void> => {
    const id = validateTaskId(assetId, 'assetId');
    await retryRead(
      () =>
        ctx.apiJson<undefined>(`/assets/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: options.headers,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          deadlineAt: options.deadlineAt,
          auth: options.auth,
          workspaceId: options.workspaceId,
          scopeKey: options.scopeKey,
          allowEmptyBody: true,
        }),
      {
        maxAttempts: 3,
        signal: options.signal,
        deadlineAt: options.deadlineAt,
        verifyBeforeRetry: ctx.options.verifyBeforeRetry,
      },
    );
  };

  return {
    models: {
      list: listModels,
      get: getModel,
      getPublicCatalog,
      listNormalized,
      describe,
      invalidateCache,
    },
    pricing: {
      estimate: estimatePricing,
    },
    assets: {
      get: getAsset,
      download: downloadAsset,
      delete: deleteAsset,
    },
  };
}
