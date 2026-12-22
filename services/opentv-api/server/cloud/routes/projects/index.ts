import type { Pool } from 'pg';
import { z } from 'zod';
import { projectAssets } from '../assets/project-assets.ts';
import { canvases } from './canvases.ts';
import { body, name, router, transaction, tvProjectReadableSql, tvProjectWritableSql } from './common.ts';
import { createCanvas, createProject, projectFields, templates } from './templates.ts';

const internalProjectId = 'adapt-studio';
const title = z.object({ title: name }).transform(input => input.title)
  .or(z.object({ name }).transform(input => input.name));
const visibilityBody = z.object({
  visibility: z.enum(['private', 'team']),
  expectedVisibility: z.enum(['private', 'team']).optional(),
});

export function projects(db: Pool) {
  const app = router();
  app.route('/', templates(db));
  app.route('/', canvases(db));
  app.route('/', projectAssets(db));

  app.get('/', async c => {
    const actor = c.get('actor');
    const { rows } = await db.query(
      `SELECT ${projectFields} FROM tv_projects
      WHERE workspace_id = $1 AND project_id <> $2
        AND ${tvProjectReadableSql('', '$3', '$4')}
      ORDER BY created_at DESC, project_id`,
      [actor.workspaceId, internalProjectId, actor.workspaceType ?? 'personal', actor.memberId],
    );
    return c.json({ projects: rows });
  });

  app.post('/', async c => {
    const { workspaceId, memberId, workspaceType, writable } = c.get('actor');
    if (!writable) return c.json({ error: 'read_only' }, 403);
    const value = await body(c, title);
    return transaction(db, async client => {
      const project = await createProject(client, workspaceId, memberId, value, workspaceType);
      const { canvas } = await createCanvas(client, workspaceId, project.id);
      return c.json({ project, canvas }, 201);
    });
  });

  app.get('/:project', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const actor = c.get('actor');
    const { rows } = await db.query(
      `SELECT ${projectFields} FROM tv_projects
      WHERE workspace_id = $1 AND project_id = $2
        AND ${tvProjectReadableSql('', '$3', '$4')}`,
      [actor.workspaceId, projectId, actor.workspaceType ?? 'personal', actor.memberId],
    );
    return rows.length ? c.json({ project: rows[0] }) : c.notFound();
  });

  app.patch('/:project/visibility', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const actor = c.get('actor');
    if (!actor.writable) return c.json({ error: 'read_only' }, 403);
    const { visibility, expectedVisibility } = await body(c, visibilityBody);
    if (visibility === 'team' && actor.workspaceType !== 'team') {
      return c.json({ error: 'invalid_visibility', message: 'Team visibility requires a team workspace.' }, 400);
    }
    const existing = await db.query(
      `SELECT owner_member_id, visibility FROM tv_projects
      WHERE workspace_id = $1 AND project_id = $2
        AND ${tvProjectReadableSql('', '$3', '$4')}`,
      [actor.workspaceId, projectId, actor.workspaceType ?? 'personal', actor.memberId],
    );
    if (!existing.rows.length) return c.notFound();
    const isOwner = existing.rows[0].owner_member_id === actor.memberId;
    if (!isOwner) {
      return c.json({ error: 'forbidden', message: 'Only the project owner can change visibility.' }, 403);
    }
    // Independent conditional update on visibility (does not depend on canvas graph revision,
    // OPEND-8266 review #07).
    const { rows } = await db.query(
      `UPDATE tv_projects SET visibility = $3
      WHERE workspace_id = $1 AND project_id = $2 AND owner_member_id = $4
        AND ($5::text IS NULL OR visibility = $5)
      RETURNING ${projectFields}`,
      [actor.workspaceId, projectId, visibility, actor.memberId, expectedVisibility ?? null],
    );
    if (rows.length) return c.json({ project: rows[0] });
    return c.json(
      { error: 'visibility_conflict', currentVisibility: existing.rows[0].visibility },
      409,
    );
  });

  app.on(['PUT', 'PATCH'], '/:project', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const actor = c.get('actor');
    if (!actor.writable) return c.json({ error: 'read_only' }, 403);
    const value = await body(c, title);
    const wsType = actor.workspaceType ?? 'personal';
    const { rows } = await db.query(
      `UPDATE tv_projects SET title = $3
      WHERE workspace_id = $1 AND project_id = $2
        AND ${tvProjectWritableSql('', '$4', '$5')}
      RETURNING ${projectFields}`,
      [actor.workspaceId, projectId, value, wsType, actor.memberId],
    );
    if (rows.length) return c.json({ project: rows[0] });
    const readable = await db.query(
      `SELECT 1 FROM tv_projects WHERE workspace_id = $1 AND project_id = $2
        AND ${tvProjectReadableSql('', '$3', '$4')}`,
      [actor.workspaceId, projectId, wsType, actor.memberId],
    );
    return readable.rowCount ? c.json({ error: 'forbidden' }, 403) : c.notFound();
  });

  app.delete('/:project', async c => {
    const projectId = c.req.param('project');
    if (projectId === internalProjectId) return c.notFound();
    const actor = c.get('actor');
    if (!actor.writable) return c.json({ error: 'read_only' }, 403);
    const wsType = actor.workspaceType ?? 'personal';
    const key = [actor.workspaceId, projectId];
    return transaction(db, async client => {
      // Keep multipart IDs for GC instead of losing them to ON DELETE CASCADE.
      const project = await client.query(
        `SELECT owner_member_id FROM tv_projects
        WHERE workspace_id = $1 AND project_id = $2
          AND ${tvProjectReadableSql('', '$3', '$4')}
        FOR UPDATE`,
        [actor.workspaceId, projectId, wsType, actor.memberId],
      );
      if (!project.rowCount) return c.notFound();
      if (wsType === 'team' && project.rows[0].owner_member_id !== actor.memberId) {
        return c.json({ error: 'forbidden' }, 403);
      }
      await client.query(
        `UPDATE tv_upload_sessions SET project_id = NULL, expires_at = now()
        WHERE workspace_id = $1 AND project_id = $2`,
        key,
      );
      await client.query('DELETE FROM tv_projects WHERE workspace_id = $1 AND project_id = $2', key);
      return c.body(null, 204);
    });
  });
  return app;
}
