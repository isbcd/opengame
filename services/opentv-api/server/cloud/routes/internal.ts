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
    const { workspaceId, memberId, name } = parsed.data;

    const { project, canvas } = await transaction(db, async client => {
      const createdProject = await createProject(client, workspaceId, memberId ?? 'super-agent', name);
      const { canvas: createdCanvas } = await createCanvas(client, workspaceId, createdProject.id);
      return { project: createdProject, canvas: createdCanvas };
    });

    const summary: TvSuperAgentCanvasSummary = {
      projectId: project.id,
      canvasId: canvas.id,
      name: project.title,
      embedPath: `${OPENTV_APP_PREFIX}/projects/${encodeURIComponent(project.id)}/canvas/${encodeURIComponent(canvas.id)}?cloud=1&embed=studio`,
    };
    return c.json(summary, 201);
  });

  return app;
}
