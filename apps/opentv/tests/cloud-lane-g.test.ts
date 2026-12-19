// Use a disposable postgres:16-alpine container with POSTGRES_DB=opentv,
// POSTGRES_PASSWORD=local-test-only and a loopback-only published port.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { browserTestConfig, launchBrowser } from './helpers/browser.ts';
import type { Queue } from 'bullmq';
import { Hono } from 'hono';
import JSZip from 'jszip';
import { Pool } from 'pg';
import { cloudPrefix, workspaceHeader } from '../shared/cloud-contracts.ts';
import type { InteractiveStoryDocument as Story } from '../shared/interactive-types.ts';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie, requireWorkspace, type CloudEnv } from '../server/cloud/auth/session.ts';
import { fingerprint } from '../server/cloud/pilot/quotes.ts';
import { jobs } from '../server/cloud/routes/interactive/jobs.ts';
import type { Transport } from '../server/cloud/workers/gen/queue.ts';
import type { Plan } from '../server/cloud/workers/gen/plan.ts';
import type { MediaJob } from '../server/cloud/workers/media/jobs.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { storage } from '../server/cloud/storage/index.ts';
import { orderedMigrations } from '../server/db/migrate.ts';

const config = {
  AMR_API_INTERNAL_URL: 'https://amr.invalid', AMR_INTERNAL_TOKEN: randomUUID(),
  APP_PUBLIC_ORIGIN: 'https://app.invalid', INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
  OIDC_CLIENT_ID: 'fixture', OIDC_CLIENT_SECRET: 'fixture', OIDC_ISSUER: 'https://auth.invalid',
  OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback', SESSION_SECRET: randomUUID(),
};
const previewHost = 'preview.invalid';
const fixture = () => storage({ S3_REGION: 'us-east-1', S3_BUCKET: 'fixture', S3_PRESIGN_GET_TTL_SEC: '60' },
  { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });

function secure(response: Response, status = 200) {
  assert.equal(response.status, status);
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('cache-control')!, /no-store/);
  assert.match(response.headers.get('content-security-policy')!, /default-src 'none'; sandbox/);
}

test('all preview paths fail closed before SQL on credentials and malformed IDs', async t => {
  const db = new Pool();
  const store = fixture();
  t.after(() => db.end());
  t.after(() => store.client.destroy());
  const app = cloudApp(db, amr(config), store, config);
  const query = t.mock.method(db, 'query', async () => { throw new Error('Unexpected SQL'); });
  for (const suffix of ['', '/index.html', '/story.json', '/assets/0']) {
    for (const key of ['cookie', 'authorization']) {
      for (const value of ['', 'present']) {
        const headers = { host: previewHost, [key]: value };
        secure(await app.request('/r/' + randomUUID() + suffix, { headers }), 404);
      }
    }
    secure(await app.request('/r/' + '-'.repeat(36) + suffix, { headers: { host: previewHost } }), 404);
  }
  assert.equal(query.mock.callCount(), 0);
});

function pgPort({ env }: Pick<NodeJS.Process, 'env'>) {
  return env.OPENTV_LANE_G_PG_PORT && Number(env.OPENTV_LANE_G_PG_PORT);
}
const port = pgPort(process);
test('Lane G PostgreSQL 16', { skip: port === undefined && 'set OPENTV_LANE_G_PG_PORT' }, async t => {
  assert.ok(port && Number.isInteger(port) && port > 1024 && port < 65536);
  const schema = 'lane_g_' + randomUUID().replaceAll('-', '');
  const db = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'opentv',
    password: 'local-test-only', connectionTimeoutMillis: 3000, options: '-c search_path=' + schema });
  const store = fixture();
  t.after(async () => {
    store.client.destroy();
    try {
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await db.end();
    }
  });
  const version = (await db.query('SELECT version() AS v')).rows[0].v;
  assert.match(version, /^PostgreSQL 16\./);
  await db.query('CREATE SCHEMA ' + schema);
  const dir = new URL('../server/db/migrations/', import.meta.url);
  const files = orderedMigrations(await readdir(dir));
  for (const file of files) await db.query(await readFile(new URL(file, dir), 'utf8'));
  t.diagnostic(version + ', migrations ' + files.length);

  const team = randomUUID();
  const other = randomUUID();
  const media = Buffer.from('0000ftypisom-synthetic-video');
  const sha = digest(media.toString());
  const credentials = new Map<string, string>();
  for (const ws of [team, other]) {
    const cookie = randomUUID();
    credentials.set(ws, cookie);
    await db.query(`INSERT INTO tv_auth_sessions VALUES ($1,'auth','user',$2,now()+interval '1 hour')`, [digest(cookie), ws]);
    await db.query("INSERT INTO tv_projects VALUES ($1,'project','member','Demo')", [ws]);
    await db.query("INSERT INTO tv_canvases VALUES ($1,'project','canvas')", [ws]);
    const hash = ws === team ? sha : digest('foreign');
    await db.query('INSERT INTO tv_workspace_blobs VALUES ($1,$2,$3,$4)', [ws, hash, 'ws/' + ws + '/blobs/' + hash, media.length]);
    await db.query("INSERT INTO tv_project_assets VALUES ($1,'project','clip',$2)", [ws, hash]);
  }
  await db.query("INSERT INTO tv_project_assets VALUES ($1,'project','foreign',$2)", [other, digest('foreign')]);
  const api = amr(config);
  api.membership = async (_, workspaceId) =>
    ({ workspaceId, appUserId: 'user', memberId: 'member', role: 'editor', writable: true });
  const app = cloudApp(db, api, store, config);
  const request = (path: string, method = 'GET', body?: unknown, ws = team, session = ws) =>
    app.request(cloudPrefix + '/interactive' + path, {
      method, headers: { host: 'app.invalid', origin: config.APP_PUBLIC_ORIGIN, [workspaceHeader]: ws,
        cookie: sessionCookie + '=' + credentials.get(session), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const preview = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers: { host: previewHost, ...headers } });
  async function json(path: string, method = 'GET', body?: unknown, status = 200, ws = team) {
    const res = await request(path, method, body, ws);
    assert.equal(res.status, status, method + ' ' + path + ' returned ' + res.status);
    return res.json();
  }
  const collection = '/projects/project/stories';
  const create = async (): Promise<Story> => (await json(collection, 'POST',
    { mode: 'script', scriptText: 'Scene 1\nWelcome', title: 'Trial' }, 201)).story;

  await t.test('0007 empty drafts remain publishable via the original route', async () => {
    await db.query("INSERT INTO tv_interactive_stories VALUES ($1,'project','legacy')", [team]);
    const { url } = await json('/legacy/releases', 'POST', {}, 201);
    secure(await preview(new URL(url).pathname));
    await json('/legacy', 'DELETE');
    secure(await preview(new URL(url).pathname), 404);
  });

  await t.test('templates, manifest and canvas import, link, sync, swap, timing, revert and worker guards', async () => {
    const { templates } = await json('/templates');
    const { story } = await json('/stories', 'POST', { projectId: 'project', mode: 'template', templateId: templates[0].id }, 201);
    const imported = await json(collection + '/import-manifest', 'POST', { manifest: story }, 201);
    assert.notEqual(imported.story.id, story.id);
    const tree = { format: 'kubeeIVTree', nodes: [{ id: 'one' }], entryNodeId: 'one', edges: [],
      sheets: { one: { duration: 3, objectBindings: [{ kind: 'video', assetId: 'clip' }] } } };
    const bound = await json(collection + '/import-manifest', 'POST', { manifest: tree }, 201);
    assert.equal(bound.story.nodes[0].media.assetPath, 'clip');
    const path = collection + '/' + story.id;
    const nodeId = story.startNodeId;
    const link = await json(path + '/canvas-link', 'POST', { nodeId, canvasId: 'canvas' });
    assert.equal(link.created, true);
    assert.equal((await json(path + '/canvas-link', 'POST', { nodeId })).created, false);
    assert.equal((await json(path + '/canvas-sync', 'POST', { nodeId })).synced, false);
    await db.query(`UPDATE tv_canvases SET graph=jsonb_set(graph,'{nodes,0,data,outputAssets}',
      '[{"id":"clip","kind":"video"}]') WHERE workspace_id=$1`, [team]);
    const synced = await json(path + '/canvas-sync', 'POST', { nodeId });
    assert.equal(synced.synced, true);
    assert.equal(synced.story.nodes[0].media.assetPath, 'clip');
    const copy = await json(collection + '/import-canvas', 'POST', { canvasId: 'canvas' }, 201);
    assert.equal(copy.importedNodes, 1);
    assert.equal(copy.story.nodes[0].media.sourceCanvasNodeId, link.canvasNodeId);
    await json(path + '/swap-media', 'POST', { nodeId, media: { kind: 'placeholder', durationMs: 1000 } });
    await json(path + '/fix-timing', 'POST', { nodeId });
    assert.ok((await json(path + '/revert-media', 'POST', { nodeId })).reverted);
    await json(path + '/generate-node', 'POST', { nodeId, target: 'video' }, 402);
    await json(path + '/generate-batch', 'POST', { target: 'video', nodeIds: [nodeId], onlyMissing: false, quoteId: 'unknown' }, 402);
    await json(path + '/render-videos', 'POST', {}, 422);
    assert.equal((await db.query('SELECT * FROM tv_jobs')).rowCount, 0);
  });

  await t.test('confirmed generation, subtitle validation and scoped render status after queue eviction', async t => {
    const graph = { nodes: [{ id: 'shot', type: 'video', data: { model: 'fixture',
      outputAssets: [{ id: 'clip', kind: 'video' }] } }] };
    await db.query("UPDATE tv_canvases SET graph=$2 WHERE workspace_id=$1 AND canvas_id='canvas'", [team, graph]);
    const { story } = await json(collection + '/import-canvas', 'POST', { canvasId: 'canvas' }, 201);
    const nodeId = story.startNodeId;
    const { rows: [canvas] } = await db.query('SELECT graph::text, revision FROM tv_canvases WHERE workspace_id=$1', [team]);
    const quoteId = randomUUID();
    const run = fingerprint('project', { canvasId: 'canvas', expectedRevision: canvas.revision, batchId: 'batch', nodeId },
      canvas.graph);
    await db.query(`INSERT INTO tv_quote_confirmations
      (workspace_id,quote_id,project_id,member_id,baseline_cost,expires_at,batch_id,input_fingerprint,execution_id,auth_user_id)
      VALUES ($1,$2,'project','member',10,now()+interval '1 hour','batch',$3,$3,'auth')`, [team, quoteId, run]);
    await db.query("INSERT INTO tv_dag_runs VALUES ($1,'project','canvas',$2,$3)", [team, run, canvas.revision]);
    await db.query("INSERT INTO tv_jobs VALUES ($1,'confirmed',$2,$3,'member','editor')", [team, run, nodeId]);
    let plan: Plan | undefined;
    const queue = t.mock.fn(async () => undefined);
    const bus = { save: async (_ws: string, _run: string, p: Plan) => { plan = p; }, load: async () => plan,
      enqueue: queue, client: { publish: async () => 1 } } as unknown as Transport;
    const add = t.mock.fn(async (_kind: string, _job: MediaJob) => undefined);
    const outputs = { video: { assetId: 'result' } };
    const task = (workspaceId: string, projectId: string) => ({ data: { workspaceId, projectId }, returnvalue: { outputs } });
    let retained: ReturnType<typeof task> | undefined;
    const getJob = t.mock.fn(async (_id: string) => retained);
    const router = new Hono<CloudEnv>();
    router.use('*', requireWorkspace(db, api));
    router.onError((error, c) => {
      if ('status' in error && error.status === 422 && 'code' in error) return c.json({ error: error.code }, 422);
      throw error;
    });
    jobs(router, db, bus, { add, getJob } as unknown as Queue<MediaJob>);
    const submit = (action: string, body: unknown) => router.request('/' + story.id + '/' + action, {
      method: 'POST', headers: { [workspaceHeader]: team, cookie: sessionCookie + '=' + credentials.get(team),
        'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const start = () => submit('generate-node', { quoteId, nodeId, target: 'video' });
    assert.equal((await start()).status, 202);
    assert.equal((await start()).status, 202);
    assert.equal((await db.query('SELECT 1 FROM tv_video_orders WHERE workspace_id=$1 AND quote_id=$2', [team, quoteId])).rowCount, 1);
    assert.deepEqual(queue.mock.calls[0].arguments, [team, 'confirmed']);
    assert.equal(plan?.sessionHash, digest(credentials.get(team)!));
    await db.query(`UPDATE tv_canvases SET graph=graph || '{"changed":true}' WHERE workspace_id=$1`, [team]);
    assert.equal((await start()).status, 402);

    let draft: Story = story;
    const first = draft.nodes[0];
    draft.nodes.push({ ...first, id: 'shot-2', code: '02' });
    first.role = 'main';
    delete first.ending;
    first.nextNodeId = 'shot-2';
    first.media = { ...first.media, durationMs: 2000 };
    const cue = { id: 'cue', startMs: 0, endMs: 500, text: 'Opening' };
    async function renderCue(index: number, subtitle: typeof cue) {
      draft.nodes.forEach((node, i) => { node.subtitles = i === index ? [subtitle] : []; });
      draft = (await json('/stories/' + story.id, 'PUT', draft)).story;
      return submit('render-videos', {});
    }
    const counts = async () => (await db.query(`SELECT
      (SELECT count(*) FROM tv_dag_runs WHERE workspace_id=$1) AS runs,
      (SELECT count(*) FROM tv_jobs WHERE workspace_id=$1) AS jobs`, [team])).rows[0];
    const before = await counts();
    for (const [index, subtitle] of [
      [0, { ...cue, startMs: -1 }],
      [1, { ...cue, startMs: -1 }],
      [1, { ...cue, endMs: 0 }],
      [1, { ...cue, endMs: 0.1 }],
      [1, { ...cue, text: 'x'.repeat(4097) }],
    ] as const) {
      const rejected = await renderCue(index, subtitle);
      assert.equal(rejected.status, 422, 'invalid subtitle on clip ' + (index + 1));
      assert.deepEqual(await rejected.json(), { error: 'invalid_subtitles' });
      assert.deepEqual(await counts(), before);
      assert.equal(add.mock.callCount(), 0);
    }
    const render = await renderCue(1, cue);
    assert.equal(render.status, 202);
    const { jobId } = await render.json();
    assert.equal(add.mock.callCount(), 1);
    assert.deepEqual(add.mock.calls[0].arguments[1], { workspaceId: team, projectId: 'project', jobId,
      kind: 'stitch', clips: ['clip', 'clip'], subtitles: [{ start: 2000, end: 2500, text: 'Opening' }] });

    await db.query("UPDATE tv_jobs SET status='succeeded' WHERE workspace_id=$1 AND job_id=$2", [team, jobId]);
    const status = (id: string = jobId, ws = team) => router.request('/' + story.id + '/render-videos/' + id, {
      headers: { [workspaceHeader]: ws, cookie: sessionCookie + '=' + credentials.get(ws) },
    });
    assert.equal((await status('confirmed')).status, 404);
    await db.query(`INSERT INTO tv_interactive_stories SELECT $1,project_id,story_id,draft
      FROM tv_interactive_stories WHERE workspace_id=$2 AND story_id=$3`, [other, team, story.id]);
    t.after(async () => {
      await db.query('DELETE FROM tv_interactive_stories WHERE workspace_id=$1 AND story_id=$2', [other, story.id]);
    });
    assert.equal((await status(jobId, other)).status, 404);
    assert.equal(getJob.mock.callCount(), 0);
    const expired = await status();
    assert.equal(expired.status, 200);
    assert.deepEqual(await expired.json(), { jobId, status: 'succeeded' });
    retained = task(other, 'project');
    assert.equal((await status()).status, 404);
    retained = task(team, 'another-project');
    assert.equal((await status()).status, 404);
    retained = task(team, 'project');
    assert.deepEqual(await (await status()).json(), { jobId, status: 'succeeded', outputs });
  });

  await t.test('edit branches, choices and variables, validate, simulate, reject stale writes and isolate tenants', async () => {
    const story = await create();
    const path = '/stories/' + story.id;
    assert.equal((await json(path)).story.title, 'Trial');
    assert.ok((await json(collection)).stories.some((s: Story) => s.id === story.id));
    assert.deepEqual((await json('/stories', 'GET', undefined, 200, other)).stories, []);
    assert.equal((await request(path, 'GET', undefined, other, team)).status, 403);
    for (const [method, suffix] of [['GET', ''], ['PUT', ''], ['DELETE', ''], ['GET', '/releases'],
      ['POST', '/publish'], ['POST', '/simulate'], ['POST', '/export'], ['POST', '/pause']]) {
      const body = method === 'PUT' ? { story } : suffix === '/export' ? { format: 'html' } : {};
      assert.equal((await request(path + suffix, method, method === 'GET' ? undefined : body, other)).status, 404);
    }
    assert.equal((await request('/projects/absent/stories/' + story.id)).status, 404);
    const [start, ending] = story.nodes;
    story.variables.push({ id: 'score', name: 'Score', type: 'number', initialValue: 0 });
    start.choices[0].effects = [{ variableId: 'score', op: 'add', value: 3 }];
    start.choices[0].targetNodeId = 'missing';
    ending.title = 'Win';
    const invalid = await json(path, 'PUT', { story });
    assert.equal(invalid.validation.valid, false);
    await json(path + '/publish', 'POST', { allowPlaceholders: true }, 422);
    await json(path, 'PUT', story, 409);
    story.revision = invalid.story.revision;
    start.choices[0].targetNodeId = ending.id;
    await json(path, 'PUT', story);
    assert.ok((await json(path + '/validate', 'POST', {})).validation.valid);
    const { simulation } = await json(path + '/simulate', 'POST', { steps: [{ type: 'choose', choiceId: start.choices[0].id }] });
    assert.equal(simulation.run.finalVariables.score, 3);
    assert.equal(simulation.run.nodeSequence.at(-1), ending.id);
    assert.equal((await json(path + '/simulate', 'POST', { enumerateAll: true })).simulation.reachableEndingIds.length, 2);
    await json(path, 'DELETE');
    assert.equal((await request(path)).status, 404);
  });

  if (browserTestConfig.executablePath) await t.test('sandboxed player reaches an ending in Chrome', async t => {
    const story = await create();
    const path = '/stories/' + story.id;
    for (const node of story.nodes) node.media.durationMs = 150;
    story.title = 'Start </script><script>window.injected=true</script>';
    await json(path, 'PUT', story);
    const { url } = await json(path + '/share', 'POST', { allowPlaceholders: true }, 201);
    const browser = await launchBrowser(t, { executablePath: browserTestConfig.executablePath });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.setRequestInterception(true);
    page.on('request', async req => {
      if (req.url() !== url) return req.abort();
      const response = await preview(new URL(url).pathname);
      return req.respond({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    await page.goto(url);
    assert.deepEqual(errors, []);
    assert.equal(await page.title(), story.title);
    assert.equal(await page.evaluate(() => 'injected' in window), false);
    await page.click('#startBtn');
    await page.waitForSelector('main[data-status="awaiting_choice"]', { timeout: 3000 });
    await page.click('#prompt button');
    await page.waitForSelector('main[data-status="ended"]', { timeout: 3000 });
    assert.deepEqual(errors, []);
    await json(path, 'DELETE');
    secure(await preview(new URL(url).pathname), 404);
  });

  await t.test('immutable public playback, tenant-bound signed assets, offline archive and immediate revocation', async () => {
    const story = await create();
    const path = '/' + story.id;
    const mediaPath = path + '/swap-media';
    const nodeId = story.startNodeId;
    const clip = { kind: 'video', durationMs: 3000, assetPath: 'clip' };
    for (const key of ['assetPath', 'posterPath', 'audioPath']) {
      assert.equal((await request(mediaPath, 'POST', { nodeId, media: { ...clip, [key]: 'foreign' } })).status, 404);
    }
    await json(mediaPath, 'POST', { nodeId, media: { kind: 'video', durationMs: 3000, url: 'https://bad.invalid' } }, 422);
    story.nodes[0].media = { ...clip, kind: 'video', url: 'https://bad.invalid' };
    story.nodes[0].visualPrompt = 'private prompt';
    story.title = '</script><script>attack()</script>';
    const saved = await json(path, 'PUT', story);
    const publish = { allowPlaceholders: true };
    const first = await json(path + '/releases', 'POST', publish, 201);
    const root = '/r/' + first.releaseId;
    assert.equal(first.url, config.INTERACTIVE_PREVIEW_PUBLIC_ORIGIN + root);
    assert.equal(first.url, first.isolatedPreviewUrl);
    const page = await preview(root);
    secure(page);
    const html = await page.text();
    assert.match(html, /<!doctype html>/);
    assert.doesNotMatch(html, /<script>attack|private prompt|bad\.invalid|X-Amz-/);
    const nonce = html.match(/<script nonce="([^"]+)">/)?.[1];
    assert.ok(nonce && page.headers.get('content-security-policy')?.includes("'nonce-" + nonce + "'"));
    secure(await preview(root + '/index.html'));
    secure(await preview(root, { cookie: 'session=unexpected' }), 404);
    secure(await preview('/r/not-a-uuid'), 404);
    secure(await preview(root + '/assets/1'), 404);
    const snapshot = await (await preview(root + '/story.json')).json();
    assert.equal(snapshot.projectId, undefined);
    assert.equal(snapshot.nodes[0].media.url, root + '/assets/0');
    const asset = await preview(snapshot.nodes[0].media.url);
    secure(asset, 302);
    const signed = new URL(asset.headers.get('location')!);
    assert.equal(signed.pathname, '/ws/' + team + '/blobs/' + sha);
    assert.ok(Number(signed.searchParams.get('X-Amz-Expires')) >= 900);
    const send = t.mock.method(store.client, 'send', async ({ input }: { input: { Key: string } }) => {
      assert.equal(input.Key, 'ws/' + team + '/blobs/' + sha);
      return { Body: { transformToByteArray: async () => media }, ContentLength: media.length, ContentType: 'application/octet-stream' };
    });
    const exported = await request(path + '/export', 'POST', { ...publish, format: 'html' });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('content-disposition')!, /^attachment/);
    assert.ok((await exported.text()).includes('data:video/mp4;base64,' + media.toString('base64')));
    const archive = await request(path + '/export', 'POST', { ...publish, format: 'zip' });
    const zip = await JSZip.loadAsync(await archive.arrayBuffer());
    assert.ok(zip.file('index.html') && zip.file('story.json'));
    assert.deepEqual(await zip.file('assets/' + sha + '.mp4')?.async('nodebuffer'), media);
    send.mock.restore();
    await json(path, 'PUT', { ...saved.story, title: 'Updated' });
    const second = await json(path + '/publish', 'POST', publish, 201);
    assert.equal((await json(path + '/releases')).releases.length, 2);
    assert.equal((await (await preview(root + '/story.json')).json()).title, story.title);
    const pause = path + '/releases/' + first.releaseId + '/pause';
    await db.query(`INSERT INTO tv_interactive_stories SELECT $1,project_id,story_id,draft
      FROM tv_interactive_stories WHERE workspace_id=$2 AND story_id=$3`, [other, team, story.id]);
    assert.equal((await request(pause, 'POST', {}, other)).status, 404);
    assert.equal((await request(path + '/releases/not-a-uuid', 'DELETE')).status, 404);
    const own = await json(path + '/releases', 'POST', publish, 201, other);
    const otherAsset = await preview('/r/' + own.releaseId + '/assets/0');
    assert.equal(new URL(otherAsset.headers.get('location')!).pathname, '/ws/' + other + '/blobs/' + digest('foreign'));
    await json(path + '/releases/' + own.releaseId + '/revoke', 'POST', {}, 200, other);
    secure(await preview('/r/' + own.releaseId), 404);
    await db.query("DELETE FROM tv_project_assets WHERE workspace_id=$1 AND asset_id='clip'", [team]);
    secure(await preview(root + '/assets/0'), 302);
    await json(pause, 'POST', {});
    for (const suffix of ['', '/index.html', '/story.json', '/assets/0']) secure(await preview(root + suffix), 404);
    secure(await preview('/r/' + second.releaseId));
    await json(path + '/share', 'DELETE');
    secure(await preview('/r/' + second.releaseId), 404);
    assert.equal((await db.query("SELECT 1 FROM tv_project_assets WHERE workspace_id=$1 AND asset_id LIKE 'interactive/%'", [team])).rowCount, 0);
  });
});
