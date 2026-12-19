import { mergedSiteOrigins } from '../infra/merged-site.ts';
import { gameShelf } from '../../gateway/cloud/shelf/client.ts';
import type { AppConfig } from '../infra/config.ts';
import { resolveCorsAllowedOrigins } from '../infra/storage.ts';

export function resolveApiCorsAllowedOrigins(
  config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'> & Partial<Pick<AppConfig, 'APP_MERGED_SITE_ORIGIN'>>,
): string[] {
  return resolveCorsAllowedOrigins(
    config.APP_PUBLIC_ORIGIN,
    // The merged host serves the Studio under a path prefix and calls the API like the application origin does.
    [config.PREVIEW_PUBLIC_ORIGIN, ...mergedSiteOrigins(config.APP_MERGED_SITE_ORIGIN)]
      .filter((origin): origin is string => Boolean(origin)),
  );
}

export { normalizeHostForOrigin, resolveIncomingRequestHost } from '../infra/request-host.ts';

/**
 * The isolated preview origin, when it is a host of its own: project previews, game play and cloud Design Studio files
 * are served there, away from the session cookie. Null when it is unset or the app's own host.
 */
export function isolatedPreviewOrigin(config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>): URL | null {
  const preview = config.PREVIEW_PUBLIC_ORIGIN ? new URL(config.PREVIEW_PUBLIC_ORIGIN) : null;
  return preview && preview.origin !== new URL(config.APP_PUBLIC_ORIGIN).origin ? preview : null;
}

/**
 * Whether the cloud serves Design Studio (OPEND-6489): it needs Shelf for the files, PostgreSQL for the records and
 * the isolated preview origin for the pages, which run the projects' own scripts. Without any of them it stays off.
 */
export function cloudDesignStudioEnabled(config: Pick<AppConfig, 'APP_PUBLIC_ORIGIN' | 'PREVIEW_PUBLIC_ORIGIN'>, hasDb: boolean): boolean {
  return hasDb && Boolean(gameShelf()) && Boolean(isolatedPreviewOrigin(config));
}
