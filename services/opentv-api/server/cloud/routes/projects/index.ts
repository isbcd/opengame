import type { Pool } from 'pg';
import { z } from 'zod';
import { TV_PROJECT_ASPECT_RATIOS } from '../../../../../../packages/opentv-contracts/canvas-nodes.ts';
import { projectAssets } from '../assets/project-assets.ts';
import type { Media } from '../../pilot/media.ts';
import { canvases } from './canvases.ts';
import { body, name, router, transaction } from './common.ts';
import { createCanvas, createProject, projectFields, templates } from './templates.ts';

const internalProjectId = 'adapt-studio';
const aspectRatio = z.enum(TV_PROJECT_ASPECT_RATIOS);
const projectKind = z.enum(['short-drama', 'comic-drama', 'video', 'commercial', 'music-video', 'custom']);
const projectCreate = z.object({
  title: name.optional(),
  name: name.optional(),
  aspectRatio: aspectRatio.optional(),
  kind: projectKind.optional(),
}).refine(input => Boolean(input.title || input.name), {
  message: 'title or name is required',
}).transform(input => ({
  title: (input.title ?? input.name)!,
  aspectRatio: input.aspectRatio,
  kind: input.kind,
}));
const projectPatch = z.object({
  title: name.optional(),
  name: name.optional(),
  aspectRatio: aspectRatio.optional(),
  canvasId: name.optional(),
}).refine(input => Boolean(input.title || input.name || input.aspectRatio), {
  message: 'At least one of title, name, or aspectRatio is required',
});

export function projects(db: Pool, fetchTemplates = fetch, cloudMedia?: Pick<Media, 'catalog'>) {
  const app = router();
  app.route('/', templates(db, fetchTemplates, cloudMedia));
  app.route('/', canvases(db));
  app.route('/', projectAssets(db));

  app.get('/', async c => {
    const { rows } = await db.query(`SELECT ${projectFields} FROM tv_projects
      WHERE workspace_id = $1 AND project_id <> $2 ORDER BY created_at DESC, project_id`,
      [c.get('actor').workspaceId, internalProjectId]);
    return c.json({ projects: rows });
  });

  app.post('/', async c => {
    const { workspaceId, memberId } = c.get('actor');
    const value = await body(c, projectCreate);
    return transaction(db, async client => {
      const project = await createProject(client, workspaceId, memberId, value.title);
      const { canvas } = await createCanvas(client, workspaceId, project.id, undefined, undefined, {
        aspectRatio: value.aspectRatio,
        kind: value.kind,
      });
      return c.json({
        project: {
          ...project,
          ...(value.aspectRatio ? { aspectRatio: value.aspectRatio } : {}),
          ...(value.kind ? { kind: value.kind } : {}),
        },
        canvas,
      }, 201);
    });
  });

  app.get('/:project', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const { rows } = await db.query(`SELECT ${projectFields} FROM tv_projects
      WHERE workspace_id = $1 AND project_id = $2`, [c.get('actor').workspaceId, projectId]);
    return rows.length ? c.json({ project: rows[0] }) : c.notFound();
  });

  app.on(['PUT', 'PATCH'], '/:project', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const patch = await body(c, projectPatch);
    const nextTitle = patch.title ?? patch.name;
    const workspaceId = c.get('actor').workspaceId;
    return transaction(db, async client => {
      if (patch.aspectRatio && patch.canvasId) {
        const targetCanvas = await client.query(
          `SELECT 1 FROM tv_canvases WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3`,
          [workspaceId, projectId, patch.canvasId],
        );
        if (!targetCanvas.rowCount) return c.notFound();
      }
      const { rows } = nextTitle
        ? await client.query(`UPDATE tv_projects SET title = $3
            WHERE workspace_id = $1 AND project_id = $2 RETURNING ${projectFields}`,
            [workspaceId, projectId, nextTitle])
        : await client.query(`SELECT ${projectFields} FROM tv_projects
            WHERE workspace_id = $1 AND project_id = $2`,
            [workspaceId, projectId]);
      if (!rows.length) return c.notFound();
      if (patch.aspectRatio) {
        // The tv_canvas_revision BEFORE UPDATE trigger automatically bumps revision when graph changes.
        await client.query(
          `UPDATE tv_canvases
           SET graph = jsonb_set(COALESCE(graph, '{}'::jsonb), '{aspectRatio}', to_jsonb($3::text), true)
           WHERE workspace_id = $1 AND project_id = $2 AND ($4::text IS NULL OR canvas_id = $4)`,
          [workspaceId, projectId, patch.aspectRatio, patch.canvasId ?? null],
        );
      }
      return c.json({
        project: {
          ...rows[0],
          ...(patch.aspectRatio ? { aspectRatio: patch.aspectRatio } : {}),
        },
      });
    });
  });

  app.delete('/:project', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const key = [c.get('actor').workspaceId, projectId];
    return transaction(db, async client => {
      // Keep multipart IDs for GC instead of losing them to ON DELETE CASCADE.
      const project = await client.query(`SELECT 1 FROM tv_projects
        WHERE workspace_id = $1 AND project_id = $2 FOR UPDATE`, key);
      if (!project.rowCount) return c.notFound();
      await client.query(`UPDATE tv_upload_sessions SET project_id = NULL, expires_at = now()
        WHERE workspace_id = $1 AND project_id = $2`, key);
      await client.query('DELETE FROM tv_projects WHERE workspace_id = $1 AND project_id = $2', key);
      return c.body(null, 204);
    });
  });
  return app;
}
