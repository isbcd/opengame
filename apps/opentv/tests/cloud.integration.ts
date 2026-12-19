// Run explicitly against a fresh deploy/docker-compose.test.yml stack. Never use ambient credentials.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { CreateBucketCommand } from '@aws-sdk/client-s3';
import { serve } from '@hono/node-server';
import { Client, Pool } from 'pg';
import { Queue } from 'bullmq';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie } from '../server/cloud/auth/session.ts';
import { readCanvas, reserveRetake } from '../server/cloud/db/index.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { blobKey, storage } from '../server/cloud/storage/index.ts';
import { inspectDue, submitVideo } from '../server/cloud/workers/gen/orders.ts';
import { migrate } from '../server/db/migrate.ts';
import { cloudPrefix, workspaceHeader } from '../shared/cloud-contracts.ts';

const connectionString = 'postgres://postgres:local-test-only@127.0.0.1:55432/opentv';
const env = {
  S3_BUCKET: 'test-cloud', S3_REGION: 'us-east-1', S3_PRESIGN_GET_TTL_SEC: '60',
  OIDC_CLIENT_ID: 'fixture', OIDC_CLIENT_SECRET: 'fixture', OIDC_ISSUER: 'https://auth.invalid',
  OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback', SESSION_SECRET: 'a'.repeat(32),
  APP_PUBLIC_ORIGIN: 'https://app.invalid', INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
  AMR_API_INTERNAL_URL: 'http://vela-api', AMR_INTERNAL_TOKEN: 'synthetic',
};
const actor = { workspaceId: 'ws', memberId: 'member', role: 'editor', appUserId: 'user', writable: true };

test('PG16, Redis, MinIO and cloud HTTP gates', async t => {
  const client = new Client({ connectionString });
  await client.connect();
  t.after(() => client.end());
  const { rows: [version] } = await client.query('SELECT current_database() AS db, version() AS version');
  assert.equal(version.db, 'opentv');
  assert.match(version.version, /^PostgreSQL 16\./);

  // Verify 0008 upgrades a POPULATED pre-0008 database cleanly (and is idempotent on rerun).
  await client.query('CREATE SCHEMA IF NOT EXISTS migration_history');
  await client.query('CREATE TABLE IF NOT EXISTS migration_history.applied (version text PRIMARY KEY)');
  for (const file of [
    '0001_core.sql', '0002_assets.sql', '0003_jobs.sql', '0004_video_orders.sql',
    '0005_credentials_quotes.sql', '0006_adapt.sql', '0007_interactive.sql',
  ]) {
    await client.query(await readFile(new URL('../server/db/migrations/' + file, import.meta.url), 'utf8'));
    await client.query('INSERT INTO migration_history.applied VALUES ($1) ON CONFLICT DO NOTHING', [file]);
  }
  await client.query(`
    INSERT INTO tv_projects VALUES ('ws-legacy','p-leg','m-leg','legacy');
    INSERT INTO tv_canvases(workspace_id, project_id, canvas_id) VALUES ('ws-legacy','p-leg','c-leg');
    INSERT INTO tv_dag_runs(workspace_id, project_id, canvas_id, run_id, revision) VALUES ('ws-legacy','p-leg','c-leg','r-leg',1);
    INSERT INTO tv_jobs VALUES ('ws-legacy','j-leg','r-leg','n-leg','m-leg','editor','submitting');
    INSERT INTO tv_video_orders(workspace_id, job_id, order_seq, idempotency_key, request_body_sha256, status)
      VALUES ('ws-legacy','j-leg',1,'legacy-key','${digest('legacy')}','succeeded');
  `);

  const first = await migrate(client);
  const second = await migrate(client);
  assert.deepEqual(first, ['0008_foundation_alignment.sql']);
  assert.equal(second.length, 0);
  const { rows: [backfilled] } = await client.query(
    "SELECT project_id, canvas_id, node_id FROM tv_video_orders WHERE workspace_id = 'ws-legacy' AND job_id = 'j-leg'");
  assert.deepEqual(backfilled, { project_id: 'p-leg', canvas_id: 'c-leg', node_id: 'n-leg' });

  const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  assert.equal(tables.length, 17);
  t.diagnostic([version.db, version.version.split(' on ')[0], 'migrations 7+0008/0', tables.length + ' tables'].join(', '));
  const db = new Pool({ connectionString });
  t.after(() => db.end());
  const queue = new Queue('tv-worker-gen', { connection: { url: 'redis://127.0.0.1:56379' } });
  t.after(() => queue.close());
  assert.equal(await queue.getWaitingCount(), 0);

  await db.query(`
    INSERT INTO tv_projects VALUES ('ws','p','member','test');
    INSERT INTO tv_canvases(workspace_id, project_id, canvas_id, revision) VALUES ('ws','p','c',9007199254740993);
    UPDATE tv_canvases SET node_positions = '{"x":1}';
    INSERT INTO tv_quote_confirmations(workspace_id, quote_id, project_id, member_id, baseline_cost, expires_at)
      VALUES ('ws','q','p','member',104,now() + interval '1 hour');
    INSERT INTO tv_dag_runs(workspace_id, project_id, canvas_id, run_id, revision) VALUES ('ws','p','c','r',1);
    INSERT INTO tv_jobs VALUES ('ws','j','r','n','member','editor','submitting');
    INSERT INTO tv_upload_sessions VALUES ('ws','up',NULL,'member',50000000,NULL,'test',now() + interval '1 hour');
  `);
  assert.equal((await readCanvas(db, 'ws','p','c')).revision, '9007199254740993');
  await db.query(`UPDATE tv_canvases SET graph = '{"nodes":[]}'`);
  assert.equal((await readCanvas(db, 'ws','p','c')).revision, '9007199254740994');
  const reservations = await Promise.all(Array.from({ length: 8 }, () => reserveRetake(db, actor, 'p','q', 10n)));
  assert.equal(reservations.filter(Boolean).length, 2);
  await assert.rejects(db.query("INSERT INTO tv_project_assets VALUES ('ws','p','empty',NULL,NULL)"), { code: '23514' });
  await assert.rejects(db.query("INSERT INTO tv_adapt_runs VALUES ('other','r','src','p')"), { code: '23503' });

  let submissions = 0;
  const body = '{"model":"fixture"}';
  const upstream = amr(env, async (url, init) => {
    const request = new Request(url, init);
    if (request.url.includes('/identity/')) return Response.json({
      authUserId: 'auth', appUserId: 'user', status: 'active', active: true,
      workspace: { workspaceId: 'ws', workspaceMemberId: 'member', role: 'editor',
        lifecycleState: 'active', effectiveWriteAccess: 'writable' },
    });
    if (request.method === 'POST') {
      submissions++;
      return new Response(null, { status: 503 });
    }
    assert.equal(new URL(request.url).searchParams.get('fingerprint'), digest(body));
    return Response.json({ task_id: 'task', status: 'queued' });
  });
  await Promise.all(['1','2'].map(orderSeq => submitVideo(db, upstream, { workspaceId: 'ws', jobId: 'j', orderSeq, body })));
  assert.equal(submissions, 1);
  await db.query('UPDATE tv_video_orders SET inspect_at = now()');
  assert.deepEqual((await Promise.all([inspectDue(db, upstream), inspectDue(db, upstream)])).sort(), [0, 1]);
  assert.equal((await db.query("SELECT task_id FROM tv_video_orders WHERE workspace_id = 'ws' AND job_id = 'j'")).rows[0].task_id, 'task');
  await db.query("INSERT INTO tv_jobs VALUES ('ws','denied','r','n-denied','member','editor','queued')");
  const denied = amr(env, async () => new Response(null, { status: 403 }));
  await submitVideo(db, denied, { workspaceId: 'ws', jobId: 'denied', orderSeq: '1', body });
  assert.equal((await db.query("SELECT status FROM tv_jobs WHERE job_id = 'denied'")).rows[0].status, 'failed');

  // Node+input dedup across TWO DIFFERENT job_ids (only 1 upstream submit), plus user_confirmed_regenerate exception.
  let dedupSubmits = 0;
  const dedupBody = '{"model":"paid","shot":"s1"}';
  const dedupAmr = amr(env, async (url, init) => {
    const req = new Request(url, init);
    if (req.url.includes('/identity/')) return Response.json({
      authUserId: 'auth', appUserId: 'user', status: 'active', active: true,
      workspace: { workspaceId: 'ws', workspaceMemberId: 'member', role: 'editor',
        lifecycleState: 'active', effectiveWriteAccess: 'writable' },
    });
    dedupSubmits++;
    return Response.json({ task_id: 'task-' + dedupSubmits, status: 'queued' });
  });
  await db.query(`
    INSERT INTO tv_jobs VALUES
      ('ws','j-dup-1','r','node-dup','member','editor','queued'),
      ('ws','j-dup-2','r','node-dup','member','editor','queued'),
      ('ws','j-regen','r','node-dup','member','editor','queued')
  `);
  await Promise.all([
    submitVideo(db, dedupAmr, { workspaceId: 'ws', jobId: 'j-dup-1', orderSeq: '1', body: dedupBody }),
    submitVideo(db, dedupAmr, { workspaceId: 'ws', jobId: 'j-dup-2', orderSeq: '1', body: dedupBody }),
  ]);
  assert.equal(dedupSubmits, 1);
  const regenOutcome = await submitVideo(db, dedupAmr, {
    workspaceId: 'ws', jobId: 'j-regen', orderSeq: '1', body: dedupBody, retryReason: 'user_confirmed_regenerate',
  });
  assert.equal(regenOutcome.submitted, true);
  assert.equal(dedupSubmits, 2);

  // Explicit 429 releases submitting order & keeps job queued with parsed Retry-After.
  await db.query("INSERT INTO tv_jobs VALUES ('ws','j-429','r','node-429','member','editor','queued')");
  const rateLimited = amr(env, async () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } }));
  const rlOutcome = await submitVideo(db, rateLimited, { workspaceId: 'ws', jobId: 'j-429', orderSeq: '1', body: '{"n":"429"}' });
  assert.equal(rlOutcome.submitted, false);
  assert.equal(rlOutcome.retryAfterSec, 45);
  assert.equal((await db.query("SELECT status FROM tv_jobs WHERE job_id = 'j-429'")).rows[0].status, 'queued');
  assert.equal((await db.query("SELECT status FROM tv_video_orders WHERE job_id = 'j-429'")).rows[0].status, 'failed');

  // Quote confirmation + live membership pre-dispatch check (mutated body or revoked member blocks upstream POST).
  const quotedBody = '{"model":"paid","quoted":true}';
  await db.query(`
    INSERT INTO tv_quote_confirmations(workspace_id, quote_id, project_id, member_id, baseline_cost, expires_at,
      batch_id, input_fingerprint, execution_id, auth_user_id)
    VALUES ('ws','q-bound','p','member',100,now() + interval '1 hour','b1',$1,'exec-1','auth')
  `, [digest(quotedBody)]);
  await db.query(`
    INSERT INTO tv_jobs VALUES
      ('ws','j-q-mismatch','r','node-q1','member','editor','queued'),
      ('ws','j-q-revoked','r','node-q2','member','editor','queued'),
      ('ws','j-q-ok','r','node-q3','member','editor','queued')
  `);
  let quoteSubmits = 0;
  let memberActive = true;
  const quoteAmr = amr(env, async (url, init) => {
    const req = new Request(url, init);
    if (req.url.includes('/identity/')) {
      return memberActive
        ? Response.json({
            authUserId: 'auth', appUserId: 'user', status: 'active', active: true,
            workspace: { workspaceId: 'ws', workspaceMemberId: 'member', role: 'editor',
              lifecycleState: 'active', effectiveWriteAccess: 'writable' },
          })
        : new Response(null, { status: 404 });
    }
    quoteSubmits++;
    return Response.json({ task_id: 'q-task', status: 'queued' });
  });
  const badBody = await submitVideo(db, quoteAmr, {
    workspaceId: 'ws', jobId: 'j-q-mismatch', orderSeq: '1', body: '{"model":"mutated"}',
    quoteId: 'q-bound', executionId: 'exec-1', authUserId: 'auth',
  });
  assert.equal(badBody.rejected, 'quote_invalid');
  memberActive = false;
  const revoked = await submitVideo(db, quoteAmr, {
    workspaceId: 'ws', jobId: 'j-q-revoked', orderSeq: '1', body: quotedBody,
    quoteId: 'q-bound', executionId: 'exec-1', authUserId: 'auth',
  });
  assert.equal(revoked.rejected, 'membership_revoked');
  assert.equal(quoteSubmits, 0);
  memberActive = true;
  const okQuote = await submitVideo(db, quoteAmr, {
    workspaceId: 'ws', jobId: 'j-q-ok', orderSeq: '1', body: quotedBody,
    quoteId: 'q-bound', executionId: 'exec-1', authUserId: 'auth',
  });
  assert.equal(okQuote.submitted, true);
  assert.equal(quoteSubmits, 1);

  // Multi-canvas tv_mcp_receipt: two canvases in the same project both writing revision 1 -> 2 must not collide.
  await db.query(`
    INSERT INTO tv_mcp_requests(workspace_id, project_id, canvas_id, operation_kind, request_key, request_id,
      credential_id, credential_revision, auth_user_id, app_user_id, workspace_member_id,
      expected_revision, payload_sha256, state, expires_at, receipt_revision)
    VALUES
      ('ws','p','c1','canvas_write','mcp-v1-${digest('req-c1')}','req-c1','cred',1,'auth','user','member',1,'${digest('p1')}','completed',now() + interval '1 hour',2),
      ('ws','p','c2','canvas_write','mcp-v1-${digest('req-c2')}','req-c2','cred',1,'auth','user','member',1,'${digest('p2')}','completed',now() + interval '1 hour',2)
  `);

  // AdaptStudio zero-project run and story-text source without pre-existing blob.
  await db.query(`
    INSERT INTO tv_adapt_sources(workspace_id, source_id, blob_sha256, source_kind, source_text)
    VALUES ('ws','src-text',NULL,'story_text','A short drama premise');
    INSERT INTO tv_adapt_runs(workspace_id, run_id, source_id, project_id, status)
    VALUES ('ws','run-zero-proj','src-text',NULL,'queued');
  `);

  t.diagnostic('8 concurrent reservations, 2 accepted. 2 submissions, 1 order. 2 inspectors, 1 receipt.');

  const store = storage(env, { endpoint: 'http://127.0.0.1:59000', forcePathStyle: true,
    credentials: { accessKeyId: 'localtest', secretAccessKey: 'local-test-only' } });
  t.after(() => store.client.destroy());
  await store.client.send(new CreateBucketCommand({ Bucket: env.S3_BUCKET }));
  const bytes = randomBytes(6 * 1024 * 1024);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const key = blobKey('ws', sha);
  const id = await store.begin(key);
  const parts = [];
  for (const [index, chunk] of [bytes.subarray(0, 5242880), bytes.subarray(5242880)].entries()) {
    const PartNumber = index + 1;
    const put = await fetch(await store.signPart(key, id, PartNumber), { method: 'PUT', body: chunk });
    assert.equal(put.status, 200);
    const ETag = put.headers.get('etag');
    assert.ok(ETag);
    parts.push({ PartNumber, ETag });
  }
  await store.complete(key, id, parts);
  assert.equal(await store.hash(key), sha);
  await db.query('INSERT INTO tv_workspace_blobs VALUES ($1,$2,$3,$4)', ['ws',sha,key,bytes.length]);
  await db.query("INSERT INTO tv_project_assets VALUES ('ws','p','a',$1,NULL)", [sha]);
  assert.equal((await db.query('SELECT ref_count FROM tv_workspace_blobs')).rows[0].ref_count, '1');
  await db.query("INSERT INTO tv_auth_sessions VALUES ($1,'auth','user','ws',now() + interval '1 hour')", [digest('test')]);
  const app = cloudApp(db, upstream, store, env);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => { server.close(); });
  const address = await new Promise<number>(resolve => server.on('listening', () => {
    const info = server.address();
    if (info && typeof info !== 'string') resolve(info.port);
  }));
  const base = 'http://127.0.0.1:' + address + cloudPrefix;
  const cookie = sessionCookie + '=test';
  const headers = { cookie, [workspaceHeader]: 'ws' };
  const url = base + '/assets/p/a';
  assert.equal((await fetch(url, { headers: { cookie } })).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, [workspaceHeader]: 'other' } })).status, 403);
  for (const [path, status] of [[url, 200], [url + 'missing', 404]] as const) {
    const head = await fetch(path, { method: 'HEAD', headers, redirect: 'manual' });
    assert.equal(head.status, status);
    assert.equal(head.headers.get('location'), null);
  }
  await db.query(`INSERT INTO tv_mcp_credentials(credential_id, token_sha256, auth_user_id, app_user_id,
    workspace_id, workspace_member_id, project_id, can_write)
    VALUES ('cred',$1,'auth','user','ws','member','p',false)`, [digest('pat')]);
  const invoke = () => fetch(base + '/mcp', {
    method: 'POST',
    headers: { [workspaceHeader]: 'ws', 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', Authorization: 'Bearer pat' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'project_scope' } }),
  });
  const rpc = await invoke();
  assert.equal(rpc.status, 200);
  assert.deepEqual(JSON.parse((await rpc.json()).result.content[0].text), { projectId: 'p', canWrite: false });
  await db.query('UPDATE tv_mcp_credentials SET can_write = true');
  assert.equal((await invoke()).status, 403);

  await db.query("INSERT INTO tv_interactive_stories VALUES ('ws','p','story')");
  const release = await fetch(base + '/interactive/story/releases', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(release.status, 201);
  const link = new URL((await release.json()).url);
  assert.equal(link.origin, env.INTERACTIVE_PREVIEW_PUBLIC_ORIGIN);
  assert.equal((await app.request(link.href, { headers: { host: link.host, cookie } })).status, 404);
  const publicView = await app.request(link.href, { headers: { host: link.host } });
  assert.equal(publicView.status, 200);
  assert.equal(publicView.headers.has('set-cookie'), false);
  t.diagnostic('Streamable MCP 200, revoked 403. Preview without cookie 200, with cookie 404.');

  const redirect = await fetch(url, { headers, redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal((await fetch(base + '/3d/sculta/health', { headers })).status, 200);
  assert.equal((await fetch(base + '/pilot/status', { headers })).status, 200);
  assert.equal((await fetch(base + '/quotes/q', { headers })).status, 200);
  await db.query("INSERT INTO tv_projects VALUES ('ws','adapt-studio','member','AdaptStudio') ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO tv_project_assets VALUES ('ws','adapt-studio','frame-1',$1,NULL)", [sha]);
  const projList = await (await fetch(base + '/projects', { headers })).json();
  assert.equal(projList.projects.some((p: { id: string }) => p.id === 'adapt-studio'), false);
  assert.equal((await fetch(base + '/projects/adapt-studio', { headers })).status, 404);
  assert.equal((await fetch(base + '/projects/adapt-studio', { method: 'DELETE', headers })).status, 404);
  const assetList = await (await fetch(base + '/assets', { headers })).json();
  assert.equal(assetList.assets.some((a: { projectId: string }) => a.projectId === 'adapt-studio'), false);
  assert.equal((await fetch(base + '/assets/adapt-studio/frame-1', { headers })).status, 404);
  const signed = new URL(redirect.headers.get('location')!);
  const ttl = Number(signed.searchParams.get('X-Amz-Expires'));
  assert.ok(ttl >= 900);
  const download = await fetch(signed);
  assert.equal(download.status, 200);
  assert.ok(bytes.equals(Buffer.from(await download.arrayBuffer())));
  t.diagnostic('workspace missing/wrong 403/403, HEAD 200/404, PUT 2 parts, GET ' + bytes.length + ' bytes, TTL ' + ttl + 's, SHA256 ' + sha);
});
