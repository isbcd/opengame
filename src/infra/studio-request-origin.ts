import type { HttpBindings } from '@hono/node-server';
import type { Context } from 'hono';
import type { PublicBase } from '../../shared/public-base.ts';
import { directApplicationHost } from './merged-site.ts';

/** A missing merged base alone does not identify the application listener in scoped mode. */
export function studioDocumentOrigin(c: Context, app: URL, scoped: boolean): string | null {
  const base: PublicBase | undefined = c.get('mergedSiteBase');
  if (base) return base.origin;
  const incoming = (c.env as Partial<HttpBindings> | undefined)?.incoming;
  return !scoped || directApplicationHost(c.req.raw, app.host, incoming) ? app.origin : null;
}

export function matchesStudioOrigin(c: Context, publicOrigin: string): boolean {
  const browserOrigin = c.get('mergedSiteBase') ? c.get('mergedSiteBrowserOrigin') : c.req.raw.headers.get('origin');
  // Navigations normally omit Origin. State-changing requests must provide it.
  return Boolean(c.req.header('host')) && (browserOrigin === publicOrigin ||
    (browserOrigin === null && (c.req.method === 'GET' || c.req.method === 'HEAD')));
}
