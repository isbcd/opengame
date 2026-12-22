import type { AmrIdentityLookupResponse, AmrIdentityLookupResult } from './amr-identity.ts';
import type { AuthKeyValueCache } from './key-value-cache.ts';

export const MAX_AMR_IDENTITY_CACHE_TTL_SEC = 60;

export function amrIdentityCacheKey(authUserId: string, externalWorkspaceId?: string | null): string {
  // Preserve ordinary keys while distinguishing a literal "default" workspace and embedded delimiters.
  const workspace = externalWorkspaceId || null;
  if (authUserId.includes(':') || workspace === 'default' || workspace?.includes(':')) {
    return `om:amr:tuple:${JSON.stringify([authUserId, workspace])}`;
  }
  return `om:amr:id:${authUserId}:${workspace ?? 'default'}`;
}

export interface LookupOptions {
  externalWorkspaceId?: string | null;
  bypassCache?: boolean;
  strictGame?: boolean;
  signal?: AbortSignal;
}

// A caller owns its wait, never the shared request or its upstream deadline.
async function waitForIdentity(
  lookup: Promise<AmrIdentityLookupResult>,
  signal?: AbortSignal,
): Promise<AmrIdentityLookupResult> {
  if (!signal) return lookup;
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([lookup, promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

type FetchIdentity = (
  authUserId: string,
  options: Pick<LookupOptions, 'externalWorkspaceId' | 'strictGame'>,
) => Promise<AmrIdentityLookupResult>;

export class IdentityLookups {
  private readonly cache?: AuthKeyValueCache;
  // The client fixes the upstream origin and service credential. No end-user credentials go to AMR.
  private readonly pending = new Map<string, Promise<AmrIdentityLookupResult>>();
  private readonly cacheWriters = new Map<string, symbol>();
  private readonly cacheTtlSec: number;
  private readonly fetchIdentity: FetchIdentity;

  constructor(options: { cache?: AuthKeyValueCache; cacheTtlSec?: number }, fetchIdentity: FetchIdentity) {
    this.fetchIdentity = fetchIdentity;
    this.cache = options.cache;
    this.cacheTtlSec = Math.min(
      MAX_AMR_IDENTITY_CACHE_TTL_SEC,
      Math.max(1, Math.floor(options.cacheTtlSec ?? MAX_AMR_IDENTITY_CACHE_TTL_SEC)),
    );
  }

  async lookupIdentity(
    authUserId: string,
    { externalWorkspaceId, bypassCache = false, strictGame = false, signal }: LookupOptions = {},
  ): Promise<AmrIdentityLookupResult> {
    signal?.throwIfAborted();
    const key = JSON.stringify([authUserId, externalWorkspaceId || null, strictGame]);
    const current = this.pending.get(key);
    if (current && !bypassCache) return waitForIdentity(current, signal);

    // Forced reads neither consume nor supply a shared result. Detach older work without cancelling its callers.
    if (bypassCache) this.pending.delete(key);
    const lookup = this.readIdentity(authUserId, { externalWorkspaceId, bypassCache, strictGame });
    if (bypassCache) return waitForIdentity(lookup, signal);
    const shared = lookup.finally(() => {
      if (this.pending.get(key) === shared) this.pending.delete(key);
    });
    this.pending.set(key, shared);
    return waitForIdentity(shared, signal);
  }

  private async readIdentity(
    authUserId: string,
    options: Omit<LookupOptions, 'signal'>,
  ): Promise<AmrIdentityLookupResult> {
    const cacheKey = amrIdentityCacheKey(authUserId, options.externalWorkspaceId);
    if (this.cache && !options.bypassCache && !options.strictGame) {
      const cached = await this.cache.get(cacheKey);
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as AmrIdentityLookupResponse;
          if (parsed?.active === true && parsed.authUserId === authUserId && parsed.workspace &&
              (!options.externalWorkspaceId || parsed.workspace.workspaceId === options.externalWorkspaceId)) {
            return { kind: 'ok', data: parsed };
          }
        } catch {
          await this.cache.del(cacheKey);
        }
      }
    }

    if (!this.cache || options.strictGame) return this.fetchIdentity(authUserId, options);

    // An earlier response must not repopulate the cache after a newer refresh.
    const writer = Symbol();
    this.cacheWriters.set(cacheKey, writer);
    try {
      const result = await this.fetchIdentity(authUserId, options);
      if (this.cacheWriters.get(cacheKey) === writer) {
        if (result.kind === 'ok') {
          await this.cache.set(cacheKey, JSON.stringify(result.data), this.cacheTtlSec);
        } else if (options.bypassCache) {
          await this.cache.del(cacheKey);
        }
      }
      return result;
    } finally {
      if (this.cacheWriters.get(cacheKey) === writer) this.cacheWriters.delete(cacheKey);
    }
  }
}
