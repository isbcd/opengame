/**
 * Runtime-agnostic reader for AMR's public catalog (`GET /api/v1/public/media/catalog`).
 *
 * Zero auth required, CDN-cacheable, with in-memory TTL caching and automatic fallback
 * to the baked-in frozen `AMR_PUBLIC_CATALOG_SNAPSHOT` when offline or unreachable.
 */

import { MediaSdkError } from '../errors.ts';
import { OFFICIAL_AMR_ORIGIN } from '../http.ts';
import { AMR_PUBLIC_CATALOG_SNAPSHOT } from './snapshot.generated.ts';
import { canonicalModelKind } from './taxonomy.ts';
import type {
  AmrPublicCatalogSnapshot,
  AmrSnapshotModel,
  FetchPublicCatalogOptions,
  PublicCatalogModel,
  PublicMediaCatalogResponse,
} from './types.ts';

export type LoadedPublicCatalog = {
  readonly catalogVersion: string;
  readonly models: readonly PublicCatalogModel[];
  readonly byModel: ReadonlyMap<string, PublicCatalogModel>;
  readonly source: 'live' | 'cache' | 'snapshot';
  readonly fetchedAt: number;
};

type CacheEntry = {
  readonly expiresAt: number;
  readonly value: LoadedPublicCatalog;
};

const publicCatalogCache = new Map<string, CacheEntry>();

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
  snapshot: AmrPublicCatalogSnapshot = AMR_PUBLIC_CATALOG_SNAPSHOT,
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

/** Clear the in-memory public catalog cache (useful in tests or forced refresh flows). */
export function clearPublicCatalogCache(origin?: string): void {
  if (!origin) {
    publicCatalogCache.clear();
    return;
  }
  publicCatalogCache.delete(origin.replace(/\/+$/, ''));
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
 * Uses an in-memory TTL cache (default 5 min) and falls back gracefully to `AMR_PUBLIC_CATALOG_SNAPSHOT`
 * unless `fallbackToSnapshot: false` is specified.
 */
export async function fetchPublicMediaCatalog(
  options: FetchPublicCatalogOptions = {},
): Promise<LoadedPublicCatalog> {
  const origin = (options.origin ?? OFFICIAL_AMR_ORIGIN).replace(/\/+$/, '');
  const cacheTtlMs = options.cacheTtlMs ?? 300_000;
  const now = Date.now();

  if (!options.forceRefresh && cacheTtlMs > 0) {
    const cached = publicCatalogCache.get(origin);
    if (cached && cached.expiresAt > now) {
      return { ...cached.value, source: 'cache' };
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
    };
    if (cacheTtlMs > 0) {
      publicCatalogCache.set(origin, { expiresAt: loaded.fetchedAt + cacheTtlMs, value: loaded });
    }
    return loaded;
  } catch (err) {
    if (options.signal?.aborted || options.fallbackToSnapshot === false) {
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
    return getSnapshotPublicCatalog();
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
