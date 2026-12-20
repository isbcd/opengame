import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  INTERNAL_SERVICE_TOKEN_HEADER,
  OPENTV_APP_PREFIX,
  type TvSuperAgentCanvasSummary,
} from '../../../../../packages/opentv-contracts/index.ts';
import { transaction } from './projects/common.ts';
import { createCanvas, createProject } from './projects/templates.ts';

const createCanvasSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().regex(/^[\w-]+$/),
  memberId: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(120),
  initialPrompt: z.string().max(16_000).optional(),
});

function verifyInternalToken(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function buildEmbedPath(projectId: string, canvasId: string): string {
  return `${OPENTV_APP_PREFIX}/projects/${encodeURIComponent(projectId)}/canvas/${encodeURIComponent(canvasId)}?cloud=1&embed=studio`;
}

/**
 * Contract ② (`opengame-api` SuperAgent -> `opentv-api`):
 * Coarse-grained atomic internal HTTP endpoints protected by `OPENTV_SUPERAGENT_SERVICE_TOKEN`.
 */
export function internalSuperAgentRoutes(db: Pool, serviceToken: string) {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!verifyInternalToken(c.req.header(INTERNAL_SERVICE_TOKEN_HEADER), serviceToken)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
  });

  app.get('/health', c => c.json({ ok: true, service: 'opentv-api' }));

  app.post('/canvases', async c => {
    const parsed = createCanvasSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_input' }, 400);
    const { requestId, workspaceId, memberId, name, initialPrompt } = parsed.data;
    const trimmedPrompt = initialPrompt?.trim();

    const result = await transaction(db, async client => {
      // Serialize concurrent retries for the same (workspaceId, requestId).
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [workspaceId, requestId]);
      const existing = await client.query<{ project_id: string; canvas_id: string; title: string }>(
        `SELECT project_id, canvas_id, title FROM tv_internal_canvas_requests
         WHERE workspace_id = $1 AND request_id = $2`,
        [workspaceId, requestId],
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        return {
          replayed: true,
          projectId: row.project_id,
          canvasId: row.canvas_id,
          title: row.title,
        };
      }

      const createdProject = await createProject(client, workspaceId, memberId ?? 'super-agent', name);
      const { canvas: createdCanvas } = await createCanvas(client, workspaceId, createdProject.id);

      if (trimmedPrompt) {
        const nodeId = 'node-initial-prompt';
        const graph = {
          name: 'Canvas 1',
          nodes: [
            {
              id: nodeId,
              type: 'text',
              data: { prompt: trimmedPrompt },
            },
          ],
          edges: [],
        };
        const nodePositions = { [nodeId]: { x: 160, y: 160 } };
        await client.query(
          `UPDATE tv_canvases
           SET graph = $4::jsonb, node_positions = $5::jsonb
           WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3`,
          [workspaceId, createdProject.id, createdCanvas.id, JSON.stringify(graph), JSON.stringify(nodePositions)],
        );
      }

      await client.query(
        `INSERT INTO tv_internal_canvas_requests (workspace_id, request_id, project_id, canvas_id, title)
         VALUES ($1, $2, $3, $4, $5)`,
        [workspaceId, requestId, createdProject.id, createdCanvas.id, createdProject.title],
      );

      return {
        replayed: false,
        projectId: createdProject.id,
        canvasId: createdCanvas.id,
        title: createdProject.title,
      };
    });

    const summary: TvSuperAgentCanvasSummary = {
      projectId: result.projectId,
      canvasId: result.canvasId,
      name: result.title,
      embedPath: buildEmbedPath(result.projectId, result.canvasId),
    };
    return c.json(summary, result.replayed ? 200 : 201);
  });

  return app;
}
