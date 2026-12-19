import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type * as oidc from 'openid-client';
import type { Pool } from 'pg';
import { standaloneApiPrefix } from '../../../shared/api-prefix.ts';
import { cloudPrefix } from '../../../shared/cloud-contracts.ts';
import { cloudFeatures } from '../../../shared/cloud-features.ts';
import { guardApiRequests } from '../../request-guard.ts';
import type { Amr } from '../auth/amr.ts';
import { registerOidc } from '../auth/oidc.ts';
import { requireWorkspace, type CloudEnv } from '../auth/session.ts';
import { pilot } from '../pilot/index.ts';
import type { Storage } from '../storage/index.ts';
import { projects } from './projects/index.ts';
import { assets } from './assets/index.ts';
import { generation } from './generation/index.ts';
import { materials } from './materials/index.ts';
import { adapt } from './adapt/index.ts';
import { interactive, preview } from './interactive/index.ts';
import { mcp } from './mcp/index.ts';
import { quotes as quoteStatus } from './pilot/index.ts';
import { sculta } from './sculta/index.ts';

// Cookies are scoped to hostnames, independent of the port.
const hostname = (url: URL) => url.hostname.replace(/\.$/, '');
const publicRoot = fileURLToPath(new URL('../../../web/public', import.meta.url));
const staticMime: Record<string, string> = {
  '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm',
};

export function cloudApp(
  db: Pool,
  amr: Amr,
  storage: Storage,
  env: NodeJS.ProcessEnv,
  oidcOptions?: oidc.DiscoveryRequestOptions,
) {
  const app = new Hono<CloudEnv>();
  const publicUrl = new URL(env.APP_PUBLIC_ORIGIN!);
  const previewUrl = new URL(env.INTERACTIVE_PREVIEW_PUBLIC_ORIGIN!);
  const previewHost = hostname(previewUrl);
  if (hostname(publicUrl) === previewHost || previewUrl.protocol !== 'https:') {
    throw new Error('Separate preview origin required');
  }

  app.onError((_error, c) => c.json({ error: 'Service unavailable' }, 503));
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const host = c.req.header('host');
    if (!host || !/^(?:[\w.-]+|\[[\da-f:.]+\])(?::\d+)?$/i.test(host)) return c.body(null, 400);
    const incoming = URL.parse('https://' + host);
    if (!incoming) return c.body(null, 400);
    if (hostname(incoming) === previewHost) {
      return incoming.port === previewUrl.port ? preview(c, db) : c.notFound();
    }
    await next();
  });
  app.use(standaloneApiPrefix + '/*', guardApiRequests(true, [publicUrl.origin]));
  app.get(standaloneApiPrefix + '/health/live', c => c.text('ok'));
  app.get(standaloneApiPrefix + '/health/ready', async c => {
    await db.query('SELECT 1 FROM tv_auth_sessions LIMIT 0');
    return c.text('ok');
  });
  registerOidc(app, db, amr, env, publicUrl.origin, oidcOptions);
  app.get(cloudPrefix + '/:dir{stills|covers}/:file', async c => {
    const dir = c.req.param('dir');
    const file = c.req.param('file');
    if (!dir || !file || !/^[a-zA-Z0-9._-]+$/.test(file) || file.includes('..')) return c.notFound();
    const mime = staticMime[extname(file).toLowerCase()];
    if (!mime) return c.notFound();
    try {
      const bytes = await readFile(join(publicRoot, dir, file));
      c.header('Cache-Control', 'public, max-age=86400');
      c.header('Content-Type', mime);
      return c.body(new Uint8Array(bytes), 200);
    } catch {
      // fail-open: missing static media file returns 404.
      return c.notFound();
    }
  });
  app.use(cloudPrefix + '/*', requireWorkspace(db, amr));
  app.get(cloudPrefix + '/features', c => c.json(cloudFeatures));
  app.get(cloudPrefix + '/pilot/status', c =>
    c.json({ ok: true, workspaceId: c.get('actor').workspaceId, issuer: 'opentv' }));

  const adaptRoutes = adapt(db);
  app.route(cloudPrefix + '/projects', projects(db));
  app.route(cloudPrefix + '/assets', assets(db, storage));
  app.route(cloudPrefix + '/generation', generation(db));
  app.route(cloudPrefix + '/materials', materials(db));
  app.route(cloudPrefix + '/adapt', adaptRoutes);
  app.route(cloudPrefix + '/remake', adaptRoutes);
  app.route(cloudPrefix + '/3d/sculta', sculta(db));
  app.route(cloudPrefix + '/quotes', quoteStatus(db));
  app.route(cloudPrefix + '/interactive', interactive(db, previewUrl.origin));
  app.route(cloudPrefix, mcp(db, env));
  app.route(cloudPrefix, pilot(db, amr, env));
  return app;
}
