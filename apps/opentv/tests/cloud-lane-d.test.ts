import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { Queue, Worker } from 'bullmq';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { cloudPrefix, workspaceHeader } from '../shared/cloud-contracts.ts';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { requireWorkspace, sessionCookie, type CloudEnv } from '../server/cloud/auth/session.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { adapt } from '../server/cloud/routes/adapt/index.ts';
import { execute, type Ticket } from '../server/cloud/routes/adapt/jobs.ts';
import { services, startQueue } from '../server/cloud/routes/adapt/worker.ts';
import { assets } from '../server/cloud/routes/assets/index.ts';
import { generation } from '../server/cloud/routes/generation/index.ts';
import { storage } from '../server/cloud/storage/index.ts';
import { planSteps } from '../server/cloud/workers/gen/plan.ts';
import { publish } from '../server/cloud/workers/media/db.ts';
import { orderedMigrations } from '../server/db/migrate.ts';

const env = {
  S3_BUCKET: 'lane-d-test', S3_REGION: 'us-east-1', S3_PRESIGN_GET_TTL_SEC: '1',
  APP_PUBLIC_ORIGIN: 'https://app.invalid', INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
  OIDC_CLIENT_ID: 'fixture', OIDC_CLIENT_SECRET: 'fixture', OIDC_ISSUER: 'https://auth.invalid',
  OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback', SESSION_SECRET: 'a'.repeat(32),
  AMR_API_INTERNAL_URL: 'https://amr.invalid', AMR_INTERNAL_TOKEN: 'synthetic',
};
const createStore = () => storage(env, { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
const studio = '/remake/adapt';
const api = amr(env, async url => Response.json({
  active: true, status: 'active', authUserId: 'auth', appUserId: 'user',
  workspace: { workspaceId: new URL(String(url)).searchParams.get('workspaceId'), workspaceMemberId: 'member',
    role: 'editor', lifecycleState: 'active', effectiveWriteAccess: 'writable' },
}));
function client(app: Hono<CloudEnv>) {
  return async (path: string, method = 'GET', data?: unknown, workspace = 'a', cookie = workspace) =>
    app.request(path.startsWith(cloudPrefix) ? path : cloudPrefix + path, {
      method, headers: { host: 'app.invalid', 'content-type': 'application/json',
        [workspaceHeader]: workspace, cookie: sessionCookie + '=' + cookie },
      body: JSON.stringify(data),
    });
}

test('cloud registry exposes both aliases, blocks unsafe links before dispatch and leaves all 17 old routes absent', async t => {
  const db = new Pool();
  const store = createStore();
  t.after(() => db.end());
  t.after(() => store.client.destroy());
  t.mock.method(db, 'query', async (sql: string) => {
    assert.match(sql, /FROM tv_auth_sessions/);
    return { rows: [{ auth_user_id: 'auth', app_user_id: 'user' }] };
  });
  const call = client(cloudApp(db, api, store, env));
  for (const prefix of ['/remake', '/adapt']) {
    assert.deepEqual(await (await call(prefix + '/capabilities')).json(),
      { ytDlp: false, directMp4Url: true, s3DirectUpload: true, asyncJobs: true });
    const { samples } = await (await call(prefix + '/samples')).json();
    for (const sample of samples) {
      for (const kind of ['cover','video']) {
        const response = await call(prefix + '/sample-media/' + sample.id + '/' + kind);
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('location'), sample[kind + 'Url']);
      }
    }
    assert.equal((await call(prefix + '/sample-media/unknown/video')).status, 404);
  }
  const old = ['GET /sessions', 'POST /sessions', 'GET /sessions/p', 'PATCH /sessions/p',
    'POST /sessions/p/roles/manual','PATCH /sessions/p/roles/r','POST /sessions/p/roles/merge',
    'DELETE /sessions/p/roles/r','POST /sessions/p/swap-actor','POST /sessions/p/rewrite-story',
    'PATCH /sessions/p/shots/0', ...['keyframes','audition','render-full','jobs/j/pause','jobs/j/resume','jobs/j/cancel']
      .map(s => 'POST /sessions/p/' + s)];
  assert.equal(old.length, 17);
  for (const route of old) {
    const [method, path] = route.split(' ');
    assert.equal((await call('/remake' + path, method)).status, 404, route);
  }
  for (const videoUrl of ['https://example.invalid/watch?v=file.mp4','http://127.0.0.1/file.MOV',
    'https://[::1]/a.webm','http://169.254.169.254/foo.mp4','https://user@8.8.8.8/video.mp4',
    'file:///video.mov','http://2130706433/a.mp4','http://10.2.3.4/a.mp4']) {
    const response = await call(studio + '/analyze', 'POST', { videoUrl });
    assert.equal(response.status, 422, videoUrl);
    assert.equal((await response.json()).code, 'EXTERNAL_SITE_UNSUPPORTED');
  }
  assert.equal((await call(studio + '/analyze','POST',{ storyText: 'a', sampleId: 'sample-neon-rain' })).status, 400);
});

function integrationPort({ env }: Pick<NodeJS.Process, 'env'>) {
  return { port: Number(env.OPENTV_LANE_D_PG_PORT), redisPort: Number(env.OPENTV_LANE_D_REDIS_PORT) };
}
const { port, redisPort } = integrationPort(process);
function signed(url: string) {
  const target = new URL(url);
  assert.ok(Number(target.searchParams.get('X-Amz-Expires')) >= 900);
  assert.ok(target.searchParams.get('X-Amz-Signature'));
  assert.match(target.pathname, /^\/ws\/a\//);
}

// Set OPENTV_LANE_D_PG_PORT=55432 for the disposable postgres:16 service.
test('Lane D PostgreSQL 16', { skip: !port, timeout: 60000 }, async t => {
  assert.ok(Number.isInteger(port) && port > 1024 && port < 65536);
  const schema = 'lane_d_' + randomBytes(10).toString('hex');
  const db = new Pool({ host: '127.0.0.1', port, database: 'opentv', user: 'postgres', password: 'local-test-only',
    options: '-c search_path=' + schema, connectionTimeoutMillis: 3000 });
  const store = createStore();
  const sql = async (query: string, values: string[] = []) => (await db.query(query, values)).rows;
  t.after(async () => {
    store.client.destroy();
    try { await sql('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await db.end(); }
  });
  assert.match((await sql('SELECT version()'))[0].version, /^PostgreSQL 16\./);
  await sql('CREATE SCHEMA ' + schema);
  const migrations = new URL('../server/db/migrations/', import.meta.url);
  for (const file of orderedMigrations(await readdir(migrations))) await sql(await readFile(new URL(file, migrations), 'utf8'));
  for (const ws of ['a','b']) {
    await sql("INSERT INTO tv_auth_sessions VALUES ($1,'auth','user',$2,now()+interval '1 hour')", [digest(ws), ws]);
  }
  const app = new Hono<CloudEnv>();
  app.use(cloudPrefix + '/*', requireWorkspace(db, api));
  app.route(cloudPrefix + '/assets', assets(db, store));
  app.route(cloudPrefix + '/generation', generation(db));
  const queue = new Map<string, Ticket>();
  let unavailable = false;
  const routes = adapt(db, async ticket => {
    if (unavailable) throw new Error('offline');
    queue.set(ticket.jobId, ticket);
  });
  for (const alias of ['/remake','/adapt']) app.route(cloudPrefix + alias, routes);
  const call = client(app);
  async function json(path: string, method = 'GET', input?: unknown, expected = 200, workspace = 'a') {
    const response = await call(path, method, input, workspace);
    assert.equal(response.status, expected, method + ' ' + path + ' returned ' + response.status);
    return response.json();
  }
  const video = digest('video');
  const photo = digest('photo');
  const ref = (blobSha256: string, contentType = 'image/jpeg') => ({ blobSha256, contentType, sizeBytes: 16 });
  const sampleDraft = { adaptedTitle: 'Rain', shots: [{ index: 1, title: 'Run' }, { index: 2, title: 'Hide' }] };
  let modelResult: object;
  const media = async (ticket: Ticket) => {
    const { workspaceId, jobId, ref: input } = ticket;
    assert.ok(input?.videoUrl || input?.sha === video);
    const outputs = { source: ref(input.sha ?? digest(input.videoUrl!), 'video/mp4'), 'contact.jpg': ref(photo) };
    await publish(db, workspaceId, outputs, undefined, 'media-' + jobId);
    return outputs;
  };
  const request: typeof fetch = async (url, options) => {
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-internal-token'), 'synthetic');
    assert.equal(options?.redirect, 'error');
    if (String(url).includes('/identity/')) return Response.json({ active: true, status: 'active',
      authUserId: 'auth', appUserId: 'user', workspace: { workspaceId: 'a', workspaceMemberId: 'member',
        role: 'editor', lifecycleState: 'active', effectiveWriteAccess: 'writable' } });
    assert.equal(headers.get('x-workspace-team-id'), 'a');
    assert.equal(headers.get('x-workspace-member-id'), 'member');
    assert.ok(queue.has(headers.get('Idempotency-Key')!));
    const content = JSON.parse(String(options?.body)).messages[1].content;
    if (content[1]) signed(content[1].image_url.url);
    return Response.json({ choices: [{ message: { content: JSON.stringify(modelResult) } }] });
  };
  const handlers = services(db, env, media, request);
  handlers.cast = async () => ref(digest('generated'));
  async function job(path: string, input: object, kind: Ticket['kind'], result: object = { suggestions: [] }) {
    const receipt = await json(path, 'POST', input, 202);
    const ticket = queue.get(receipt.jobId)!;
    assert.equal(ticket.kind, kind);
    assert.equal(receipt.kind, kind);
    assert.equal((await call(receipt.statusUrl, 'GET', undefined, 'b')).status, 404);
    const status = await json(receipt.statusUrl);
    assert.equal(status.status, 'queued');
    assert.equal(status.nodeId, kind);
    const [row] = await sql('SELECT * FROM tv_jobs WHERE workspace_id=$1 AND job_id=$2', ['a', ticket.jobId]);
    assert.equal(row.amr_workspace_member_id, 'member');
    assert.equal(row.amr_workspace_role, 'editor');
    modelResult = result;
    await execute(db, ticket, handlers);
    assert.equal((await json(receipt.statusUrl)).status, 'succeeded');
    return receipt;
  }

  await t.test('zero-project multipart upload, analysis, all six jobs, draft revision, duplication and canvas', async () => {
    t.mock.method(store, 'begin', async () => 'multipart');
    t.mock.method(store, 'exists', async () => true);
    t.mock.method(store, 'hash', async () => video);
    const sizeBytes = 25 * 1024 ** 2;
    t.mock.method(store.client, 'send', async () => ({ ContentLength: sizeBytes }));
    const init = await json('/assets/uploads/init', 'POST', { sizeBytes }, 201);
    assert.equal(init.parts.length, 3);
    for (const part of init.parts) signed(part.putUrl);
    const parts = [1,2,3].map(partNumber => ({ partNumber, etag: '0'.repeat(32) }));
    const input = await json('/assets/uploads/' + init.uploadId + '/commit', 'POST', { parts });
    assert.deepEqual(input, { blobSha256: video });
    assert.deepEqual(await sql('SELECT * FROM tv_projects'), []);
    const { analysisId, runId } = await job(studio + '/analyze', input, 'adapt_analyze');
    const scope = { analysisId, runId };
    const path = studio + '/' + analysisId;
    assert.equal((await sql('SELECT project_id FROM tv_adapt_runs WHERE run_id=$1', [runId]))[0].project_id, null);
    assert.equal((await json(path)).activeRunId, runId);
    assert.equal((await json(studio + '/lookup', 'POST', { fileHash: video })).match.analysisId, analysisId);
    signed((await call(path + '/media/contact.jpg')).headers.get('location')!);
    assert.equal((await call(path + '/media/constructor')).status, 404);
    const { photoUrl, libraryItemId } = await json(path + '/upload-cast','POST',{ blobSha256: photo },201);
    signed((await call(photoUrl)).headers.get('location')!);
    const generated = await job('/remake/cast/generate', { description: 'Detective' }, 'adapt_cast_generate');
    const { items } = await json('/remake/library');
    assert.equal(items.length, 2);
    assert.ok(items.find((item: { id: string }) => item.id === generated.itemId));
    for (const item of items) signed((await call(item.imageUrl)).headers.get('location')!);
    await job(path + '/regenerate-suggestions', {}, 'adapt_regenerate_suggestions', { suggestions: [{ title: 'Rain' }] });
    assert.equal((await json(path)).analysis.suggestions[0].title, 'Rain');
    await job(studio + '/draft-script', scope, 'adapt_draft_script', sampleDraft);
    await job(studio + '/replan', { ...scope, draft: (await json(path)).draft }, 'adapt_replan', sampleDraft);
    await job(studio + '/revise-shot', { ...scope, index: 1 }, 'adapt_revise_shot', { title: 'Escape' });
    const draft = (await json(path)).draft;
    assert.equal(draft.shots[0].title, 'Escape');
    assert.equal(draft.shots[1].title, 'Hide');
    const saved = await json(path + '/draft', 'PATCH', { ...draft, characters: [{ libraryItemId, photoUrl }] });
    assert.equal(saved.draft.revision, draft.revision + 1);
    await json(path + '/draft','PATCH',draft,409);
    const duplicate = await json(path + '/runs/' + runId + '/duplicate','POST',{},201);
    assert.notEqual(duplicate.runId, runId);
    assert.equal(duplicate.draft.runId, duplicate.runId);
    const { workflow } = await json(studio + '/build-workflow','POST',{ ...scope, videoModel: 'model' },201);
    const [canvas] = await sql(`SELECT graph FROM tv_canvases JOIN tv_adapt_runs USING(workspace_id,project_id)
      WHERE workspace_id='a' AND project_id=$1 AND canvas_id=$2 AND run_id=$3`, [workflow.projectId, workflow.canvasId, runId]);
    assert.equal(planSteps(canvas.graph).length, 2);
    const assets = await sql("SELECT blob_sha256 FROM tv_project_assets WHERE workspace_id='a' AND project_id=$1", [workflow.projectId]);
    assert.deepEqual(assets.map(a => a.blob_sha256).sort(), [video, photo].sort());
    assert.equal((await json(path + '?runId=' + duplicate.runId)).projectId, null);
    assert.equal((await json(studio + '/build-workflow','POST',scope)).workflow.projectId, workflow.projectId);
  });

  await t.test('story, sample, direct URL, concurrent deduplication and workspace isolation', async () => {
    const story = { storyText: 'An unexpected phone call' };
    const responses = await Promise.all([call('/adapt/analyze','POST',story),call(studio + '/analyze','POST',story)]);
    assert.deepEqual(responses.map(r => r.status).sort(), [202,202]);
    const { analysisId, runId, jobId } = await responses[0].json();
    assert.equal((await responses[1].json()).jobId, jobId);
    const [row] = await sql('SELECT * FROM tv_adapt_sources WHERE source_id=$1', [analysisId]);
    assert.equal(row.blob_sha256, null);
    assert.equal(row.source_kind, 'story_text');
    assert.equal(JSON.parse(row.source_text).storyText, story.storyText);
    modelResult = { suggestions: [] };
    await execute(db, queue.get(jobId)!, handlers);
    assert.equal((await json(studio + '/analyze','POST',story)).reused, true);
    for (const input of [{ sampleId: 'sample-neon-rain' }, { videoUrl: 'https://8.8.8.8/media.MP4?x=1' }]) {
      const result = await job(studio + '/analyze',input,'adapt_analyze');
      const [source] = await sql('SELECT * FROM tv_adapt_sources WHERE source_id=$1', [result.analysisId]);
      assert.equal(source.source_kind, input.videoUrl ? 'direct_url' : 'sample');
      assert.ok(source.blob_sha256);
    }
    assert.equal((await json(studio + '/sessions')).sessions.length, 4);
    assert.equal((await call('/remake/library','GET',undefined,'b','a')).status, 403);
    assert.deepEqual((await json('/remake/library','GET',undefined,200,'b')).items, []);
    assert.equal((await call('/remake/library?workspaceId=a','GET',undefined,'b')).status, 403);
    assert.deepEqual((await json(studio + '/sessions','GET',undefined,200,'b')).sessions, []);
    const scope = { analysisId, runId };
    const path = studio + '/' + analysisId;
    const item = (await json('/remake/library')).items[0];
    for (const [url, method, data] of [
      [item.imageUrl,'GET'],[studio + '/lookup','POST',story],[studio + '/lookup','POST',{ sourceKey: row.source_key }],
      [path,'GET'],[path + '/draft','PATCH',scope],[path + '/runs/' + runId + '/duplicate','POST',{}],
      [path + '/upload-cast','POST',{ blobSha256: photo }],[path + '/regenerate-suggestions','POST',{}],
      [studio + '/analyze','POST',{ blobSha256: video }],[studio + '/build-workflow','POST',scope],
      [studio + '/draft-script','POST',scope],[studio + '/replan','POST',scope],[studio + '/revise-shot','POST',{ ...scope,index:1 }],
    ] as const) assert.equal((await call(url,method,data,'b')).status, 404, url);
    assert.equal((await call(path + '?runId=other')).status, 404);
    assert.equal((await call(path + '/upload-cast','POST',{ blobSha256: digest('absent') })).status, 404);
    assert.equal((await call(studio + '/analyze','POST',story,'b')).status, 202);
    assert.equal((await sql('SELECT * FROM tv_adapt_sources WHERE source_key=$1',[row.source_key])).length, 2);
  });

  await t.test('a late revision cannot overwrite a saved draft and a cancelled job never dispatches', async () => {
    const { analysisId, runId } = await job(studio + '/analyze',{ storyText: 'New story' },'adapt_analyze');
    const scope = { analysisId, runId };
    const path = studio + '/' + analysisId;
    const pending = await json(studio + '/draft-script','POST',scope,202);
    await json(path + '/draft','PATCH',{ ...scope, ...sampleDraft });
    modelResult = { ...sampleDraft, adaptedTitle: 'Outdated' };
    await assert.rejects(execute(db, queue.get(pending.jobId)!, handlers), /Draft changed/);
    assert.equal((await json(pending.statusUrl)).status, 'failed');
    assert.equal((await json(path)).draft.adaptedTitle, sampleDraft.adaptedTitle);
    const cancelled = await json(studio + '/analyze','POST',{ storyText: 'Cancel me' },202);
    await sql("UPDATE tv_jobs SET status='cancelled' WHERE workspace_id='a' AND job_id=$1", [cancelled.jobId]);
    await execute(db, queue.get(cancelled.jobId)!, handlers);
    assert.equal((await json(studio + '/' + cancelled.analysisId)).status, 'cancelled');
  });

  await t.test('Redis 7 delivers an Adapt job through BullMQ and the Lane C media queue', { skip: !redisPort }, async () => {
    assert.ok(Number.isInteger(redisPort) && redisPort > 1024 && redisPort < 65536);
    const url = 'redis://127.0.0.1:' + redisPort + '/13';
    const options = { connection: { url }, prefix: schema };
    const bus = startQueue(db, { ...env, REDIS_URL: url }, request, schema);
    const worker = new Worker('tv-worker-media', async task => {
      const { workspaceId, sourceId, kind, videoUrl } = task.data;
      assert.equal(kind, 'adapt_analyze');
      assert.equal(workspaceId, 'a');
      assert.equal(sourceId, 'media-' + task.id);
      assert.equal(videoUrl, 'https://8.8.8.8/movie.mov');
      const outputs = await media(queue.get(task.id!)!);
      return { workspaceId, sourceId, outputs };
    }, options);
    try {
      const version = await (await worker.getBackend().client).info();
      assert.match(version, /redis_version:7\./);
      const receipt = await json(studio + '/analyze', 'POST', { videoUrl: 'https://8.8.8.8/movie.mov' }, 202);
      const signal = AbortSignal.timeout(10000);
      const completed = once(bus.worker, 'completed', { signal });
      modelResult = { suggestions: [] };
      await bus.enqueue(queue.get(receipt.jobId)!);
      await completed;
      assert.equal((await json(receipt.statusUrl)).status, 'succeeded');
      assert.equal((await json(studio + '/' + receipt.analysisId)).analysis.modelUsed, 'google/gemini-3.8-flash');
    } finally {
      await Promise.all([worker.close(), bus.close()]);
      for (const name of ['tv-worker-gen-adapt','tv-worker-media']) {
        const scoped = new Queue(name, options);
        try { await scoped.obliterate(); } finally { await scoped.close(); }
      }
    }
  });

  await t.test('revocation prevents generation and queue failures never report acceptance', async () => {
    const receipt = await json(studio + '/analyze','POST',{ storyText: 'revoked' },202);
    await sql("UPDATE tv_auth_sessions SET revoked_at=now() WHERE workspace_id='a'");
    await assert.rejects(execute(db, queue.get(receipt.jobId)!, handlers), /Access revoked/);
    assert.equal((await sql('SELECT status FROM tv_jobs WHERE job_id=$1',[receipt.jobId]))[0].status,'failed');
    unavailable = true;
    await json(studio + '/analyze','POST',{ storyText: 'offline' },503,'b');
    assert.equal((await sql("SELECT * FROM tv_jobs WHERE workspace_id='b' AND status='failed'")).length,1);
  });
});
