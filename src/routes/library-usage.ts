import { Hono, type MiddlewareHandler } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import type { Database } from '../db/client.ts';
import { gatewayCallContextFromAuth } from '../services/model-gateway.ts';
import {
  getLibraryUsageForDisplay,
  reconcileWorkspaceLibraryLedger,
  type LibraryQuotaGuard,
} from '../services/library-quota-ledger.ts';

export function createLibraryUsageRoutes(deps: { db: Database; guard: LibraryQuotaGuard; auth: MiddlewareHandler<AuthEnv> }) {
  const app = new Hono<AuthEnv>();
  app.use('/workspaces/*', deps.auth);

  // Aggregated usage across every Shelf shard of the workspace, served from the ledger (not from Shelf).
  app.get('/workspaces/:workspaceId/library/usage', async (c) => {
    const auth = getAuthContext(c);
    const workspaceId = c.req.param('workspaceId');
    if (workspaceId !== auth.workspaceId) return c.json({ code: 'FORBIDDEN' }, 403);
    // During a billing outage the DTO reports `billingStatus: 'unavailable'` and a null quota (never Free/unlimited).
    const plan = await deps.guard.resolvePlan(gatewayCallContextFromAuth(auth));
    return c.json(await getLibraryUsageForDisplay(deps.db, workspaceId, plan, deps.guard.settings));
  });

  // Owner/admin drift check; `?repair=true` rewrites the ledger from asset_versions.
  app.post('/workspaces/:workspaceId/library/usage/reconcile', async (c) => {
    const auth = getAuthContext(c);
    const workspaceId = c.req.param('workspaceId');
    if (workspaceId !== auth.workspaceId) return c.json({ code: 'FORBIDDEN' }, 403);
    if (auth.role !== 'owner' && auth.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const repair = c.req.query('repair') === 'true';
    return c.json(await reconcileWorkspaceLibraryLedger(deps.db, workspaceId, { repair }));
  });

  return app;
}
