import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.js';
import type { DesignAuthContext } from '../src/contracts/auth.js';
import { CloudError } from '../src/contracts/errors.js';
import type { Queryable, QueryResultRow, TransactionalDb } from '../src/db/types.js';
import { handleProjectExport } from '../src/export/http.js';
import { createSuperAgentInternalHandler } from '../src/internal/superagent-http.js';
import { createCloudObservability, normalizeHttpRoute } from '../src/observability/lens.js';
import {
  classifyDesignExportError,
  classifyProjectSaveError,
  classifyVersionRegisterError,
  DRAFT_LOSS_REASONS,
  SHARE_STOP_SURFACES,
} from '../src/observability/metrics.js';
import { handlePublicShareApiRequest, handlePublicShareRequest, managePublication } from '../src/share/http.js';
import { createShareAuthService } from '../src/share-auth/service.js';
import { ShelfError } from '../src/shelf/client.js';
import { handleWriteRequest } from '../src/write/http.js';
import { createMcpRequests } from '../src/write/mcp-requests.js';
import { createSqlitePgDb } from './helpers/design-db.js';
import { createMockAuthorizeDesign } from './helpers/fake-auth.js';
import { createMemoryShelf } from './helpers/memory-shelf.js';

const OWNER: DesignAuthContext = {
  workspaceId: 'ws-metrics',
  workspaceMemberId: 'member-metrics',
  appUserId: 'user-metrics',
  effectiveWriteAccess: 'writable',
  role: 'owner',
  workspaceType: 'team',
  membershipVersion: null,
};

async function metricValue(
  obs: ReturnType<typeof createCloudObservability>,
  name: string,
  labels: Record<string, string>,
): Promise<number> {
  const rendered = await obs.renderMetrics();
  const pairs = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  for (const line of rendered.body.split('\n')) {
    if (!line.startsWith(`${name}{`)) continue;
    if (pairs.every(pair => line.includes(pair))) {
      const value = Number(line.slice(line.lastIndexOf(' ') + 1));
      return Number.isFinite(value) ? value : 0;
    }
  }
  return 0;
}

async function seedProject(t: TestContext, projectId = 'proj-metrics') {
  const db = createSqlitePgDb(t);
  const shelf = createMemoryShelf();
  const created = await shelf.createProject({
    title: 'Metrics Test',
    requestId: `init-${projectId}`,
    scopePath: 'team',
    files: [
      { path: 'index.html', data: '<!doctype html><h1>Hello</h1>' },
      { path: 'assets/app.js', data: 'console.log(1);' },
    ],
  });
  const manifest = await shelf.listFiles(created);
  await db.query(
    `INSERT INTO design_projects (project_id, workspace_id, owner_app_user_id, owner_member_id,
      title, visibility, shelf_project_id, shelf_scope_path, head_revision, current_version_id)
     VALUES ($1,$2,$3,$4,$5,'team',$6,'team',1,'ver-1')`,
    [projectId, OWNER.workspaceId, OWNER.appUserId, OWNER.workspaceMemberId, 'Metrics Test', created.projectId],
  );
  await db.query(
    `INSERT INTO design_project_versions (version_id, project_id, shelf_revision, source,
      created_by_app_user_id, created_by_member_id, files_manifest)
     VALUES ('ver-1',$1,1,'init',$2,$3,$4)`,
    [projectId, OWNER.appUserId, OWNER.workspaceMemberId, JSON.stringify(manifest.files)],
  );
  return { db, shelf, projectId, shelfProjectId: created.projectId };
}

test('OPEND-8246: single-event P0 counters pre-initialize zero baseline series immediately on startup', async () => {
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const rendered = await obs.renderMetrics();

  for (const reason of DRAFT_LOSS_REASONS) {
    assert.match(
      rendered.body,
      new RegExp(`opendesign_cloud_api_draft_loss_confirmed_total\\{reason="${reason}",stability_module="work_load"\\} 0`),
    );
  }
  for (const surface of SHARE_STOP_SURFACES) {
    for (const statusCode of ['200', 'other']) {
      assert.match(
        rendered.body,
        new RegExp(
          `opendesign_cloud_api_share_stop_enforcement_total\\{surface="${surface}",outcome="leaked",status_code="${statusCode}",stability_module="export_share"\\} 0`,
        ),
      );
    }
    for (const statusCode of ['404', '410']) {
      assert.match(
        rendered.body,
        new RegExp(
          `opendesign_cloud_api_share_stop_enforcement_total\\{surface="${surface}",outcome="enforced",status_code="${statusCode}",stability_module="export_share"\\} 0`,
        ),
      );
    }
  }
});

test('OPEND-8246: registers all 6 metrics on /metrics, enforces bounded enum labels, and normalizes internal routes', async () => {
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });

  obs.metrics.recordDraftLossConfirmed('unrecognized_reason_xyz');
  obs.metrics.recordProjectSave({
    operation: 'unknown_op',
    outcome: 'weird_outcome',
    failureCode: 'free_text_error_123',
  });
  obs.metrics.recordVersionRegister({
    source: 'random_source',
    outcome: 'bogus_outcome',
    failureCode: 'raw_pg_msg',
  });
  obs.metrics.recordDesignExport({
    format: 'mp4_motion',
    outcome: 'weird',
    failureCode: 'stack_trace_leak',
  });
  obs.metrics.recordPublicShareAccess({
    surface: 'unknown_surface',
    outcome: 'weird',
    failureCode: 'raw_err',
  });
  const leaked = obs.metrics.recordShareStopEnforcement({
    surface: 'unknown_surface',
    statusCode: 502,
  });
  assert.equal(leaked, 'leaked');

  const rendered = await obs.renderMetrics();
  for (const name of [
    'opendesign_cloud_api_draft_loss_confirmed_total',
    'opendesign_cloud_api_project_save_total',
    'opendesign_cloud_api_version_register_total',
    'opendesign_cloud_api_design_export_total',
    'opendesign_cloud_api_public_share_access_total',
    'opendesign_cloud_api_share_stop_enforcement_total',
  ]) {
    assert.match(rendered.body, new RegExp(`# TYPE ${name} counter`));
  }

  // Unknown enum labels must collapse to 'other' and never leak raw input text.
  assert.doesNotMatch(rendered.body, /unrecognized_reason_xyz|free_text_error_123|raw_pg_msg|mp4_motion|stack_trace_leak/);
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_draft_loss_confirmed_total', {
      reason: 'other',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_project_save_total', {
      operation: 'other',
      outcome: 'other',
      failure_code: 'other',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_share_stop_enforcement_total', {
      surface: 'other',
      outcome: 'leaked',
      status_code: 'other',
      stability_module: 'export_share',
    }),
    1,
  );

  // Internal Design API routes are bounded in normalizeHttpRoute.
  assert.equal(normalizeHttpRoute('/api/internal/design/projects/save'), '/api/internal/design/projects/save');
  assert.equal(normalizeHttpRoute('/api/internal/design/projects/versions/add'), '/api/internal/design/projects/versions/add');
  assert.equal(normalizeHttpRoute('/api/internal/design/custom/user-123'), '/api/internal/design/:unmatched');

  // HTTP 501 errors are excluded by all classifiers.
  const notImplemented = new CloudError('SERVICE_UNAVAILABLE', 'Unlaunched', { status: 501 });
  assert.equal(classifyProjectSaveError(notImplemented), null);
  assert.equal(classifyVersionRegisterError(notImplemented), null);
  assert.equal(classifyDesignExportError(notImplemented), null);
});

test('OPEND-8246: project save and version registration outcomes are tracked and strictly separated from confirmed draft loss', async t => {
  const { db, shelf, projectId } = await seedProject(t);
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const authorize = createMockAuthorizeDesign(OWNER);
  const deps = { db, shelf, authorize, metrics: obs.metrics };

  const post = (suffix: string, body: Record<string, unknown>) =>
    handleWriteRequest(
      deps,
      new Request(`http://localhost/api/design/projects/${projectId}/${suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: OWNER.workspaceId, ...body }),
      }),
    );

  // 1. Successful manual snapshot save -> project_save success + version_register registered
  const saveOk = await post('snapshot', {
    requestId: 'req-save-1',
    expectedRevision: '1',
    source: 'manual',
    puts: [{ path: 'index.html', content: '<h1>v2</h1>' }],
  });
  assert.equal(saveOk.status, 200);

  // 2. Idempotent replay of the same requestId -> project_save success + version_register idempotent_replay
  const replay = await post('snapshot', {
    requestId: 'req-save-1',
    expectedRevision: '1',
    source: 'manual',
    puts: [{ path: 'index.html', content: '<h1>v2</h1>' }],
  });
  assert.equal(replay.status, 200);

  // 3. Revision conflict -> project_save client_error/revision_conflict + version_register conflict/revision_conflict
  const conflictRes = await post('snapshot', {
    requestId: 'req-save-conflict',
    expectedRevision: '1',
    source: 'visual',
    puts: [{ path: 'index.html', content: '<h1>stale</h1>' }],
  });
  assert.equal(conflictRes.status, 409);

  // 4. Shelf unavailable during snapshot -> project_save failed/shelf_unavailable + version_register failed/shelf_unavailable
  const origCommit = shelf.commit.bind(shelf);
  shelf.commit = async () => {
    throw new ShelfError(503, 'unavailable', 'shelf_down');
  };
  const shelfFail = await post('snapshot', {
    requestId: 'req-save-shelf-fail',
    expectedRevision: '2',
    source: 'manual',
    puts: [{ path: 'index.html', content: '<h1>down</h1>' }],
  });
  assert.equal(shelfFail.status, 503);
  shelf.commit = origCommit;

  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_project_save_total', {
      operation: 'snapshot',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    2,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_project_save_total', {
      operation: 'snapshot',
      outcome: 'client_error',
      failure_code: 'revision_conflict',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_project_save_total', {
      operation: 'snapshot',
      outcome: 'failed',
      failure_code: 'shelf_unavailable',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'manual',
      outcome: 'registered',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'manual',
      outcome: 'idempotent_replay',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'visual',
      outcome: 'conflict',
      failure_code: 'revision_conflict',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'manual',
      outcome: 'failed',
      failure_code: 'shelf_unavailable',
      stability_module: 'work_load',
    }),
    1,
  );

  // Normal save failures and conflicts MUST NOT trigger confirmed draft loss (P0).
  for (const reason of DRAFT_LOSS_REASONS) {
    assert.equal(
      await metricValue(obs, 'opendesign_cloud_api_draft_loss_confirmed_total', {
        reason,
        stability_module: 'work_load',
      }),
      0,
    );
  }
});

test('OPEND-8246: version registration does not double-count when transaction COMMIT fails', async t => {
  const { db: baseDb, shelf, projectId } = await seedProject(t, 'proj-commit-fail');
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const failingCommitDb: TransactionalDb = {
    query: baseDb.query.bind(baseDb),
    async withTransaction(fn) {
      await baseDb.withTransaction(fn);
      throw Object.assign(new Error('serialization_failure'), { code: '40001' });
    },
  };
  const res = await handleWriteRequest(
    { db: failingCommitDb, shelf, authorize: createMockAuthorizeDesign(OWNER), metrics: obs.metrics },
    new Request(`http://localhost/api/design/projects/${projectId}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: OWNER.workspaceId,
        requestId: 'req-commit-fail-1',
        expectedRevision: '1',
        source: 'manual',
        puts: [{ path: 'index.html', content: '<h1>commit-fail</h1>' }],
      }),
    }),
  ).catch(() => null);
  assert.equal(res, null);
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'manual',
      outcome: 'registered',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    0,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'manual',
      outcome: 'failed',
      failure_code: 'db_error',
      stability_module: 'work_load',
    }),
    1,
  );
});

test('OPEND-8246: confirmed draft loss fires on MCP reconciliation/lost_authority anomalies', async t => {
  const { db, projectId } = await seedProject(t, 'proj-mcp-loss');
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const requests = createMcpRequests(db, obs.metrics);

  const binding = {
    source: 'mcp' as const,
    credentialKind: 'mcp' as const,
    tool: 'design_write_entry' as const,
    action: 'project.write' as const,
    credentialId: 'cred-1',
    credentialRevision: '1',
    authUserId: 'auth-1',
    appUserId: OWNER.appUserId,
    workspaceId: OWNER.workspaceId,
    workspaceMemberId: OWNER.workspaceMemberId,
    projectId,
  };

  // Claim a lease and fail with committed + FORBIDDEN (lost_authority).
  const claim = await requests.claim(binding, {
    requestId: '11111111-1111-4111-8111-111111111111',
    expectedRevision: '1',
    path: 'index.html',
    content: '<h1>orphan</h1>',
  });
  assert.equal(claim.state, 'acquired');
  await requests.fail(claim.lease, {
    code: 'FORBIDDEN',
    outcome: 'committed',
    shelfRevision: '2',
  });

  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_draft_loss_confirmed_total', {
      reason: 'lost_authority',
      stability_module: 'work_load',
    }),
    1,
  );

  // Verify reconciliation_required and quarantined reasons are also emitted cleanly.
  obs.metrics.recordDraftLossConfirmed('reconciliation_required');
  obs.metrics.recordDraftLossConfirmed('quarantined');
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_draft_loss_confirmed_total', {
      reason: 'reconciliation_required',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_draft_loss_confirmed_total', {
      reason: 'quarantined',
      stability_module: 'work_load',
    }),
    1,
  );
});

test('OPEND-8246: design export records HTML/ZIP success, mid-stream ZIP stream_error, and client_aborted', async t => {
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const shelf = createMemoryShelf();
  const created = await shelf.createProject({
    title: 'Export Metrics',
    requestId: 'init-export',
    scopePath: 'team',
    files: [
      { path: 'index.html', data: '<!doctype html><p>ok</p>' },
      { path: 'z-big.bin', data: Buffer.alloc(64 * 1024, 65) },
    ],
  });
  const db: Queryable = {
    async query<R extends QueryResultRow>(sql: string) {
      if (sql.includes('FROM design_projects')) {
        return {
          rows: [{
            project_id: 'design-exp',
            workspace_id: OWNER.workspaceId,
            owner_member_id: OWNER.workspaceMemberId,
            title: 'Export Metrics',
            visibility: 'team',
            project_mode: 'editable',
            head_revision: '1',
            shelf_project_id: created.projectId,
            entry_path: 'index.html',
            deleted_at: null,
          }] as unknown as R[],
          rowCount: 1,
        };
      }
      return { rows: [] as R[], rowCount: 0 };
    },
  };

  let mode: 'ok' | 'mid_stream_error' | 'hang_for_abort' = 'ok';
  const origReadStream = shelf.readFileStream.bind(shelf);
  shelf.readFileStream = async input => {
    if (mode === 'mid_stream_error' && input.path === 'z-big.bin') {
      return {
        status: 'ok',
        revision: input.revision ?? '1',
        etag: '"mid-stream-error"',
        stream: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error('disk read interrupted'));
          },
        }),
      };
    }
    if (mode === 'hang_for_abort' && input.path === 'z-big.bin') {
      return {
        status: 'ok',
        revision: input.revision ?? '1',
        etag: '"hang-for-abort"',
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            input.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        }),
      };
    }
    return origReadStream(input);
  };

  const server = createServer(async (req, res) => {
    if (!await handleProjectExport(req, res, {
      workspaceId: OWNER.workspaceId,
      authorizeDesign: createMockAuthorizeDesign(OWNER),
      db,
      shelf,
      metrics: obs.metrics,
    })) {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}/api/design/projects/design-exp/export`;

  // HTML + ZIP success
  assert.equal((await fetch(`${base}?format=html`)).status, 200);
  assert.equal((await fetch(`${base}?format=zip`)).status, 200);

  // Mid-stream ZIP failure after headersSent
  mode = 'mid_stream_error';
  await assert.rejects(async () => {
    const res = await fetch(`${base}?format=zip`);
    await res.arrayBuffer();
  });

  // Client abort mid-ZIP
  mode = 'hang_for_abort';
  const ac = new AbortController();
  const abortedReq = fetch(`${base}?format=zip`, { signal: ac.signal }).then(r => r.arrayBuffer());
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(abortedReq);
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_design_export_total', {
      format: 'html',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_design_export_total', {
      format: 'zip',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_design_export_total', {
      format: 'zip',
      outcome: 'failed',
      failure_code: 'stream_error',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_design_export_total', {
      format: 'zip',
      outcome: 'aborted',
      failure_code: 'client_aborted',
      stability_module: 'export_share',
    }),
    1,
  );
});

test('OPEND-8246: public share access and stopped publication enforcement (410/404 enforced vs 200 leaked guard)', async t => {
  const { db, shelf, projectId } = await seedProject(t, 'proj-share-metrics');
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const origins = { previewPublicOrigin: 'https://preview.example', appPublicOrigin: 'https://app.example' };
  const pubDeps = {
    ...origins,
    db,
    shelf,
    authorizeDesign: createMockAuthorizeDesign(OWNER),
    metrics: obs.metrics,
  };

  const published = await managePublication(pubDeps, {
    projectId,
    workspaceId: OWNER.workspaceId,
    action: 'publish',
    requestId: 'pub-1',
  });
  assert(published);
  const token = published.publicToken;

  const shareAuth = createShareAuthService({
    db,
    config: {
      shellOrigin: 'https://share.example',
      authorKeySecret: 'a'.repeat(32),
    },
  });

  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/api/design/shares/')) {
      await handlePublicShareApiRequest(req, res, {
        db,
        shareAuth,
        previewPublicOrigin: origins.previewPublicOrigin,
        shareShellOrigin: 'https://share.example',
        metrics: obs.metrics,
      });
      return;
    }
    await handlePublicShareRequest(req, res, {
      ...origins,
      db,
      shelf,
      metrics: obs.metrics,
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const call = async (path: string, host = 'preview.example') => {
    const req = httpRequest({ host: '127.0.0.1', port: addr.port, path, method: 'GET', headers: { host } });
    req.end();
    const [res] = (await once(req, 'response')) as [IncomingMessage];
    for await (const _ of res) {
      // drain
    }
    return res.statusCode ?? 0;
  };

  // Active publication: visitor, meta, asset, missing token
  assert.equal(await call(`/s/${token}`), 200);
  assert.equal(await call(`/s/${token}/meta`), 200);
  assert.equal(await call(`/p/${token}/v1/index.html`), 200);
  assert.equal(await call(`/s/${'0'.repeat(32)}`), 404);

  // Stop publication -> HTTP 410 unchanged, enforcement recorded as enforced
  await managePublication(pubDeps, {
    projectId,
    workspaceId: OWNER.workspaceId,
    action: 'stop',
    requestId: 'pub-stop-1',
  });
  assert.equal(await call(`/s/${token}`), 410);
  assert.equal(await call(`/p/${token}/v1/index.html`), 410);
  assert.equal(await call(`/api/design/shares/${token}/meta`, 'share.example'), 410);

  // Explicit guard check: 404 is enforced, 200 is leaked (P0)
  assert.equal(obs.metrics.recordShareStopEnforcement({ surface: 'visitor', statusCode: 404 }), 'enforced');
  assert.equal(obs.metrics.recordShareStopEnforcement({ surface: 'visitor', statusCode: 200 }), 'leaked');

  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_public_share_access_total', {
      surface: 'visitor',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_public_share_access_total', {
      surface: 'visitor',
      outcome: 'not_found',
      failure_code: 'not_found',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_public_share_access_total', {
      surface: 'visitor',
      outcome: 'blocked_stopped',
      failure_code: 'publication_stopped',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_share_stop_enforcement_total', {
      surface: 'visitor',
      outcome: 'enforced',
      status_code: '410',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_share_stop_enforcement_total', {
      surface: 'asset',
      outcome: 'enforced',
      status_code: '410',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_share_stop_enforcement_total', {
      surface: 'meta',
      outcome: 'enforced',
      status_code: '410',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_share_stop_enforcement_total', {
      surface: 'visitor',
      outcome: 'enforced',
      status_code: '404',
      stability_module: 'export_share',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_share_stop_enforcement_total', {
      surface: 'visitor',
      outcome: 'leaked',
      status_code: '200',
      stability_module: 'export_share',
    }),
    1,
  );
});

test('OPEND-8246: internal SuperAgent routes record save/commit, version registration, and export metrics', async t => {
  const { db: baseDb, shelf, projectId } = await seedProject(t, 'proj-sa-metrics');
  await baseDb.query("ALTER TABLE design_projects ADD COLUMN scenario TEXT NOT NULL DEFAULT 'prototype'");
  await baseDb.query('ALTER TABLE design_projects ADD COLUMN design_system_id TEXT');
  await baseDb.query("ALTER TABLE design_projects ADD COLUMN origin_source TEXT NOT NULL DEFAULT 'blank'");
  await baseDb.query('ALTER TABLE design_projects ADD COLUMN exports_shelf_project_id TEXT');
  await baseDb.query('ALTER TABLE design_project_versions ADD COLUMN prompt TEXT');
  await baseDb.query(`CREATE TABLE IF NOT EXISTS design_superagent_exports (
    export_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    owner_app_user_id TEXT NOT NULL,
    format TEXT NOT NULL,
    shelf_project_id TEXT NOT NULL,
    shelf_path TEXT NOT NULL,
    shelf_revision TEXT NOT NULL,
    record JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const rewrite = (sql: string) => sql.replace(/\bGREATEST\s*\(/gi, 'MAX(');
  const db: TransactionalDb = {
    query<R extends QueryResultRow>(text: string, values?: readonly unknown[]) {
      return baseDb.query<R>(rewrite(text), values);
    },
    withTransaction(fn) {
      return baseDb.withTransaction(tx => fn({
        query<R extends QueryResultRow>(text: string, values?: readonly unknown[]) {
          return tx.query<R>(rewrite(text), values);
        },
      }));
    },
  };
  const obs = createCloudObservability({ NODE_ENV: 'test' }, { accessLogs: false });
  const token = 'superagent-secret-token-123456';
  const handler = createSuperAgentInternalHandler({ db, shelf, serviceToken: token, metrics: obs.metrics });
  const server = createServer(async (req, res) => {
    const path = req.url?.split('?', 1)[0] ?? '';
    if (!await handler(req, res, path)) {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const actor = {
    workspaceId: OWNER.workspaceId,
    userId: OWNER.appUserId,
    appUserId: OWNER.appUserId,
    workspaceMemberId: OWNER.workspaceMemberId,
    workspaceType: 'team' as const,
    effectiveWriteAccess: 'writable' as const,
  };

  const postInternal = (action: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${addr.port}/api/internal/design/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-token': token,
      },
      body: JSON.stringify({ actor, ...body }),
    });

  // internal_save
  assert.equal(
    (await postInternal('projects/save', { project: { id: projectId, title: 'Renamed' } })).status,
    200,
  );
  // internal_commit
  assert.equal(
    (await postInternal('projects/commit', {
      projectId,
      requestKey: 'sa-req-1',
      puts: [{ path: 'index.html', contentBase64: Buffer.from('<h1>sa</h1>').toString('base64') }],
    })).status,
    200,
  );
  // projects/versions/add (idempotent replay on existing revision 2)
  assert.equal(
    (await postInternal('projects/versions/add', {
      projectId,
      version: { id: 'v-sa-2', revision: '2', source: 'agent', label: 'v2', files: [] },
    })).status,
    200,
  );
  // projects/versions/add conflict (requireCurrent with older revision)
  assert.equal(
    (await postInternal('projects/versions/add', {
      projectId,
      requireCurrent: true,
      version: { id: 'v-stale', revision: '1', source: 'agent', files: [] },
    })).status,
    409,
  );
  // exports/save + exports/read
  assert.equal(
    (await postInternal('exports/save', {
      projectId,
      record: { exportId: 'exp-1', format: 'html', filename: 'out.html', mime: 'text/html' },
      dataBase64: Buffer.from('<h1>exported</h1>').toString('base64'),
    })).status,
    200,
  );
  assert.equal((await postInternal('exports/read', { exportId: 'exp-1' })).status, 200);

  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_project_save_total', {
      operation: 'internal_save',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_project_save_total', {
      operation: 'internal_commit',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'internal',
      outcome: 'idempotent_replay',
      failure_code: 'none',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_version_register_total', {
      source: 'internal',
      outcome: 'conflict',
      failure_code: 'revision_conflict',
      stability_module: 'work_load',
    }),
    1,
  );
  assert.equal(
    await metricValue(obs, 'opendesign_cloud_api_design_export_total', {
      format: 'internal',
      outcome: 'success',
      failure_code: 'none',
      stability_module: 'export_share',
    }),
    2,
  );
});

test('OPEND-8246: trusted synthetic requests are excluded from all Design backend counters', async t => {
  const { db, shelf, projectId } = await seedProject(t, 'proj-synthetic');
  const syntheticToken = 'synthetic-probe-secret-token-123456';
  const obs = createCloudObservability(
    { NODE_ENV: 'production', SYNTHETIC_PROBE_TOKEN: syntheticToken },
    { accessLogs: false },
  );
  const authorize = createMockAuthorizeDesign(OWNER);
  const app = createApp(
    'https://preview.example',
    { postgres: undefined, redis: undefined, storage: undefined },
    {
      db,
      shelf,
      bindAuthorize: () => authorize,
      appPublicOrigin: 'https://app.example',
    },
    undefined,
    obs,
  );
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.close(); app.closeAllConnections(); });
  const addr = app.address();
  assert(addr && typeof addr !== 'string');

  const res = await fetch(`http://127.0.0.1:${addr.port}/api/design/projects/${projectId}/export?format=html&workspaceId=${OWNER.workspaceId}`, {
    headers: {
      'x-od-synthetic': '1',
      'x-od-synthetic-token': syntheticToken,
    },
  });
  assert.equal(res.status, 200);

  const rendered = await obs.renderMetrics();
  assert.doesNotMatch(rendered.body, /opendesign_cloud_api_design_export_total\{/);
});
