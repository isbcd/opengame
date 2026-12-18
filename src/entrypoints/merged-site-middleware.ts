/**
 * Response translation for the merged host. Requests the gateway forwards from the merged host get root-relative and
 * application-origin redirects and CSP report endpoints under the public prefixes. While the merged origin is
 * configured, documents that let the application frame them also let the merged host frame them. With the switches
 * off this middleware passes every response through untouched.
 */
import type { Context, Env, Hono, MiddlewareHandler } from 'hono';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { PublicBase } from '../../shared/public-base.ts';
import { publicServerPath, resolveMergedSiteBase, type MergedSiteConfig } from '../infra/merged-site.ts';

const WRITABILITY_PROBE = 'x-merged-site-writable';
const CSP_HEADERS = ['Content-Security-Policy', 'Content-Security-Policy-Report-Only'] as const;

/** Redirect target as the merged host's browser must see it; foreign and relative targets stay unchanged. */
export function publicLocation(location: string, base: PublicBase, appOrigin: string): string {
  if (location.startsWith('/') && !location.startsWith('//') && !location.startsWith('/\\')) {
    return publicServerPath(location, base);
  }
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    // fail-open: a relative or malformed Location is the handler's own value and is forwarded as is.
    return location;
  }
  if (url.origin !== appOrigin) return location;
  return base.origin + publicServerPath(url.pathname + url.search + url.hash, base);
}

/** Moves `report-uri` paths and same-origin `Reporting-Endpoints` URLs under the API prefix. */
function publicReportEndpoints(headers: Headers, base: PublicBase, appOrigin: string): void {
  for (const name of CSP_HEADERS) {
    const policy = headers.get(name);
    if (!policy) continue;
    const next = policy.replace(/(\breport-uri\s+)(\/[^\s;]*)/gi, (_, lead: string, path: string) => lead + publicServerPath(path, base));
    if (next !== policy) headers.set(name, next);
  }
  const endpoints = headers.get('Reporting-Endpoints');
  if (endpoints) {
    headers.set('Reporting-Endpoints', endpoints.replace(/"([^"]*)"/g, (match, value: string) => {
      const target = publicLocation(value, base, appOrigin);
      return target === value ? match : `"${target}"`;
    }));
  }
}

/** Adds the merged origin wherever a policy already lets the application origin frame the response. */
function allowMergedHostFraming(headers: Headers, appOrigin: string, mergedOrigin: string): void {
  for (const name of CSP_HEADERS) {
    const policy = headers.get(name);
    if (!policy) continue;
    const next = policy.replace(/(\bframe-ancestors\b)([^;]*)/gi, (directive: string, keyword: string, sources: string) => {
      const list = sources.trim().split(/\s+/);
      return list.includes(appOrigin) && !list.includes(mergedOrigin) ? `${keyword}${sources.trimEnd()} ${mergedOrigin}` : directive;
    });
    if (next !== policy) headers.set(name, next);
  }
}

/**
 * Headers of the final response that can be changed in place. Responses with immutable headers (fetched ones) are
 * replaced by a copy; the context is cleared first because Hono would otherwise copy the old headers back.
 */
function writableHeaders(c: Context): Headers {
  try {
    // Throws on immutable headers; leaves writable ones as they were.
    c.res.headers.delete(WRITABILITY_PROBE);
    return c.res.headers;
  } catch {
    // fail-open: the immutable original is replaced by an identical, writable copy.
    const copy = new Response(c.res.body, c.res);
    c.res = undefined;
    c.res = copy;
    return copy.headers;
  }
}

export function mergedSiteMiddleware(config: MergedSiteConfig): MiddlewareHandler {
  const appOrigin = new URL(config.APP_PUBLIC_ORIGIN).origin;
  const mergedOrigin = config.APP_MERGED_SITE_ORIGIN ? new URL(config.APP_MERGED_SITE_ORIGIN).origin : null;
  return async (c, next) => {
    await next();
    // Streamed responses were written to the socket already; the shared sentinel must never be changed.
    if (!mergedOrigin || c.res === RESPONSE_ALREADY_SENT) return;
    const base = resolveMergedSiteBase(config, c.req.raw);
    const framing = CSP_HEADERS.some(name => /\bframe-ancestors\b/i.test(c.res.headers.get(name) ?? ''));
    if (!base && !framing) return;
    const headers = writableHeaders(c);
    allowMergedHostFraming(headers, appOrigin, mergedOrigin);
    if (base) {
      const location = headers.get('Location');
      if (location) headers.set('Location', publicLocation(location, base, appOrigin));
      publicReportEndpoints(headers, base, appOrigin);
    }
  };
}

/** Registers the translation ahead of every other middleware so it sees each final response; nothing when unset. */
export function installMergedSite<E extends Env>(app: Hono<E>, config: MergedSiteConfig): void {
  if (config.APP_MERGED_SITE_ORIGIN) app.use('*', mergedSiteMiddleware(config));
}
