import type { CapabilityDefinition } from '../../../shared/capability-registry';
import type { GatewayStatus, Model } from '../../../shared/gateway';
import { isClientCacheEnabled } from '../utils/clientCacheMode';
import { getPrivateSwrIdentity } from './swrCache';
import { getCachedCloudDisklessMode, getCloudAuthHint } from '../utils/cloudRuntime';

export const GATEWAY_CACHE_TTL_MS = 30_000;
const GATEWAY_SESSION_PREFILL_TTL_MS = 5 * 60_000;
const GATEWAY_SESSION_STORAGE_KEY = 'om_gateway_cache_v1';

export type LoadedGateway = { status: GatewayStatus; models: Model[]; catalogRefreshing?: boolean; mode?: 'opendesign' | 'mock'; capabilities?: CapabilityDefinition[] };

type SessionAuthScope = 'local' | 'guest' | `workspace:${string}`;

type StoredGatewayEntry = {
  value: LoadedGateway;
  expiresAt: number;
  prefillUntil: number;
  cloud: boolean;
  authScope: SessionAuthScope;
};

let cacheGeneration = 0;
let cachedGateway: StoredGatewayEntry | null = null;

export function getGatewayAuthScope(): SessionAuthScope | null {
  if (!getCachedCloudDisklessMode()) return 'local';
  const hint = getCloudAuthHint();
  if (hint === 'guest') return 'guest';
  const identity = hint === 'authenticated' ? getPrivateSwrIdentity() : null;
  return identity ? `workspace:${identity}` : null;
}

function readSessionEntry(): StoredGatewayEntry | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(GATEWAY_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredGatewayEntry>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.value ||
      typeof parsed.prefillUntil !== 'number' ||
      typeof parsed.cloud !== 'boolean' ||
      typeof parsed.authScope !== 'string'
    ) {
      window.sessionStorage.removeItem(GATEWAY_SESSION_STORAGE_KEY);
      return null;
    }
    const cloud = getCachedCloudDisklessMode();
    const authScope = getGatewayAuthScope();
    if (!authScope || parsed.cloud !== cloud || parsed.authScope !== authScope || parsed.prefillUntil <= Date.now()) {
      window.sessionStorage.removeItem(GATEWAY_SESSION_STORAGE_KEY);
      return null;
    }
    // Restored session entries are stale-prefill only (expiresAt: 0) so a full page reload always
    // revalidates against the server in the background while avoiding a Frame-0 skeleton flash.
    return {
      value: parsed.value as LoadedGateway,
      expiresAt: 0,
      prefillUntil: parsed.prefillUntil,
      cloud: parsed.cloud,
      authScope: parsed.authScope,
    };
  } catch {
    return null;
  }
}

function writeSessionEntry(entry: StoredGatewayEntry): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(GATEWAY_SESSION_STORAGE_KEY, JSON.stringify({
      value: entry.value,
      prefillUntil: entry.prefillUntil,
      cloud: entry.cloud,
      authScope: entry.authScope,
    }));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function clearSessionEntry(): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(GATEWAY_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function activeEntry(): StoredGatewayEntry | null {
  if (!isClientCacheEnabled()) return null;
  if (cachedGateway) {
    const cloud = getCachedCloudDisklessMode();
    const authScope = getGatewayAuthScope();
    if (!authScope || cachedGateway.cloud !== cloud || cachedGateway.authScope !== authScope) {
      cachedGateway = null;
      clearSessionEntry();
      return null;
    }
    return cachedGateway;
  }
  const restored = readSessionEntry();
  if (restored) cachedGateway = restored;
  return restored;
}

export function getGatewayCacheGeneration(): number {
  return cacheGeneration;
}

/** Returns the last cached gateway snapshot (even if stale) for instant Frame-0 UI prefill. */
export function peekCachedGateway(): LoadedGateway | undefined {
  return activeEntry()?.value;
}

export function getFreshCachedGateway(): LoadedGateway | undefined {
  const entry = activeEntry();
  if (!entry || entry.expiresAt <= Date.now()) return undefined;
  return entry.value;
}

export function saveCachedGateway(
  value: LoadedGateway,
  generation: number,
  scope = getGatewayAuthScope(),
): void {
  if (!isClientCacheEnabled() || generation !== cacheGeneration || !scope || scope !== getGatewayAuthScope()) return;
  const now = Date.now();
  const entry: StoredGatewayEntry = {
    value,
    expiresAt: now + GATEWAY_CACHE_TTL_MS,
    prefillUntil: now + GATEWAY_SESSION_PREFILL_TTL_MS,
    cloud: getCachedCloudDisklessMode(),
    authScope: scope,
  };
  cachedGateway = entry;
  writeSessionEntry(entry);
}

export function clearGatewayCacheState(): void {
  cacheGeneration++;
  cachedGateway = null;
  clearSessionEntry();
}
