import { gameShelf } from '../../gateway/cloud/shelf/client.ts';
import type { AppConfig } from '../infra/config.ts';
import { resolveCorsAllowedOrigins } from '../infra/storage.ts';

export function resolveApiCorsAllowedOrigins(
  config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>,
): string[] {
  return resolveCorsAllowedOrigins(
    config.APP_PUBLIC_ORIGIN,
    config.PREVIEW_PUBLIC_ORIGIN ? [config.PREVIEW_PUBLIC_ORIGIN] : [],
  );
}

export function resolveIncomingRequestHost(request: Request, trustProxyHops: number): string {
  if (trustProxyHops > 0) {
    const forwardedHost = request.headers.get('x-forwarded-host');
    if (forwardedHost) {
      const first = forwardedHost.split(',')[0]?.trim().toLowerCase();
      if (first) return first;
    }
  }
  const hostHeader = request.headers.get('host')?.trim().toLowerCase();
  if (hostHeader) return hostHeader;
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    // fail-open: A malformed URL cannot match either isolated host.
    return '';
  }
}

export function normalizeHostForOrigin(rawHost: string, expectedOrigin: URL): string {
  const lower = rawHost.trim().toLowerCase();
  if (expectedOrigin.protocol === 'https:' && lower.endsWith(':443')) {
    return lower.slice(0, -4);
  }
  if (expectedOrigin.protocol === 'http:' && lower.endsWith(':80')) {
    return lower.slice(0, -3);
  }
  return lower;
}

/**
 * The isolated preview origin, when it is a host of its own: project previews, game play and cloud Design Studio files
 * are served there, away from the session cookie. Null when it is unset or the app's own host.
 */
export function isolatedPreviewOrigin(config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>): URL | null {
  const preview = config.PREVIEW_PUBLIC_ORIGIN ? new URL(config.PREVIEW_PUBLIC_ORIGIN) : null;
  return preview && preview.origin !== new URL(config.APP_PUBLIC_ORIGIN).origin ? preview : null;
}

/**
 * Whether `opengame-api` is configured to delegate Design Studio to the independent `opendesign-api` service
 * via Contract 2 (`OPENDESIGN_INTERNAL_BASE_URL` + `OPENDESIGN_SUPERAGENT_SERVICE_TOKEN`).
 */
export function externalOpenDesignConfigured(
  config: Partial<Pick<AppConfig, 'OPENDESIGN_INTERNAL_BASE_URL' | 'OPENDESIGN_SUPERAGENT_SERVICE_TOKEN'>>,
): boolean {
  return Boolean(config.OPENDESIGN_INTERNAL_BASE_URL && config.OPENDESIGN_SUPERAGENT_SERVICE_TOKEN);
}

/**
 * Whether the cloud serves Design Studio (OPEND-6489): either via the independent `opendesign-api` service
 * (Contract 2), or via legacy in-repo Shelf + PostgreSQL + isolated preview origin.
 */
export function cloudDesignStudioEnabled(
  config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'> &
    Partial<Pick<AppConfig, 'OPENDESIGN_INTERNAL_BASE_URL' | 'OPENDESIGN_SUPERAGENT_SERVICE_TOKEN'>>,
  hasDb: boolean,
): boolean {
  if (externalOpenDesignConfigured(config)) return true;
  return hasDb && Boolean(gameShelf()) && Boolean(isolatedPreviewOrigin(config));
}
