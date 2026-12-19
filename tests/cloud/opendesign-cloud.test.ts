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
});
