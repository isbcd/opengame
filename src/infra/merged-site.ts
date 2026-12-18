/**
 * Merged-site switches: serving this application under another host's path prefix (for example
 * `https://open-design.ai/studio/`). The gateway on that host translates the prefixed paths back to the internal ones
 * and marks each request it forwards with a trusted header; only those requests get the public base. Unset, or for any
 * other request, nothing changes.
 *
 * The trusted header's name and its check live only here so the platform contract can change in one place.
 */
import { z } from 'zod';
import {
  apiPath,
  assetPath,
  createPublicBase,
  isAssetPath,
  isAuthPath,
  isPublicBasePrefix,
  isSiteApiPath,
  renderPublicBaseMeta,
  toPublic,
  type PublicBase,
} from '../../shared/public-base.ts';
import { APP_COMMIT, normalizeAppCommit } from '../../shared/build-info.ts';

/**
 * Set by the merged host's gateway after it validated the Host and proxy chain, and stripped from client requests.
 * Its value is the merged host origin.
 */
export const MERGED_SITE_ORIGIN_HEADER = 'x-od-public-origin';

/** An unset or empty variable takes the default; the parsed value is always a valid prefix. */
const prefixEnv = (fallback: string): z.ZodType<string, string | undefined> => z.preprocess(
  value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().default(fallback).refine(isPublicBasePrefix, 'must be a root-relative path prefix such as /studio'),
);

export const mergedSiteEnvSchema = {
  /** Merged host origin, such as `https://open-design.ai`. Unset turns every other merged-site switch off. */
  APP_MERGED_SITE_ORIGIN: z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().url().optional(),
  ),
  APP_MERGED_SITE_PAGE_PREFIX: prefixEnv('/studio'),
  APP_MERGED_SITE_API_PREFIX: prefixEnv('/studio/_api/site'),
  APP_MERGED_SITE_AUTH_PREFIX: prefixEnv('/studio/_api/game'),
  /** The build segment is appended per deployment. */
  APP_MERGED_SITE_ASSET_PREFIX: prefixEnv('/studio-assets/game'),
  APP_MERGED_SITE_SESSION_PATH: prefixEnv('/studio'),
};

export interface MergedSiteConfig {
  readonly APP_PUBLIC_ORIGIN: string;
  readonly APP_COMMIT?: string;
  readonly TRUST_PROXY_HOPS: number;
  readonly APP_MERGED_SITE_ORIGIN?: string;
  readonly APP_MERGED_SITE_PAGE_PREFIX: string;
  readonly APP_MERGED_SITE_API_PREFIX: string;
  readonly APP_MERGED_SITE_AUTH_PREFIX: string;
  readonly APP_MERGED_SITE_ASSET_PREFIX: string;
  readonly APP_MERGED_SITE_SESSION_PATH: string;
}

/** Startup validation; throws `INVALID_CONFIG` errors like the rest of the configuration. */
export function validateMergedSiteConfig(config: MergedSiteConfig, productionCloud: boolean): void {
  if (!config.APP_MERGED_SITE_ORIGIN) return;
  const url = new URL(config.APP_MERGED_SITE_ORIGIN);
  if (url.origin !== config.APP_MERGED_SITE_ORIGIN.replace(/\/$/, '') || url.username || url.password) {
    throw new Error('INVALID_CONFIG: APP_MERGED_SITE_ORIGIN must be an origin such as https://open-design.ai, without a path or credentials.');
  }
  if (url.protocol !== 'https:' && (productionCloud || url.protocol !== 'http:')) {
    throw new Error('INVALID_CONFIG: APP_MERGED_SITE_ORIGIN must use https (http is accepted outside production for local proxies).');
  }
  if (url.origin === new URL(config.APP_PUBLIC_ORIGIN).origin) {
    throw new Error('INVALID_CONFIG: APP_MERGED_SITE_ORIGIN must differ from APP_PUBLIC_ORIGIN.');
  }
  if (config.TRUST_PROXY_HOPS <= 0) {
    throw new Error(`INVALID_CONFIG: APP_MERGED_SITE_ORIGIN requires a trusted gateway (TRUST_PROXY_HOPS > 0) that sets ${MERGED_SITE_ORIGIN_HEADER}.`);
  }
}

/** The build segment of public asset paths; it only has to change when the build does. */
function assetBuildSegment(config: MergedSiteConfig): string {
  return normalizeAppCommit(config.APP_COMMIT) ?? APP_COMMIT ?? 'current';
}

/**
 * The public base for a request forwarded by the merged host's gateway, or null for every other request (including
 * whenever the switches are off). Only an exact, single header value equal to the configured origin counts.
 */
export function resolveMergedSiteBase(config: MergedSiteConfig, request: Request): PublicBase | null {
  if (!config.APP_MERGED_SITE_ORIGIN || config.TRUST_PROXY_HOPS <= 0) return null;
  const announced = request.headers.get(MERGED_SITE_ORIGIN_HEADER)?.trim();
  const origin = new URL(config.APP_MERGED_SITE_ORIGIN).origin;
  if (announced !== origin) return null;
  return createPublicBase({
    origin,
    pagePrefix: config.APP_MERGED_SITE_PAGE_PREFIX,
    apiPrefix: config.APP_MERGED_SITE_API_PREFIX,
    authPrefix: config.APP_MERGED_SITE_AUTH_PREFIX,
    assetPrefix: `${config.APP_MERGED_SITE_ASSET_PREFIX}/${assetBuildSegment(config)}`,
  });
}

/** The Studio document's `Vary`, keyed on the gateway header too while the merged origin is configured. */
export function mergedSiteVary(config: MergedSiteConfig, vary: string): string {
  return config.APP_MERGED_SITE_ORIGIN ? `${vary}, X-OD-Public-Origin` : vary;
}

/**
 * Public path for an internal one the server hands to the browser: sign-in and API routes go under their prefixes,
 * static build files under the asset prefix, and everything else is a page. Other values are returned unchanged.
 */
export function publicServerPath(path: string, base: PublicBase): string {
  const pathname = path.startsWith('/') ? path.split(/[?#]/, 1)[0] : '';
  if (isAuthPath(pathname) || isSiteApiPath(pathname)) return apiPath(path, base);
  if (isAssetPath(pathname)) return assetPath(path, base);
  return toPublic(path, base);
}

/** Root-relative references in element attributes and CSS `url()` of the Studio document. */
const DOCUMENT_REFERENCE = /(\s(?:src|href)=["']|url\(\s*["']?)(\/(?![/\\])[^"'()\s>]*)/g;

/**
 * The Studio document for the merged host: the public base element, and its static files and preloads moved under
 * the asset and API prefixes. Page links are left to the Studio, which reads the element.
 */
export function rewriteMergedSiteDocument(html: string, base: PublicBase): string {
  const rewritten = html.replace(DOCUMENT_REFERENCE, (match, lead: string, path: string) => {
    const pathname = path.split(/[?#]/, 1)[0];
    if (isAssetPath(pathname)) return lead + assetPath(path, base);
    if (isAuthPath(pathname) || isSiteApiPath(pathname)) return lead + apiPath(path, base);
    return match;
  });
  // A function replacement inserts the element literally, whatever `$` sequences the configured values contain.
  return rewritten.replace('</head>', () => `${renderPublicBaseMeta(base)}</head>`);
}

/** The Studio document for a request: rewritten for the merged host, otherwise returned as is. */
export function renderMergedSiteDocument(html: string, config: MergedSiteConfig, request: Request): string {
  const base = resolveMergedSiteBase(config, request);
  return base ? rewriteMergedSiteDocument(html, base) : html;
}
