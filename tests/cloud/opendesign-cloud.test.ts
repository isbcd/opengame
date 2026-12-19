import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { Pool } from 'pg';
import {
  createOpenDesignApiRouter,
  createOpenDesignCloudRuntime,
  handleOpenDesignPreviewRequest,
  listBundledDesignSystems,
  listBundledTemplateSummaries,
  type OpenDesignHostIdentity,
} from '../../packages/opendesign-cloud/src/index.ts';
import { createDbHandle } from '../../src/db/client.ts';
import {
  backfillLegacyDesignProjects,
  createOpenDesignBackedDesignRecords,
  lookupOpenDesignShareProject,
} from '../../src/services/opendesign-cloud-records.ts';

function buildTestIdentity(overrides?: Partial<OpenDesignHostIdentity>): OpenDesignHostIdentity {
  const workspacePersonalId = overrides?.workspaces?.[0]?.workspaceId ?? `ws-personal-${randomUUID().slice(0, 8)}`;
  const workspaceTeamId = overrides?.workspaces?.[1]?.workspaceId ?? `ws-team-${randomUUID().slice(0, 8)}`;
  const memberPersonalId = `mem-personal-${randomUUID().slice(0, 8)}`;
  const memberTeamId = `mem-team-${randomUUID().slice(0, 8)}`;
  const userId = overrides?.appUserId ?? `usr-${randomUUID().slice(0, 8)}`;
  return {
    authUserId: userId,
    appUserId: userId,
    displayName: 'OpenDesign Cloud Tester',
    email: 'tester@open-design.test',
    avatarUrl: null,
    activeWorkspaceId: workspacePersonalId,
    canSwitchWorkspace: true,
    amrConsoleUrl: 'https://console.open-design.test',
    workspaces: [
      {
        workspaceId: workspacePersonalId,
        workspaceName: 'Personal Studio',
        workspaceType: 'personal',
        workspaceMemberId: memberPersonalId,
        role: 'owner',
        lifecycleState: 'active',
        effectiveWriteAccess: 'writable',
        isDefault: true,
        planTier: 'pro',
      },
      {
        workspaceId: workspaceTeamId,
        workspaceName: 'Design Team',
        workspaceType: 'team',
        workspaceMemberId: memberTeamId,
        role: 'owner',
        lifecycleState: 'active',
        effectiveWriteAccess: 'writable',
        isDefault: false,
        planTier: 'team',
      },
    ],
    ...overrides,
  };
}

describe('OpenDesign Cloud unified package', () => {
  it('loads official templates with baked R2 video previews and curated design systems', async () => {
    const templates = listBundledTemplateSummaries();
    const systems = listBundledDesignSystems();

    assert.ok(templates.length >= 150, `expected >= 150 templates, got ${templates.length}`);
    const baked = templates.filter(item => item.previewPosterUrl && item.previewVideoUrl);
    assert.ok(baked.length >= 140, `expected >= 140 baked R2 previews, got ${baked.length}`);
    assert.ok(
      baked.every(item => item.previewPosterUrl!.startsWith('https://repo-assets.open-design.ai/')),
      'baked posters should point to repo-assets.open-design.ai',
    );
    assert.ok(systems.length >= 150, `expected >= 150 design systems, got ${systems.length}`);
  });

  it('serves public catalog and guest session over the Hono router without requiring PostgreSQL', async () => {
    const dummyPool = new Pool({ connectionString: 'postgres://127.0.0.1:1/unused', max: 1 });
    const runtime = createOpenDesignCloudRuntime({
      pool: dummyPool,
      schemaName: 'opendesign',
      appPublicOrigin: 'http://127.0.0.1:3000',
      previewPublicOrigin: 'http://preview.open-design.test:3000',
      previewTokenSecret: 'test-preview-secret-1234567890',
    });
    const router = createOpenDesignApiRouter(runtime, {
      resolveIdentity: async () => null,
    });

    try {
      const sessionRes = await router.request('/session');
      assert.equal(sessionRes.status, 200);
      const sessionBody = (await sessionRes.json()) as { authenticated: boolean };
      assert.equal(sessionBody.authenticated, false);

      const templatesRes = await router.request('/templates');
      assert.equal(templatesRes.status, 200);
      const templates = (await templatesRes.json()) as Array<{ templateId: string; previewVideoUrl?: string }>;
      assert.ok(templates.length >= 150);
      const saas = templates.find(t => t.templateId === 'saas-landing');
      assert.ok(saas?.previewVideoUrl, 'saas-landing should expose baked previewVideoUrl');

      const previewRes = await router.request('/templates/saas-landing/preview');
      assert.equal(previewRes.status, 200);
      assert.match(previewRes.headers.get('content-type') ?? '', /text\/html/);

      const systemsRes = await router.request('/design-systems');
      assert.equal(systemsRes.status, 200);
      const systems = (await systemsRes.json()) as Array<{ id: string }>;
      assert.ok(systems.length >= 150);

      const systemDetailRes = await router.request(`/design-systems/${encodeURIComponent(systems[0]!.id)}`);
      assert.equal(systemDetailRes.status, 200);
      const detail = (await systemDetailRes.json()) as { id: string; designMd: string };
      assert.equal(detail.id, systems[0]!.id);
      assert.ok(detail.designMd.length > 0);
    } finally {
      await dummyPool.end();
    }
  });

  it('executes full PostgreSQL cloud project lifecycle, versioning, comments, export, and public share', async t => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      t.skip('DATABASE_URL not set; skipping PostgreSQL end-to-end test');
      return;
    }

    const pool = new Pool({ connectionString: databaseUrl });
    const schemaName = `opendesign_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const runtime = createOpenDesignCloudRuntime({
      pool,
      schemaName,
      appPublicOrigin: 'http://127.0.0.1:3000',
      previewPublicOrigin: 'http://preview.open-design.test:3000',
      previewTokenSecret: 'test-preview-secret-1234567890',
    });

    let activeIdentity = buildTestIdentity();
    const router = createOpenDesignApiRouter(runtime, {
      resolveIdentity: async () => activeIdentity,
      onSelectWorkspace: async (_c, targetId) => {
        activeIdentity = { ...activeIdentity, activeWorkspaceId: targetId };
      },
    });

    try {
      await runtime.ensureMigrated();
      const personalWs = activeIdentity.workspaces[0]!;
      const teamWs = activeIdentity.workspaces[1]!;

      // 1. Authenticated session
      const sessionRes = await router.request('/session');
      assert.equal(sessionRes.status, 200);
      const session = (await sessionRes.json()) as { authenticated: boolean; workspaces: unknown[] };
      assert.equal(session.authenticated, true);
      assert.equal(session.workspaces.length, 2);

      // 2. Create project from template + design system
      const createRes = await router.request(`/workspaces/${personalWs.workspaceId}/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: randomUUID(),
          templateId: 'saas-landing',
          title: 'Launch Hero',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        projectId: string;
        headRevision: string;
        currentVersionId: string;
        filesManifest: Array<{ path: string }>;
      };
      assert.ok(created.projectId);
      assert.equal(created.headRevision, '1');
      assert.ok(created.filesManifest.some(f => f.path === 'index.html'));

      // 3. Save snapshot (revision 1 -> 2) and verify 409 conflict on stale revision
      const snapRes = await router.request(`/projects/${created.projectId}/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          requestId: randomUUID(),
          expectedRevision: '1',
          source: 'manual',
          puts: [{ path: 'index.html', content: '<!doctype html><html><body><h1>Updated v2</h1></body></html>' }],
        }),
      });
      assert.equal(snapRes.status, 200);
      const snap = (await snapRes.json()) as { revision?: string; headRevision?: string };
      assert.equal(snap.revision ?? snap.headRevision, '2');

      const staleRes = await router.request(`/projects/${created.projectId}/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          requestId: randomUUID(),
          expectedRevision: '1',
          source: 'manual',
          puts: [{ path: 'index.html', content: '<!doctype html><html><body>stale</body></html>' }],
        }),
      });
      assert.equal(staleRes.status, 409);

      // 4. Create comment + batch-status to pending_review
      const commentRes = await router.request(`/projects/${created.projectId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          filePath: 'index.html',
          body: 'Tighten hero contrast',
          anchor: { selector: 'h1', anchorVersion: 1 },
        }),
      });
      assert.equal(commentRes.status, 201);
      const comment = (await commentRes.json()) as { commentId: string };
      assert.ok(comment.commentId);

      const batchRes = await router.request(`/projects/${created.projectId}/comments/batch-status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          commentIds: [comment.commentId],
          status: 'pending_review',
        }),
      });
      assert.equal(batchRes.status, 200);

      // 5. Streaming HTML and ZIP export
      const htmlExport = await router.request(
        `/projects/${created.projectId}/export?format=html&workspaceId=${encodeURIComponent(personalWs.workspaceId)}`,
      );
      assert.equal(htmlExport.status, 200);
      assert.match(await htmlExport.text(), /Updated v2/);

      const zipExport = await router.request(
        `/projects/${created.projectId}/export?format=zip&workspaceId=${encodeURIComponent(personalWs.workspaceId)}`,
      );
      assert.equal(zipExport.status, 200);
      assert.equal(zipExport.headers.get('content-type'), 'application/zip');
      const zipBuf = Buffer.from(await zipExport.arrayBuffer());
      assert.equal(zipBuf.subarray(0, 2).toString('utf8'), 'PK');

      // 6. Publish public share link, verify /s/:token & /p/:token/v1/*, then emergency stop -> 410
      const pubRes = await router.request(`/projects/${created.projectId}/publication`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          action: 'publish',
          requestId: randomUUID(),
        }),
      });
      assert.equal(pubRes.status, 200);
      const { publication } = (await pubRes.json()) as { publication: { url: string; token: string } };
      assert.ok(publication.url.includes('/s/'));

      const shareShell = await handleOpenDesignPreviewRequest(new Request(publication.url), runtime);
      assert.ok(shareShell);
      assert.equal(shareShell.status, 200);
      const shellHtml = await shareShell.text();
      const iframeSrc = /src="(\/p\/[^"]+)"/.exec(shellHtml)?.[1];
      assert.ok(iframeSrc, 'share shell should embed sandboxed /p/:token/v1/ iframe');

      const payloadUrl = new URL(iframeSrc, publication.url).href;
      const sharePayload = await handleOpenDesignPreviewRequest(new Request(payloadUrl), runtime);
      assert.ok(sharePayload);
      assert.equal(sharePayload.status, 200);
      assert.match(await sharePayload.text(), /Updated v2/);

      const stopRes = await router.request(`/projects/${created.projectId}/publication`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          action: 'stop',
          requestId: randomUUID(),
        }),
      });
      assert.equal(stopRes.status, 200);

      const stoppedShell = await handleOpenDesignPreviewRequest(new Request(publication.url), runtime);
      assert.ok(stoppedShell);
      assert.equal(stoppedShell.status, 410);

      // 7. Move project from personal workspace to team workspace, switch workspace, and toggle visibility
      const moveRes = await router.request(`/projects/${created.projectId}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: personalWs.workspaceId,
          destinationWorkspaceId: teamWs.workspaceId,
          requestId: randomUUID(),
        }),
      });
      assert.equal(moveRes.status, 200);

      const selectRes = await router.request('/workspaces/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: teamWs.workspaceId }),
      });
      assert.equal(selectRes.status, 200);

      const visRes = await router.request(`/projects/${created.projectId}/visibility`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: teamWs.workspaceId, visibility: 'team' }),
      });
      assert.equal(visRes.status, 200);
      const updated = (await visRes.json()) as { visibility: string };
      assert.equal(updated.visibility, 'team');
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
      await pool.end();
    }
  });

  it('bridges SuperAgent DesignRecordStore bi-directionally with opendesign schema and backfills legacy projects', async t => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      t.skip('DATABASE_URL not set; skipping SuperAgent bridge PostgreSQL test');
      return;
    }

    const handle = createDbHandle({ connectionString: databaseUrl });
    const db = handle.db;
    const { rows: tableCheck } = await db.$client.query<{ has_legacy: boolean }>(
      `SELECT (to_regclass('public.workspaces') IS NOT NULL
           AND to_regclass('public.users') IS NOT NULL
           AND to_regclass('public.design_projects') IS NOT NULL) AS has_legacy`,
    );
    if (!tableCheck[0]?.has_legacy) {
      await handle.close();
      t.skip('OpenGame public schema tables not migrated in DATABASE_URL');
      return;
    }

    const userId = randomUUID();
    const workspaceId = randomUUID();
    const externalWorkspaceId = `ext-ws-${randomUUID().slice(0, 8)}`;
    const appUserId = `app-usr-${randomUUID().slice(0, 8)}`;
    const agentProjectId = randomUUID();
    const agentShelfId = `shelf_agent_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const legacyProjectId = randomUUID();
    const legacyShelfId = `shelf_legacy_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const legacyVersionId = randomUUID();
    const legacyCommentId = randomUUID();

    try {
      await db.$client.query(
        `INSERT INTO public.users (id, oidc_sub, app_user_id, email, display_name)
         VALUES ($1, $2, $3, $4, 'Bridge Tester')`,
        [userId, `sub-${userId}`, appUserId, `bridge-${userId.slice(0, 6)}@test.local`],
      );
      await db.$client.query(
        `INSERT INTO public.workspaces (id, slug, external_workspace_id, workspace_type, name, owner_user_id)
         VALUES ($1, $2, $3, 'personal', 'Bridge Personal', $4)`,
        [workspaceId, `slug-${workspaceId.slice(0, 8)}`, externalWorkspaceId, userId],
      );
      await db.$client.query(
        `INSERT INTO public.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [workspaceId, userId],
      );

      // 1. Write via OpenGame SuperAgent's DesignRecordStore -> lands directly in opendesign schema
      let permitted = false;
      const records = createOpenDesignBackedDesignRecords(db, async owner => {
        assert.deepEqual(owner, { workspaceId, userId });
        return permitted;
      }).forOwner({ workspaceId, userId });
      const now = Date.now();
      await records.save({
        id: agentProjectId,
        title: 'SuperAgent Created Hero',
        scenario: 'prototype',
        entry: 'index.html',
        designSystemId: null,
        templateId: 'saas-landing',
        source: 'template',
        shelfProjectId: agentShelfId,
        createdAt: now,
        updatedAt: now,
        trashedAt: null,
      });
      await records.addVersion(agentProjectId, {
        id: randomUUID(),
        label: 'v1',
        number: 1,
        createdAt: now,
        source: 'create',
        summary: 'Initial template',
        prompt: null,
        restoredFrom: null,
        entry: 'index.html',
        files: [{ path: 'index.html', sha256: 'abc123', size: 128 }],
        revision: '1',
      });
      // Simulate Pilot committing revision 2 and recordAgentChange writing v2
      await records.addVersion(agentProjectId, {
        id: randomUUID(),
        label: 'v2',
        number: 2,
        createdAt: now + 1000,
        source: 'agent',
        summary: 'Agent edit',
        prompt: null,
        restoredFrom: null,
        entry: 'index.html',
        files: [{ path: 'index.html', sha256: 'def456', size: 256 }],
        revision: '2',
      });

      const listed = await records.list();
      assert.ok(listed.some(item => item.id === agentProjectId && item.shelfProjectId === agentShelfId));
      const versionLog = await records.versions(agentProjectId);
      assert.equal(versionLog.versions.length, 2);
      assert.equal(versionLog.versions[1]?.source, 'agent');
      assert.equal(versionLog.versions[1]?.revision, '2');

      // Verify OpenDesign Cloud table has canonical workspace_id, head_revision=2, and files_manifest
      const { rows: odRows } = await db.$client.query<{
        workspace_id: string;
        owner_app_user_id: string;
        owner_member_id: string;
        head_revision: string;
      }>(
        `SELECT workspace_id, owner_app_user_id, owner_member_id, head_revision::text
           FROM opendesign.design_projects WHERE project_id = $1`,
        [agentProjectId],
      );
      assert.equal(odRows[0]?.workspace_id, externalWorkspaceId);
      assert.equal(odRows[0]?.owner_app_user_id, appUserId);
      assert.equal(odRows[0]?.owner_member_id, userId);
      assert.equal(odRows[0]?.head_revision, '2');

      // Verify comment creation & resolution syncs back to opendesign.design_project_comments
      const commentId = randomUUID();
      await db.$client.query(
        `INSERT INTO opendesign.design_project_comments (
           comment_id, project_id, author_app_user_id, author_member_id,
           author_display_name, file_path, anchor, body, status, shelf_revision
         ) VALUES ($1, $2, $3, $4, 'Tester', 'index.html', '{"selector":"h1"}'::jsonb, 'Make hero larger', 'open', 2)`,
        [commentId, agentProjectId, appUserId, userId],
      );
      const versionId = versionLog.versions[1]!.id;
      const status = async () => (await db.$client.query(
        'SELECT status FROM opendesign.design_project_comments WHERE comment_id = $1', [commentId],
      )).rows[0].status;
      await records.reviewSavedComments!(agentProjectId, versionId, [commentId]);
      assert.equal(await status(), 'open', 'revoked membership');
      permitted = true;
      await records.reviewSavedComments!(agentProjectId, versionLog.versions[0]!.id, [commentId]);
      assert.equal(await status(), 'open', 'an unrelated version cannot mark the comment');
      await records.reviewSavedComments!(agentProjectId, versionId, [commentId, commentId]);
      assert.equal(await status(), 'pending_review', 'server delivery requires no active browser');
      const loadedComments = await records.comments(agentProjectId);
      assert.equal(loadedComments.length, 1);
      assert.equal(loadedComments[0]?.status, 'open');
      await records.setComments(agentProjectId, loadedComments);
      assert.equal(await status(), 'pending_review', 'snapshot rewrites preserve pending review');
      // Load the runtime adapter at the same boundary as the cloud scenario tests.
      const { DesignProjects } = await import(new URL('../../design-projects.ts', import.meta.url).href);
      const projects = new DesignProjects('.');
      projects.setStores({
        records,
        files: {
          snapshot: async () => ({ revision: '2', files: versionLog.versions[1]!.files }),
          directory: () => undefined,
        },
        exports: {},
        local: false,
      });
      const { comment: other } = await projects.createComment(agentProjectId, {
        requestId: randomUUID(), text: 'Second note', expectedRevision: '2',
        anchor: { filePath: 'index.html', viewport: { id: 'desktop', width: 1024, height: 768 } },
      });
      assert.equal(await status(), 'pending_review', 'creating another comment preserves review');
      await projects.updateComment(agentProjectId, other.id, { text: 'Updated note', status: 'resolved' });
      assert.equal(await status(), 'pending_review', 'updating another comment preserves review');
      await projects.deleteComment(agentProjectId, other.id);
      assert.equal(await status(), 'pending_review', 'deleting another comment preserves review');
      await projects.updateComment(agentProjectId, commentId, { text: 'Make hero larger please' });
      assert.equal(await status(), 'pending_review', 'text edits leave status alone');
      await projects.updateComment(agentProjectId, commentId, { status: 'open' });
      assert.equal(await status(), 'open', 'explicit reopen still works');
      await records.reviewSavedComments!(agentProjectId, versionId, [commentId]);
      await projects.updateComment(agentProjectId, commentId, { status: 'resolved' });
      await records.reviewSavedComments!(agentProjectId, versionId, [commentId]);
      assert.equal(await status(), 'resolved', 'late delivery preserves manual resolution');
      const { rows: commentRows } = await db.$client.query<{ status: string }>(
        `SELECT status FROM opendesign.design_project_comments WHERE comment_id = $1`,
        [commentId],
      );
      assert.equal(commentRows[0]?.status, 'resolved');

      // Verify web-publish share lookup resolves OpenDesign Cloud projects
      const shareLookup = await lookupOpenDesignShareProject(
        db,
        {
          authMode: 'oidc',
          authMethod: 'session_cookie',
          userId,
          workspaceId,
          externalWorkspaceId,
          appUserId,
          role: 'owner',
          scopes: ['projects:read'],
        },
        agentProjectId,
      );
      assert.equal(shareLookup.status, 'ok');
      if (shareLookup.status === 'ok') {
        assert.equal(shareLookup.record.shelfProjectId, agentShelfId);
      }

      // 2. Legacy public.design_projects -> opendesign.design_projects idempotent backfill
      await db.$client.query(
        `INSERT INTO public.design_projects (workspace_id, user_id, project_id, current_version_id, data, comments)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
        [
          workspaceId,
          userId,
          legacyProjectId,
          legacyVersionId,
          JSON.stringify({
            id: legacyProjectId,
            title: 'Legacy Online Design',
            scenario: 'deck',
            entry: 'index.html',
            templateId: 'html-ppt-executive',
            shelfProjectId: legacyShelfId,
            createdAt: now,
            updatedAt: now,
          }),
          JSON.stringify([
            {
              id: legacyCommentId,
              projectId: legacyProjectId,
              text: 'Fix slide 2 spacing',
              status: 'open',
              anchor: { filePath: 'index.html', viewport: { id: 'desktop', width: 1280, height: 800 } },
              sourceRevision: '1',
              author: 'user',
              createdAt: now,
              updatedAt: now,
              commentRevision: 1,
            },
          ]),
        ],
      );
      await db.$client.query(
        `INSERT INTO public.design_project_versions (workspace_id, user_id, project_id, version_id, number, data)
         VALUES ($1, $2, $3, $4, 1, $5::jsonb)`,
        [
          workspaceId,
          userId,
          legacyProjectId,
          legacyVersionId,
          JSON.stringify({
            id: legacyVersionId,
            label: 'v1',
            number: 1,
            source: 'create',
            summary: 'Legacy initial',
            revision: '1',
            files: [{ path: 'index.html', sha256: 'legacysha', size: 512 }],
          }),
        ],
      );

      const firstPass = await backfillLegacyDesignProjects(db);
      assert.equal(firstPass.projectsMigrated >= 1, true);
      assert.equal(firstPass.versionsMigrated >= 1, true);
      assert.equal(firstPass.commentsMigrated >= 1, true);

      // Idempotency check: second backfill migrates 0 duplicates
      const secondPass = await backfillLegacyDesignProjects(db);
      assert.equal(secondPass.projectsMigrated, 0);

      const migrated = await records.read(legacyProjectId);
      assert.ok(migrated);
      assert.equal(migrated.title, 'Legacy Online Design');
      assert.equal(migrated.shelfProjectId, legacyShelfId);
      const migratedVersions = await records.versions(legacyProjectId);
      assert.equal(migratedVersions.versions.length, 1);
      const migratedComments = await records.comments(legacyProjectId);
      assert.equal(migratedComments.length, 1);
      assert.equal(migratedComments[0]?.text, 'Fix slide 2 spacing');
    } finally {
      await db.$client.query('DELETE FROM opendesign.design_projects WHERE project_id = ANY($1::text[])', [
        [agentProjectId, legacyProjectId],
      ]).catch(() => {});
      await db.$client.query('DELETE FROM public.design_projects WHERE project_id = $1', [legacyProjectId]).catch(() => {});
      await db.$client.query('DELETE FROM public.workspace_members WHERE workspace_id = $1', [workspaceId]).catch(() => {});
      await db.$client.query('DELETE FROM public.workspaces WHERE id = $1', [workspaceId]).catch(() => {});
      await db.$client.query('DELETE FROM public.users WHERE id = $1', [userId]).catch(() => {});
      await handle.close();
    }
  });
});
