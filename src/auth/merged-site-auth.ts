/**
 * Sign-in values that depend on whether the gateway forwarded the request from the merged host. Every helper returns
 * the application host's value for any other request, so sign-in on the application host is unchanged.
 */
import { fromPublic, toPublic } from '../../shared/public-base.ts';
import { publicLocation, resolveMergedSiteBase, type MergedSiteConfig } from '../infra/merged-site.ts';

/** Redirect URI for a transaction started on the merged host: its own origin and sign-in prefix. */
export function mergedSiteCallbackUrl(config: MergedSiteConfig, request: Request): string | undefined {
  const base = resolveMergedSiteBase(config, request);
  return base ? `${base.origin}${base.authPrefix}/auth/callback` : undefined;
}

/** A `returnTo` the merged host's Studio sent as a public page path or URL, as the internal page path. */
export function internalReturnTo(config: MergedSiteConfig, request: Request, value: string | undefined): string | undefined {
  const base = value ? resolveMergedSiteBase(config, request) : null;
  if (!base || !value) return value;
  const trimmed = value.trim();
  if (trimmed.startsWith(`${base.origin}/`)) return fromPublic(trimmed.slice(base.origin.length), base);
  return fromPublic(trimmed, base);
}

/** The origin a sign-in pop-up reports to: the merged host for its own requests. */
export function requestAppOrigin(config: MergedSiteConfig, request: Request): string {
  return resolveMergedSiteBase(config, request)?.origin ?? new URL(config.APP_PUBLIC_ORIGIN).origin;
}

/** Maps an internal page path to the path the requesting browser navigates to; identity off the merged host. */
export function publicPageFor(config: MergedSiteConfig, request: Request): (path: string) => string {
  const base = resolveMergedSiteBase(config, request);
  return path => (base ? toPublic(path, base) : path);
}

/** An absolute application URL handed to another service (a billing return), on the merged host for its requests. */
export function publicAppUrl(config: MergedSiteConfig, request: Request, url: string | undefined): string | undefined {
  const base = url ? resolveMergedSiteBase(config, request) : null;
  return base && url ? publicLocation(url, base, new URL(config.APP_PUBLIC_ORIGIN).origin) : url;
}
