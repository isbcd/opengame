import type { Hono } from 'hono';
import { createAmrSessionSyncRoutes } from './amr-session-sync.ts';

export function mountAmrSessionSyncRoute(app: Hono<any>, options: Parameters<typeof createAmrSessionSyncRoutes>[0]): void {
  app.route('/', createAmrSessionSyncRoutes(options));
}
