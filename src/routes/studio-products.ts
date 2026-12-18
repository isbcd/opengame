import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { normalizeStudioProduct, SERVER_PRODUCT_LIBRARY_META, STUDIO_PRODUCT_LIMITS, studioProductsApiPath, type StudioProduct } from '../../shared/studio-products.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import { assertWorkspaceWritable, hasMinRole, hasScope, type AuthContext } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { Database } from '../db/client.ts';
import { createPgStudioProductStore, type StudioProductStore } from '../services/studio-products.ts';

export interface StudioProductRoutesDeps {
  readonly store: StudioProductStore;
  readonly getAuth?: (c: Context) => AuthContext | undefined;
}

/** Product photos are workspace assets, so the library follows the asset scopes and roles. */
function authorize(c: Context, deps: StudioProductRoutesDeps, write: boolean): AuthContext {
  const auth = deps.getAuth ? deps.getAuth(c) : ((c.get as (key: string) => unknown)('auth') as AuthContext | undefined);
  if (!auth?.workspaceId || !auth.userId) {
    throw new CloudError('UNAUTHORIZED', 'Authentication required', { status: 401 });
  }
  if (write) assertWorkspaceWritable(auth);
  const scope = write ? 'assets:write' : 'assets:read';
  if (!hasScope(auth, scope)) {
    throw new CloudError('INSUFFICIENT_SCOPE', `Missing required scope: ${scope}`, { status: 403 });
  }
  if (write && !hasMinRole(auth, 'editor')) {
    throw new CloudError('FORBIDDEN', 'Workspace editor role or higher is required', { status: 403 });
  }
  return auth;
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new CloudError('INVALID_ARGUMENT', 'Invalid JSON request body', { status: 400 });
  }
}

function parseProduct(value: unknown): StudioProduct {
  const product = normalizeStudioProduct(value);
  if (!product) throw new CloudError('INVALID_ARGUMENT', 'Invalid product', { status: 400 });
  return product;
}

const tooLarge = (c: Context) => c.json({ code: 'PAYLOAD_TOO_LARGE', error: 'Request body is too large' }, 413);

/**
 * The product library API (`studioProductsApiPath()`): the signed-in user's "My products" in the current workspace.
 * Mounted only while the merged-site switch is on; authentication and the CSRF origin check come from the
 * shared auth middleware in front of it.
 */
export function createStudioProductRoutes(deps: StudioProductRoutesDeps): Hono {
  const app = new Hono();
  const owner = (auth: AuthContext) => ({ workspaceId: auth.workspaceId, userId: auth.userId });

  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'private, no-store');
  });

  app.onError((error, c) => {
    if (isCloudError(error)) {
      c.header('Cache-Control', 'private, no-store');
      return c.json(error.toJSON(), error.status as ContentfulStatusCode);
    }
    throw error;
  });

  app.get('/', async (c) => {
    const auth = authorize(c, deps, false);
    return c.json({ products: await deps.store.list(owner(auth)) }, 200);
  });

  app.post('/', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const product = await deps.store.create(owner(auth), parseProduct(await readJson(c)));
    return c.json({ product }, 201);
  });

  app.put('/:productId', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const body = await readJson(c);
    const product = parseProduct(body && typeof body === 'object' ? { ...body, id: c.req.param('productId') } : body);
    return c.json({ product: await deps.store.update(owner(auth), product) }, 200);
  });

  app.delete('/:productId', async (c) => {
    const auth = authorize(c, deps, true);
    const removed = await deps.store.remove(owner(auth), c.req.param('productId'));
    if (!removed) throw new CloudError('NOT_FOUND', 'Product not found', { status: 404 });
    return c.body(null, 204);
  });

  /** Moves a browser-kept list into the library. Products are keyed by id, so repeating an import is harmless. */
  app.post('/import', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const body = await readJson(c) as { expectedScope?: unknown; products?: unknown } | null;
    // A persisted browser scope can outlive the session that owned the products.
    if (body?.expectedScope !== `${auth.userId}:${auth.workspaceId}`) {
      throw new CloudError('INSUFFICIENT_SCOPE', 'Product import scope does not match the session', { status: 403 });
    }
    const items = body && typeof body === 'object' ? body.products : undefined;
    if (!Array.isArray(items) || items.length > STUDIO_PRODUCT_LIMITS.importBatch) {
      throw new CloudError('INVALID_ARGUMENT', `products must be an array of at most ${STUDIO_PRODUCT_LIMITS.importBatch} items`, { status: 400 });
    }
    const valid: StudioProduct[] = [];
    let invalid = 0;
    for (const item of items) {
      const product = normalizeStudioProduct(item);
      if (product) valid.push(product);
      else invalid += 1;
    }
    const result = await deps.store.importMany(owner(auth), valid);
    return c.json({ ...result, invalid, products: await deps.store.list(owner(auth)) }, 200);
  });

  return app;
}

/**
 * Mounts the library while the merged-site switch (`APP_MERGED_SITE_ORIGIN`) is on. Off, nothing is registered and
 * Studio keeps the list in the browser exactly as before.
 */
export function mountStudioProductRoutes(
  app: Hono<AuthEnv>,
  deps: { config: { APP_MERGED_SITE_ORIGIN?: string }; authenticate: MiddlewareHandler<AuthEnv>; db: Database; store?: StudioProductStore },
): void {
  if (!deps.config.APP_MERGED_SITE_ORIGIN) return;
  const root = studioProductsApiPath();
  app.use(root, deps.authenticate);
  app.use(`${root}/*`, deps.authenticate);
  app.route(root, createStudioProductRoutes({ store: deps.store ?? createPgStudioProductStore(deps.db) }));
}

/** Tells Studio to use the library: added to every Studio document while the switch is on, on either host. */
export function injectServerProductLibraryMeta(html: string, config: { APP_MERGED_SITE_ORIGIN?: string }): string {
  return config.APP_MERGED_SITE_ORIGIN ? html.replace('</head>', () => `${SERVER_PRODUCT_LIBRARY_META}</head>`) : html;
}
