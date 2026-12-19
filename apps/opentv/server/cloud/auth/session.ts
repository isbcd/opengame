import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Pool } from 'pg';
import { remoteMcpPath, workspaceHeader, type WorkspaceActor } from '../../../shared/cloud-contracts.ts';
import { digest, type Amr } from './amr.ts';

export type CloudEnv = { Variables: { actor: WorkspaceActor; projectId?: string } };
export const sessionCookie = '__Host-opentv';

export function requireWorkspace(db: Pool, amr: Pick<Amr, 'membership'>): MiddlewareHandler<CloudEnv> {
  return async (c: Context<CloudEnv>, next) => {
    const workspaceId = c.req.header(workspaceHeader);
    if (!workspaceId || !/^[\w-]+$/.test(workspaceId)) return c.body(null, 403);
    const mcp = c.req.path === remoteMcpPath;
    const secret = mcp ? /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1] : getCookie(c, sessionCookie);
    if (!secret) return c.body(null, 403);
    const result = await db.query(mcp ? `
      SELECT auth_user_id, app_user_id, workspace_member_id, project_id, can_write
      FROM tv_mcp_credentials WHERE token_sha256 = $1 AND workspace_id = $2
      AND revoked_at IS NULL AND expires_at > now()` : `
      SELECT auth_user_id, app_user_id FROM tv_auth_sessions WHERE session_sha256 = $1
      AND workspace_id = $2 AND revoked_at IS NULL AND expires_at > now()`, [digest(secret), workspaceId]);
    const session = result.rows[0];
    if (!session) return c.body(null, 403);
    const actor = await amr.membership(session.auth_user_id, workspaceId);
    if (!actor || actor.workspaceId !== workspaceId || actor.appUserId !== session.app_user_id ||
        (mcp && session.workspace_member_id !== actor.memberId)) return c.body(null, 403);
    if (mcp) {
      c.set('projectId', session.project_id);
      actor.writable = actor.writable && session.can_write;
    } else if (!actor.writable && !['HEAD', 'GET'].includes(c.req.method)) return c.body(null, 403);
    c.set('actor', actor);
    await next();
  };
}
