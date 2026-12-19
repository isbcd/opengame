// Opt in with OPENTV_LANE_B_TEST=1 against disposable PG16/Redis7 containers.
// Default host ports match deploy/docker-compose.test.yml. Only loopback is accepted.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { execPath } from 'node:process';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { Worker } from 'bullmq';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { spawnManaged } from '../server/child-processes.ts';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie, type CloudEnv } from '../server/cloud/auth/session.ts';
import { generation } from '../server/cloud/routes/generation/index.ts';
import { storage } from '../server/cloud/storage/index.ts';
import { media } from '../server/cloud/workers/gen/media.ts';
import { dispatch, inspectDue, submitVideo } from '../server/cloud/workers/gen/orders.ts';
import { InvalidGraph, planSteps } from '../server/cloud/workers/gen/plan.ts';
import { channel, queueName, transport, type JobView, type Ticket } from '../server/cloud/workers/gen/queue.ts';
import { cloudPrefix } from '../shared/cloud-contracts.ts';

const config = ({ env }: Pick<NodeJS.Process, 'env'>) => ({
  enabled: env.OPENTV_LANE_B_TEST === '1',
  pg: Number(env.LANE_B_PG_PORT || 55432),
  redis: Number(env.LANE_B_REDIS_PORT || 56379),
});
const settings = config(process);
const video = (id: string) => ({ id, type: 'video' as const, position: { x: 0, y: 0 },
  data: { model: 'fixture', nodeType: 'video' as const, label: id, status: 'idle' as const, prompt: id } });

test('reject cycles, duplicate nodes and dangling edges before reserving orders', () => {
  const edge = { id: 'edge', source: 'a', target: 'b' };
  const nodes = [video('a'), video('b')];
  assert.throws(() => planSteps({ nodes, edges: [edge, { ...edge, source: 'b', target: 'a' }] }), InvalidGraph);
  assert.throws(() => planSteps({ nodes: [nodes[0], nodes[0]] }), InvalidGraph);
  assert.throws(() => planSteps({ nodes: [nodes[0]], edges: [edge] }), InvalidGraph);
});

test('302 downloads start a fresh request without internal headers and persist the video digest', async t => {
  const env = { AMR_API_INTERNAL_URL: 'http://vela-api', AMR_INTERNAL_TOKEN: 'synthetic',
    S3_BUCKET: 'fixture', S3_REGION: 'us-east-1' };
  const store = storage(env, { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
  t.after(() => store.client.destroy());
  const sha = digest('media');
  const location = 'https://cdn.invalid/video.mp4';
  const upload = t.mock.method(store.client, 'send', async ({ input }: { input: { Key: string; ContentLength: number; Body: Readable } }) => {
    assert.equal(input.Key, 'ws/team/blobs/' + sha);
    assert.equal(input.ContentLength, 5);
    let data = '';
    for await (const chunk of input.Body) data += chunk;
    assert.equal(data, 'media');
  });
  const client = media(env, store, async (url, init) => {
    const req = new Request(url, init);
    assert.equal(req.redirect, 'manual');
    assert.equal(req.headers.get('x-internal-token'), 'synthetic');
    assert.equal(req.headers.has('authorization'), false);
    return Response.redirect(location, 302);
  }, async (...args) => {
    assert.equal(args.length, 2);
    assert.equal(args[0], location);
    assert.ok(args[1] instanceof AbortSignal);
    return Readable.from([Buffer.from('media')]);
  });
  const actor = { workspaceId: 'team', memberId: 'member', role: 'editor' };
  assert.deepEqual(await client.save(actor, 'paid'), { sha, size: 5 });
  assert.equal(upload.mock.callCount(), 1);
});

test('Lane B PostgreSQL 16 and Redis containers', { skip: !settings.enabled, timeout: 60000 }, async t => {
  const schema = 'lane_b_' + randomUUID().replaceAll('-', '');
  const db = new Pool({ host: '127.0.0.1', port: settings.pg, user: 'postgres', password: 'local-test-only',
    database: 'opentv', options: '-c search_path=' + schema });
  const { rows: [pg] } = await db.query('SELECT version() AS version');
  assert.match(pg.version, /^PostgreSQL 16\./);
  await db.query('CREATE SCHEMA ' + schema);
  t.after(async () => { await db.query('DROP SCHEMA ' + schema + ' CASCADE'); await db.end(); });
  const migrations = new URL('../server/db/migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter(f => f.endsWith('.sql')).sort()) {
    await db.query(await readFile(new URL(file, migrations), 'utf8'));
  }
  const url = 'redis://127.0.0.1:' + settings.redis + '/14';
  const bus = transport({ REDIS_URL: url, OPENTV_VIDEO_CONCURRENCY: '16' }, schema);
  const ws = schema;
  const actor = { workspaceId: ws, memberId: 'member', role: 'editor', writable: true, appUserId: 'user' };
  const env = { AMR_API_INTERNAL_URL: 'http://vela-api', AMR_INTERNAL_TOKEN: 'synthetic' };
  const version = (await bus.client.info('server')).match(/redis_version:7\.[\d.]+/)?.[0];
  assert.ok(version);
  t.diagnostic(pg.version + ', ' + version);
  const services = { bus, media: {
    async save() { return { sha: digest('video'), size: 5 }; },
    async cancel() { cancellations++; },
  } };
  let cancellations = 0;
  t.after(async () => {
    const keys = await bus.client.keys('tv:gen:plan:' + ws + ':*');
    await bus.client.del('tv:video-slots:' + ws, ...keys);
    try {
      await bus.queue.obliterate({ force: true });
    } finally {
      await bus.close();
    }
  });
  await db.query(`INSERT INTO tv_projects VALUES ($1,'p','member','test')`, [ws]);
  await db.query(`INSERT INTO tv_auth_sessions VALUES ($1,'auth','user',$2,now()+interval '1 hour')`, [digest('cookie'), ws]);
  const app = new Hono<CloudEnv>();
  app.use('*', async (c, next) => {
    c.set('actor', { ...actor, workspaceId: c.req.header('x-test-ws') || ws });
    await next();
  });
  const prefix = cloudPrefix + '/generation';
  app.route(prefix, generation(db, bus));
  const post = (path: string, quoteId = '') => app.request(prefix + path, {
    method: 'POST', body: JSON.stringify({ quoteId }), headers: { cookie: sessionCookie + '=cookie' },
  });
  const paths = (canvas: string, node?: string) =>
    '/projects/p/canvases/' + canvas + (node ? '/nodes/' + node : '') + '/run';
  async function create(canvas: string, names: string[], edges: string[][] = []) {
    const graph = { nodes: names.map(video), edges: edges.map(([source, target]) => ({ source, target })) };
    await db.query(`INSERT INTO tv_canvases(workspace_id,project_id,canvas_id,graph) VALUES ($1,'p',$2,$3)`, [ws, canvas, graph]);
    await quote(canvas);
  }
  async function quote(id: string) {
    await db.query(`INSERT INTO tv_quote_confirmations(workspace_id,project_id,member_id,quote_id,baseline_cost,expires_at)
      VALUES ($1,'p','member',$2,100,now()+interval '1 hour')`, [ws, id]);
  }
  async function run(canvas: string, node?: string, id = canvas): Promise<JobView[]> {
    const response = await post(paths(canvas, node), id);
    assert.equal(response.status, 202);
    return (await response.json()).jobs;
  }
  function apiWith(handle: (request: Request) => Promise<Response> | Response) {
    return amr(env, async (url, init) => {
      const req = new Request(url, init);
      if (req.url.includes('/identity/')) return Response.json({
        authUserId: 'auth', appUserId: 'user', status: 'active', active: true,
        workspace: { workspaceId: ws, workspaceMemberId: 'member', role: 'editor',
          lifecycleState: 'active', effectiveWriteAccess: 'writable' },
      });
      assert.equal(new URL(req.url).origin, 'http://vela-api');
      assert.equal(req.headers.has('authorization'), false);
      for (const [name, value] of Object.entries({ 'x-internal-token': 'synthetic',
        'x-workspace-team-id': ws, 'x-workspace-member-id': 'member', 'x-workspace-role': 'editor' })) {
        assert.equal(req.headers.get(name), value);
      }
      return handle(req);
    });
  }
  const ticket = (job: JobView) => ({ workspaceId: ws, jobId: job.id });
  const state = async (job: JobView) => (await db.query(`SELECT j.status, o.status AS order_status, o.task_id,
    o.request_body_sha256,o.idempotency_key FROM tv_jobs j JOIN tv_video_orders o USING (workspace_id,job_id)
    WHERE workspace_id=$1 AND job_id=$2`, [ws, job.id])).rows[0];
  const due = (job: JobView) => db.query('UPDATE tv_video_orders SET inspect_at=now() WHERE job_id=$1', [job.id]);
  const cancel = (job: JobView) => post('/jobs/' + job.id + '/cancel');
  const done = (id: string) => Response.json({ task_id: id, status: 'succeeded' });

  await t.test('BullMQ worker releases fan-in only after both predecessors have succeeded', async () => {
    await create('join', ['c','b','a'], [['a','c'],['b','c']]);
    const jobs = await run('join');
    assert.equal(await bus.queue.getWaitingCount(), 2);
    const seen: string[] = [];
    const api = apiWith(async req => {
      const { prompt } = await req.json();
      seen.push(prompt);
      return done(prompt);
    });
    const finished = Promise.withResolvers<void>();
    const worker = new Worker<Ticket>(queueName, async job => {
      assert.deepEqual(Object.keys(job.data).sort(), ['jobId', 'workspaceId']);
      await dispatch(db, api, services, job.data);
    }, { connection: { url, maxRetriesPerRequest: null }, prefix: schema, concurrency: 2 });
    worker.on('failed', (_job, error) => finished.reject(error));
    worker.on('completed', job => {
      if (job.data.jobId === jobs.find(j => j.nodeId === 'c')!.id) finished.resolve();
    });
    try {
      await finished.promise;
      assert.deepEqual(seen.slice(0,2).sort(), ['a','b']);
      assert.equal(seen[2], 'c');
      for (const job of jobs) assert.equal((await state(job)).status, 'succeeded');
    } finally {
      await worker.close();
    }
  });

  await t.test('active partial index collision returns original job and submits once', async () => {
    await create('index', ['n']);
    await db.query(`INSERT INTO tv_dag_runs(workspace_id,project_id,canvas_id,run_id,revision)
      VALUES ($1,'p','index','existing',1)`, [ws]);
    await db.query(`INSERT INTO tv_jobs VALUES ($1,'job','existing','n','member','editor','queued')`, [ws]);
    let count = 0;
    const api = apiWith(() => { count++; return Response.json({ task_id: 'accepted', status: 'running' }); });
    const ids = await Promise.all(['1','2'].map(orderSeq =>
      submitVideo(db, api, { workspaceId: ws, jobId: 'job', orderSeq, body: '{}' })));
    assert.deepEqual(ids.map(r => r.jobId), ['job', 'job']);
    assert.equal(ids.filter(r => r.submitted).length, 1);
    assert.equal(ids.filter(r => r.deduplicated).length, 1);
    assert.equal(count, 1);
    await db.query("UPDATE tv_video_orders SET inspect_at=now()+interval '1 day' WHERE job_id='job'");
  });

  await t.test('concurrent HTTP requests and worker deliveries spend once, scoped SSE and job reads', async () => {
    await create('one', ['a']);
    await quote('second');
    assert.equal((await post(paths('one'), 'missing')).status, 402);
    const stream = await app.request(prefix + '/events?projectId=p');
    const reader = stream.body!.getReader();
    await reader.read();
    await bus.client.publish(channel('other') + 'proj:p', 'cross-workspace');
    const jobs = await Promise.all(['one','one','second'].map(q => run('one', 'a', q)));
    const job = jobs[0][0];
    assert.equal(job.id, jobs[1][0].id);
    assert.equal(job.id, jobs[2][0].id);
    const event = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    assert.ok(event.includes(job.id) && !event.includes('cross-workspace'));
    assert.equal((await app.request(prefix + '/jobs/' + job.id, { headers: { 'x-test-ws': 'other' } })).status, 404);
    let count = 0;
    const api = apiWith(() => { count++; return done('first'); });
    await Promise.all(Array.from({ length: 6 }, () => dispatch(db, api, services, ticket(job))));
    assert.equal(count, 1);
    assert.equal((await state(job)).status, 'succeeded');
    const usedQuote = job.runId === digest(JSON.stringify([ws, 'one'])) ? 'one' : 'second';
    assert.equal((await run('one', 'a', usedQuote))[0].id, job.id);
  });

  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    await t.test(signal + ' after AMR accepts POST drains or recovers the submitting order', { timeout: 15000 }, async sub => {
      await create(signal, ['a','b'], [['a','b']]);
      const jobs = await run(signal);
      const job = jobs.find(j => j.nodeId === 'a')!;
      const accepted = Promise.withResolvers<ServerResponse>();
      let posts = 0;
      let key = '';
      let hash = '';
      const server = createServer(async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url?.includes('/identity/')) {
          res.end(JSON.stringify({ authUserId: 'auth', appUserId: 'user', status: 'active', active: true,
            workspace: { workspaceId: ws, workspaceMemberId: 'member', role: 'editor',
              lifecycleState: 'active', effectiveWriteAccess: 'writable' } }));
          return;
        }
        posts++;
        let body = '';
        for await (const chunk of req) body += chunk;
        hash = digest(body);
        key = String(req.headers['idempotency-key']);
        if (req.method !== 'POST' || req.headers.authorization || req.headers['x-internal-token'] !== 'synthetic' ||
            req.headers['x-workspace-team-id'] !== ws || req.headers['x-workspace-member-id'] !== 'member' ||
            req.headers['x-workspace-role'] !== 'editor') accepted.reject(new Error('Unexpected AMR headers'));
        accepted.resolve(res);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const child = spawnManaged(execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
        import { startWorker } from './server/cloud/workers/gen/index.ts';
        import { runtime } from './server/cloud/runtime.ts';
        startWorker(runtime(process), process.argv[1]);
      `, schema], { stdio: ['ignore','ignore','inherit'], env: {
        ...env, AMR_API_INTERNAL_URL: 'http://127.0.0.1:' + address.port,
        REDIS_URL: url, S3_BUCKET: 'fixture', S3_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true',
        DATABASE_URL: 'postgres://postgres:local-test-only@127.0.0.1:' + settings.pg + '/opentv?options=-c%20search_path%3D' + schema,
      } });
      sub.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        server.closeAllConnections();
        server.close();
      });
      const exited = once(child, 'exit');
      const response = await Promise.race([accepted.promise, exited.then(() => { throw new Error('Worker exited before POST'); })]);
      const order = await state(job);
      assert.equal(order.status, 'submitting');
      assert.equal(order.order_status, 'submitting');
      assert.equal(order.request_body_sha256, hash);
      assert.equal(order.idempotency_key, key);
      child.kill(signal);
      if (signal === 'SIGTERM') {
        response.writeHead(202);
        response.end(JSON.stringify({ task_id: 'drained' }));
        assert.deepEqual(await exited, [0,null]);
        assert.equal((await state(job)).task_id, 'drained');
        await cancel(job);
        await inspectDue(db, apiWith(() => Response.json({ task_id: 'drained', status: 'cancelled' })), services);
        assert.equal((await state(job)).status, 'cancelled');
        return;
      }
      assert.deepEqual(await exited, [null,'SIGKILL']);
      const codes = [409,404,200];
      const api = apiWith(req => {
        assert.equal(req.method, 'GET');
        assert.equal(req.headers.get('idempotency-key'), key);
        assert.equal(new URL(req.url).searchParams.get('fingerprint'), hash);
        const status = codes.shift();
        return status === 200 ? done('paid') : new Response(null, { status });
      });
      await dispatch(db, api, services, ticket(job));
      await cancel(job);
      for (let i = 0; i < 3; i++) {
        assert.equal((await state(job)).status, 'cancelling');
        await due(job);
        assert.equal(await inspectDue(db, api, services), 1);
      }
      assert.equal((await state(job)).status, 'succeeded');
      assert.equal((await state(jobs.find(j => j.nodeId === 'b')!)).status, 'skipped_upstream_failed');
      assert.equal(posts, 1);
    });
  }

  await t.test('cancel dispatched job, skip descendants, leave independent branch runnable', async () => {
    cancellations = 0;
    await create('cancel', ['c','b','a','d'], [['a','b'],['b','c']]);
    const jobs = await run('cancel');
    const [a,b,c,d] = ['a','b','c','d'].map(id => jobs.find(j => j.nodeId === id)!);
    const api = apiWith(req => Response.json({ task_id: 'task', status: req.method === 'POST' ? 'running' : 'cancelled' }));
    await dispatch(db, api, services, ticket(a));
    assert.equal((await (await cancel(a)).json()).status, 'cancelling');
    assert.equal((await state(a)).order_status, 'cancelling');
    for (const child of [b,c]) assert.equal((await state(child)).status, 'skipped_upstream_failed');
    assert.equal((await state(d)).status, 'queued');
    await cancel(d);
    assert.equal((await state(d)).status, 'cancelled');
    await inspectDue(db, api, services);
    assert.equal(cancellations, 1);
    assert.equal((await state(a)).status, 'cancelled');
  });

  await t.test('ten parallel completions preserve positions and append late takes without switching output', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => 'shot' + i);
    await create('parallel', ids);
    const jobs = await run('parallel');
    await db.query(`UPDATE tv_canvases SET graph=jsonb_set(graph,'{nodes,0,data}', $1)
      WHERE canvas_id='parallel'`, [{ activeOrderSeq: 99, activeTakeIndex: 0, takes: [{ id: 'new' }],
      outputAssets: [{ id: 'new' }] }]);
    const api = apiWith(() => done(randomUUID()));
    const drag = async () => {
      for (let x = 1; x <= 10; x++) await db.query(`UPDATE tv_canvases SET node_positions=$1
        WHERE canvas_id='parallel'`, [{ shot0: { x, y: 42 } }]);
    };
    await Promise.all([drag(), ...jobs.map(j => dispatch(db, api, services, ticket(j)))]);
    const { rows: [canvas] } = await db.query("SELECT * FROM tv_canvases WHERE canvas_id='parallel'");
    assert.deepEqual(canvas.node_positions, { shot0: { x: 10, y: 42 } });
    assert.equal(canvas.revision, '12');
    const [first, ...rest] = canvas.graph.nodes;
    assert.equal(first.data.activeTakeIndex, 0);
    assert.equal(first.data.activeOrderSeq, 99);
    assert.equal(first.data.outputAssets[0].id, 'new');
    assert.equal(first.data.takes.length, 2);
    for (const node of rest) assert.equal(node.data.takes.length, 1);
  });

  await t.test('two inspectors skip row locks and claim the remaining receipt only once', async () => {
    await create('leases', ['a','b']);
    const jobs = await run('leases');
    let receipts = 0;
    const api = apiWith(req => req.method === 'POST' ? new Response(null, { status: 503 }) : done(String(++receipts)));
    for (const job of jobs) {
      await dispatch(db, api, services, ticket(job));
      await due(job);
    }
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM tv_video_orders WHERE job_id=$1 FOR UPDATE', [jobs[0].id]);
      const counts = await Promise.all([inspectDue(db, api, services), inspectDue(db, api, services)]);
      assert.deepEqual(counts.sort(), [0,1]);
      assert.equal(receipts, 1);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    assert.equal(await inspectDue(db, api, services), 1);
    assert.equal(receipts, 2);
  });

  await t.test('revoked membership stops paid dispatch and skips downstream', async () => {
    await create('revoked', ['a','b'], [['a','b']]);
    const jobs = await run('revoked');
    const api = amr(env, async url => {
      assert.match(String(url), /identity/);
      return new Response(null, { status: 403 });
    });
    await dispatch(db, api, services, ticket(jobs.find(j => j.nodeId === 'a')!));
    for (const job of jobs) {
      assert.equal((await state(job)).status, job.nodeId === 'a' ? 'failed' : 'skipped_upstream_failed');
    }
  });

  await t.test('explicit concurrency rejection releases the slot and honors Retry-After with the original key', async () => {
    await create('retry', ['a']);
    const [job] = await run('retry');
    const keys: string[] = [];
    const api = apiWith(req => {
      keys.push(req.headers.get('idempotency-key')!);
      if (keys.length === 1) return Response.json({ code: 'video_concurrency_limit_exceeded' },
        { status: 429, headers: { 'retry-after': '25' } });
      return done('retried');
    });
    assert.equal(await dispatch(db, api, services, ticket(job)), 25000);
    assert.equal((await state(job)).status, 'queued');
    assert.equal(await bus.client.zscore('tv:video-slots:' + ws, job.id), null);
    await dispatch(db, api, services, ticket(job));
    assert.equal(keys.length, 1);
    await due(job);
    await dispatch(db, api, services, ticket(job));
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.equal((await state(job)).status, 'succeeded');
  });
});
