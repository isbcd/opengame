import { Hono } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import type { Database } from '../db/client.ts';
import type { PlatformModelGateway } from '../services/model-gateway.ts';
import { gatewayCallContextFromAuth } from '../services/model-gateway.ts';
import { getLibraryUsage } from '../services/library-quota-ledger.ts';
export function createLibraryUsageRoutes(deps: { db: Database; gateway?: PlatformModelGateway }) {
  const app = new Hono<AuthEnv>();
  app.get('/workspaces/:workspaceId/library/usage', async (c) => {
    const auth = getAuthContext(c);
    const workspaceId = c.req.param('workspaceId');
    if (workspaceId !== auth.workspaceId) return c.json({ code: 'FORBIDDEN' }, 403);
    let plan = 'Free';
    if (deps.gateway?.getBillingSummary) {
      try { plan = (await deps.gateway.getBillingSummary(gatewayCallContextFromAuth(auth)))?.plan ?? plan; } catch { /* fail-open: usage remains readable during billing outage */ }
    }
    return c.json(await getLibraryUsage(deps.db, workspaceId, plan));
  });
  return app;
}
