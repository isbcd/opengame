import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { authSessions } from '../db/schema/auth.ts';

export interface SessionWorkspace {
  workspaceId: string;
  revision: number;
}

export interface AuthSessionRecord {
  id: string;
  userId: string;
  workspaceId: string;
  workspaceRevision: number;
  tokenHash: string;
  csrfTokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  lastSeenAt: Date;
  createdAt: Date;
}

// Comparing only the workspace would miss a switch away and back during the request.
export async function updatePgSessionWorkspace(
  db: Database, sessionId: string, workspaceId: string, expected: SessionWorkspace,
): Promise<boolean> {
  const rows = await db
    .update(authSessions)
    .set(asUpdate(authSessions, {
      workspaceId, workspaceRevision: sql`${authSessions.workspaceRevision} + 1`, lastSeenAt: sql`now()`,
    }))
    .where(and(eq(authSessions.id, sessionId), isNull(authSessions.revokedAt),
      gt(authSessions.expiresAt, sql`now()`),
      eq(authSessions.workspaceId, expected.workspaceId),
      eq(authSessions.workspaceRevision, expected.revision)))
    .returning({ id: authSessions.id });
  return rows.length > 0;
}
