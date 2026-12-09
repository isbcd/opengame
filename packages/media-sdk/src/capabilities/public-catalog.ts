/**
 * Runtime-agnostic reader for AMR's public catalog (`GET /api/v1/public/media/catalog`).
 *
 * Zero auth required, CDN-cacheable, with in-memory TTL caching and automatic fallback
 * to the baked-in frozen `AMR_PUBLIC_CATALOG_SNAPSHOT` when offline or unreachable.
 */

import { MediaSdkError, redactSecrets } from '../errors.ts';
import { OFFICIAL_AMR_ORIGIN } from '../http.ts';
import { getAmrPublicCatalogSnapshot } from './snapshot.generated.ts';
import { canonicalModelKind } from './taxonomy.ts';
import type {
  AmrPublicCatalogSnapshot,
  AmrSnapshotModel,
  FetchPublicCatalogOptions,
  InvalidatePublicCatalogCacheOptions,
  LoadedPublicCatalog,
  PublicCatalogCacheEntry,
  PublicCatalogModel,
  PublicMediaCatalogResponse,
} from './types.ts';

export type { InvalidatePublicCatalogCacheOptions, LoadedPublicCatalog, PublicCatalogCacheEntry };

/** Maximum number of origins/keys retained in the default module-global LRU catalog cache. */
export const PUBLIC_CATALOG_CACHE_MAX_ENTRIES = 64;

const publicCatalogCache = new Map<string, PublicCatalogCacheEntry>();

function normalizeCatalogOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Convert a baked-in `AmrSnapshotModel` into a `PublicCatalogModel` shape for uniform lookup. */
export function snapshotModelToPublicModel(entry: AmrSnapshotModel): PublicCatalogModel {
  return {
    model: entry.model,
    ...(entry.name ? { name: entry.name } : {}),
    kind: entry.kind,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.llmDescription ? { llm_description: entry.llmDescription } : {}),
    ...(entry.recommendedCapabilities ? { recommended_capabilities: entry.recommendedCapabilities } : {}),
    ...(entry.endpoints ? { endpoints: entry.endpoints } : {}),
    ...(entry.limits ? { limits: entry.limits } : {}),
    ...(entry.pricing ? { pricing: entry.pricing } : {}),
    ...(entry.voicesCount !== undefined ? { voices_count: entry.voicesCount } : {}),
    ...(entry.inputSchema ? { input_schema: entry.inputSchema } : {}),
  };
}

/** Build a `LoadedPublicCatalog` purely from the baked-in snapshot (zero network). */
export function getSnapshotPublicCatalog(
  snapshot: AmrPublicCatalogSnapshot = getAmrPublicCatalogSnapshot(),
): LoadedPublicCatalog {
  const models: PublicCatalogModel[] = [];
  const byModel = new Map<string, PublicCatalogModel>();
  for (const entry of Object.values(snapshot.models)) {
    const pub = snapshotModelToPublicModel(entry);
    models.push(pub);
    byModel.set(entry.model, pub);
  }
  return {
    catalogVersion: snapshot.catalogVersion,
    models,
    byModel,
    source: 'snapshot',
    fetchedAt: Date.parse(snapshot.syncedAt) || 0,
  };
}

/**
 * Invalidate a single origin (or explicit `cacheKey`) from the public catalog cache,
 * or clear the entire target cache when neither `origin` nor `options.cacheKey` is supplied.
 *
 * Returns `true` if at least one cached entry was removed, `false` otherwise.
 */
export function invalidatePublicCatalogCache(
  origin?: string,
  options?: InvalidatePublicCatalogCacheOptions,
): boolean {
  const targetCache = options?.cache ?? publicCatalogCache;
  const explicitKey =
    typeof options?.cacheKey === 'string' && options.cacheKey.length > 0 ? options.cacheKey : undefined;

  if (explicitKey !== undefined) {
    return targetCache.delete(explicitKey);
  }

  if (origin !== undefined) {
    const normalized = normalizeCatalogOrigin(origin);
    if (normalized.length === 0) {
      return targetCache.delete(origin);
    }
    let removed = targetCache.delete(normalized);
    if (origin !== normalized && targetCache.delete(origin)) {
      removed = true;
    }
    return removed;
  }

  const hadEntries = targetCache.size > 0;
  targetCache.clear();
  return hadEntries;
}

/** Clear the in-memory public catalog cache (useful in tests or forced refresh flows). */
export function clearPublicCatalogCache(origin?: string): void {
  if (!origin) {
    publicCatalogCache.clear();
    return;
  }
  publicCatalogCache.delete(origin);
  publicCatalogCache.delete(normalizeCatalogOrigin(origin));
}

function normalizePublicCatalogResponse(raw: unknown): PublicMediaCatalogResponse {
  if (!isRecord(raw) || !Array.isArray(raw.models)) {
    throw new MediaSdkError('OpenDesign public media catalog response did not contain a models array', {
      code: 'invalid_public_catalog',
      source: 'api',
    });
  }
  const models: PublicCatalogModel[] = [];
  for (const item of raw.models) {
    if (!isRecord(item) || typeof item.model !== 'string' || typeof item.kind !== 'string') continue;
    models.push({
      ...item,
      model: item.model,
      kind: canonicalModelKind(item.kind),
    } as PublicCatalogModel);
  }
  return {
    ...(typeof raw.catalog_version === 'string' ? { catalog_version: raw.catalog_version } : {}),
    models,
  };
}

/**
 * Fetch the public AMR media catalog (`GET /api/v1/public/media/catalog`) with zero auth.
 * Uses an in-memory TTL cache (default 5 min) with Stale-While-Revalidate fallback:
 * expired entries are retained until revalidation succeeds so transient upstream failures
 * serve the last-good live catalog (`source: 'live', stale: true`) rather than regressing
 * to the bundled snapshot. Falls back to `AMR_PUBLIC_CATALOG_SNAPSHOT` only when no prior
 * live entry exists in cache (unless `fallbackToSnapshot: false` is specified).
 */
export async function fetchPublicMediaCatalog(
  options: FetchPublicCatalogOptions = {},
): Promise<LoadedPublicCatalog> {
  const origin = normalizeCatalogOrigin(options.origin ?? OFFICIAL_AMR_ORIGIN);
  const cacheTtlMs = options.cacheTtlMs ?? 300_000;
  const now = Date.now();

  const hasCustomFetcher = options.fetcher !== undefined;
  const hasCustomHeaders = options.headers !== undefined && Object.keys(options.headers).length > 0;
  const explicitCacheKey =
    typeof options.cacheKey === 'string' && options.cacheKey.length > 0 ? options.cacheKey : undefined;

  // Bypass the module-global cache whenever a custom fetcher or custom headers are supplied,
  // unless the caller explicitly provides a dedicated `cache` Map or explicit `cacheKey`.
  const targetCache: Map<string, PublicCatalogCacheEntry> | undefined =
    cacheTtlMs <= 0
      ? undefined
      : options.cache
        ? options.cache
        : (!hasCustomFetcher && !hasCustomHeaders) || explicitCacheKey !== undefined
          ? publicCatalogCache
          : undefined;
  const cacheKey = explicitCacheKey ?? origin;

  // Serve fresh entries immediately; retain expired entries for SWR fallback if revalidation fails.
  if (!options.forceRefresh && targetCache) {
    const cached = targetCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU recency order
      targetCache.delete(cacheKey);
      targetCache.set(cacheKey, cached);
      return {
        catalogVersion: cached.value.catalogVersion,
        models: cached.value.models,
        byModel: cached.value.byModel,
        source: 'cache',
        fetchedAt: cached.value.fetchedAt,
        stale: false,
      };
    }
  }

  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const url = `${origin}/api/v1/public/media/catalog`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Public catalog request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      controller.abort(options.signal.reason);
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(options.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new MediaSdkError(`Public media catalog returned HTTP ${response.status}`, {
        code: 'public_catalog_http_error',
        source: 'api',
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }
    const json = (await response.json()) as unknown;
    const parsed = normalizePublicCatalogResponse(json);
    const byModel = new Map<string, PublicCatalogModel>();
    for (const model of parsed.models) {
      byModel.set(model.model, model);
    }
    const loaded: LoadedPublicCatalog = {
      catalogVersion: parsed.catalog_version ?? 'unknown',
      models: parsed.models,
      byModel,
      source: 'live',
      fetchedAt: Date.now(),
      stale: false,
    };
    if (targetCache) {
      if (targetCache.has(cacheKey)) {
        targetCache.delete(cacheKey);
      }
      targetCache.set(cacheKey, { expiresAt: loaded.fetchedAt + cacheTtlMs, value: loaded });
      if (targetCache === publicCatalogCache) {
        while (publicCatalogCache.size > PUBLIC_CATALOG_CACHE_MAX_ENTRIES) {
          const oldestKey = publicCatalogCache.keys().next().value;
          if (oldestKey === undefined) break;
          publicCatalogCache.delete(oldestKey);
        }
      }
    }
    return loaded;
  } catch (err) {
    if (options.signal?.aborted) {
      if (err instanceof MediaSdkError) throw err;
      throw new MediaSdkError(
        `Failed to fetch public media catalog: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'public_catalog_fetch_failed',
          source: 'api',
          retryable: true,
          cause: err,
        },
      );
    }

    const staleReason = redactSecrets(err instanceof Error ? err.message : String(err));

    // Stale-While-Revalidate: re-read cache so explicit invalidation during an in-flight
    // fetch is honored; otherwise prefer the retained last-good live entry over bundled snapshot.
    const staleEntry = targetCache?.get(cacheKey);
    if (staleEntry && staleEntry.value.source !== 'snapshot') {
      // Refresh LRU recency without extending expiresAt so future calls still attempt revalidation.
      targetCache!.delete(cacheKey);
      targetCache!.set(cacheKey, staleEntry);
      return {
        catalogVersion: staleEntry.value.catalogVersion,
        models: staleEntry.value.models,
        byModel: staleEntry.value.byModel,
        source: 'live',
        fetchedAt: staleEntry.value.fetchedAt,
        stale: true,
        staleReason,
      };
    }

    if (options.fallbackToSnapshot === false) {
      if (err instanceof MediaSdkError) throw err;
      throw new MediaSdkError(
        `Failed to fetch public media catalog: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'public_catalog_fetch_failed',
          source: 'api',
          retryable: true,
          cause: err,
        },
      );
    }

    return {
      ...getSnapshotPublicCatalog(),
      source: 'snapshot',
      stale: true,
      staleReason,
    };
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
