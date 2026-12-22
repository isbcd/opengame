import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Pool } from 'pg';
import type { Transport } from '../../workers/gen/queue.ts';
import { processMedia } from '../../workers/media/jobs.ts';
import { mediaConfig } from '../../workers/media/runtime.ts';
import { generation } from '../generation/index.ts';
import { router } from '../projects/common.ts';
import { execute, type Ticket } from './jobs.ts';
import { services } from './worker.ts';

const actor = { appUserId: 'user', memberId: 'member', workspaceId: 'ws', writable: true, role: 'owner' };
const ticket: Ticket = { kind: 'adapt_draft_script', jobId: 'job', analysisId: 'source', runId: 'run',
  workspaceId: actor.workspaceId, sessionHash: 'test', input: {} };

function fixture(status = 524) {
  const history: string[] = [];
  const cache = new Map<string, string>();
  const job = { id: 'job', projectId: 'adapt-studio', nodeId: ticket.kind, status: 'failed', errorMessage: null };
  const query = async (sql: string, params: string[]) => {
    if (sql.includes('FROM tv_adapt_sources')) return { rows: [{ source_id: 'source', run_id: 'run' }] };
    if (sql.includes('j.job_id AS id')) return { rows: params[1] === job.id ? [job] : [] };
    if (sql.includes('UPDATE tv_jobs SET status=CASE')) {
      history.push('failed');
      return { rows: [{ status: 'failed' }] };
    }
    return { rows: [{ amr_workspace_member_id: actor.memberId, amr_workspace_role: actor.role }], rowCount: 1 };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  const api = services(db, { AMR_API_INTERNAL_URL: 'https://mock.invalid', AMR_INTERNAL_TOKEN: 'test' },
    async () => ({}), async url => String(url).endsWith('/models') ? Response.json({ models: [
      { model: 'wan-2.7', kind: 'video', capabilities: { durations: { values: [5] }, ratios: { values: ['9:16'] },
        resolutions: { values: ['720p'] } } },
    ] }) : new Response('private upstream text', { status }));
  api.authorize = async () => actor;
  api.recordFailure = async (key, code) => { history.push(code); cache.set(key, code); };
  const app = router();
  app.use('*', async (c, next) => {
    c.set('actor', { ...actor, workspaceId: c.req.header('workspace') ?? actor.workspaceId });
    await next();
  });
  const client = { get: async (key: string) => cache.get(key) };
  app.route('/generation', generation(db, { client } as unknown as Transport));
  const poll = async (workspace = 'ws') => (await app.request('/generation/jobs/job', { headers: { workspace } })).json();
  return { db, api, job, poll, history, cache, client };
}

it('exposes a writer 524 as a scoped timeout only after a failed Adapt job is found', async () => {
  const { db, api, job, poll, history, cache, client } = fixture();
  await assert.rejects(execute(db, ticket, api), { message: 'MODEL_TIMEOUT' });
  assert.deepEqual(history, ['MODEL_TIMEOUT', 'failed']);
  assert.deepEqual(await poll(), { ...job, errorCode: 'MODEL_TIMEOUT' });
  assert.deepEqual(await poll('other'), { ...job, errorCode: 'GENERATION_FAILED' });
  for (const status of ['running', 'cancelled', 'succeeded']) {
    job.status = status;
    assert.deepEqual(await poll(), job);
  }
  job.status = 'failed';
  job.projectId = 'other';
  assert.deepEqual(await poll(), { ...job, errorCode: 'GENERATION_FAILED' });
  job.projectId = 'adapt-studio';
  cache.set([...cache.keys()][0], 'MODEL_TIMEOUT: private upstream text');
  assert.deepEqual(await poll(), { ...job, errorCode: 'GENERATION_FAILED' });
  client.get = async () => { throw new Error('Redis unavailable'); };
  assert.deepEqual(await poll(), { ...job, errorCode: 'GENERATION_FAILED' });
});

it('preserves only safe download errors through the media queue message boundary', async () => {
  const videoUrl = 'https://media.invalid/video.mp4?token=private';
  for (const [code, expected] of [['VIDEO_RESTRICTED', 'VIDEO_RESTRICTED'], ['DOWNLOAD_TIMEOUT', 'DOWNLOAD_TIMEOUT'],
    ['ETIMEDOUT', 'DOWNLOAD_TIMEOUT'], ['unknown', 'DOWNLOAD_FAILED']]) {
    const { db, api, job, poll } = fixture();
    job.nodeId = 'adapt_analyze';
    api.media = async () => {
      const fetchFile = async () => { throw Object.assign(new Error(videoUrl), { code }); };
      const work = processMedia(db, {} as Parameters<typeof processMedia>[1], mediaConfig({}),
        { kind: 'adapt_analyze', workspaceId: 'ws', sourceId: 'source', videoUrl }, false, fetchFile);
      const error = await work.catch((e: Error) => e);
      assert.ok(error instanceof Error);
      throw new Error(error.message);
    };
    await assert.rejects(execute(db, { ...ticket, kind: 'adapt_analyze', ref: { videoUrl, sha: undefined } }, api), { message: expected });
    assert.deepEqual(await poll(), { ...job, errorCode: expected });
  }
});

it('commits failure when Redis is down or stalled and never records arbitrary exception messages', async () => {
  for (const record of [async () => { throw new Error('Redis unavailable'); }, () => new Promise(() => {})]) {
    const { db, api, history } = fixture();
    api.recordFailure = record;
    await assert.rejects(execute(db, ticket, api), { message: 'MODEL_TIMEOUT' });
    assert.deepEqual(history, ['failed']);
  }
  const { db, api, history } = fixture();
  api.generate = async () => { throw new Error('private upstream text'); };
  await assert.rejects(execute(db, ticket, api));
  assert.deepEqual(history, ['failed']);
});

it('reports a provider payment refusal separately from a failed download', async () => {
  const { db, api, job, poll } = fixture(402);
  await assert.rejects(execute(db, ticket, api), { message: 'INSUFFICIENT_BALANCE' });
  assert.deepEqual(await poll(), { ...job, errorCode: 'INSUFFICIENT_BALANCE' });
  assert.deepEqual(await poll('other'), { ...job, errorCode: 'GENERATION_FAILED' });
});

it('OPEND-8515: persists safe adapt download errorCode to tv_jobs so polling survives Redis misses and maps unrecognized URL failures to DOWNLOAD_FAILED', async () => {
  const { db, api, job, poll, client } = fixture();
  job.nodeId = 'adapt_analyze';
  const origConnect = db.connect.bind(db);
  (db as unknown as { connect: () => Promise<{ query: (sql: string, params?: unknown[]) => Promise<unknown>; release(): void }> }).connect = async () => {
    const cx = await origConnect();
    const origCxQuery = cx.query.bind(cx);
    return {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE tv_jobs SET status=CASE') && typeof params?.[2] === 'string') {
          (job as Record<string, unknown>).errorCode = params[2];
        }
        return origCxQuery(sql as never, params as never);
      },
      release: () => cx.release(),
    };
  };
  api.media = async () => {
    throw new Error('unexpected yt-dlp crash');
  };
  await assert.rejects(
    execute(db, { ...ticket, kind: 'adapt_analyze', ref: { videoUrl: 'https://x.com/OpenAI/status/123', sha: undefined } }, api),
    { message: 'DOWNLOAD_FAILED' },
  );
  // Even when Redis is completely unavailable, durable tv_jobs.error_code still surfaces DOWNLOAD_FAILED.
  client.get = async () => { throw new Error('Redis unavailable'); };
  assert.deepEqual(await poll(), { ...job, errorCode: 'DOWNLOAD_FAILED' });

  // Safe internal adapt model rejections & malformed JSON/suggestions map cleanly to ADAPT_ANALYSIS_FAILED while private errors stay hidden.
  const f2 = fixture(500);
  f2.job.nodeId = 'adapt_analyze';
  await assert.rejects(execute(f2.db, { ...ticket, kind: 'adapt_analyze' }, f2.api), { message: 'Adapt generation rejected' });
  assert.deepEqual(await f2.poll(), { ...f2.job, errorCode: 'ADAPT_ANALYSIS_FAILED' });

  const f3 = fixture(200);
  f3.job.nodeId = 'adapt_analyze';
  f3.api.generate = async () => ({ logline: 'no suggestions array' });
  await assert.rejects(execute(f3.db, { ...ticket, kind: 'adapt_analyze' }, f3.api), { message: 'Invalid suggestions' });
  assert.deepEqual(await f3.poll(), { ...f3.job, errorCode: 'ADAPT_ANALYSIS_FAILED' });
});

it('returns a safe failure code on detail, list and progress for all generation and Adapt jobs', async () => {
  const { publishJobSnapshots } = await import('../../workers/gen/queue.ts');
  for (const nodeId of ['image', 'video', 'audio', 'adapt_analyze', 'adapt_draft_script',
    'adapt_regenerate_suggestions', 'adapt_replan', 'adapt_revise_shot', 'adapt_cast_generate']) {
    const adapt = nodeId.startsWith('adapt_');
    const projectId = adapt ? 'adapt-studio' : 'project';
    for (const code of [null, adapt ? 'MODEL_TIMEOUT' : 'UPSTREAM_HTTP_429']) {
      const row = { id: 'job', projectId, nodeId, status: 'failed', errorCode: code, errorMessage: 'private upstream record #123' };
      const db = { query: async () => ({ rows: [row] }) } as unknown as Pool;
      const messages: string[] = [];
      const client = {
        get: async () => undefined,
        publish: async (_channel: string, message: string) => { messages.push(message); return 1; },
      } as unknown as Transport['client'];
      const app = router();
      app.use('*', async (c, next) => { c.set('actor', actor); await next(); });
      app.route('/generation', generation(db, { client } as Transport));
      const list = await (await app.request('/generation/jobs')).json() as unknown[];
      const detail = await (await app.request('/generation/jobs/job')).json();
      await publishJobSnapshots(db, client, 'ws', ['job']);
      const expected = { ...row, errorCode: code ?? 'GENERATION_FAILED', errorMessage: null };
      assert.deepEqual(detail, expected);
      assert.deepEqual(list, [expected]);
      assert.deepEqual(JSON.parse(messages[0]).payload.job, expected);
    }
  }
});

it('signals a committed Adapt failure even without a safe hint and survives a notification outage', async () => {
  const { db, api, history } = fixture();
  api.generate = async () => { throw new Error('private diagnostic'); };
  Object.assign(api, { publishFailure: async (job: Ticket) => {
    history.push('publish:' + job.jobId);
    throw new Error('offline');
  } });
  await assert.rejects(execute(db, ticket, api), { message: 'private diagnostic' });
  assert.deepEqual(history, ['failed', 'publish:job']);
});

it('handles a hint store rejection after the deadline without an unhandled rejection', async () => {
  const { tryHint } = await import('../../adapt-errors.ts');
  const delayed = Promise.withResolvers<string>();
  assert.equal(await tryHint(() => delayed.promise), undefined);
  delayed.reject(new Error('late publish failure'));
  await new Promise(resolve => setImmediate(resolve));
});

for (const path of ['jobs/job/cancel', 'projects/p/canvases/c/run']) {
  it('redacts stored diagnostics on terminal replay via ' + path, async () => {
    const job = { id: 'job', runId: 'r', projectId: 'p', canvasId: 'c', nodeId: 'image',
      status: 'failed', errorCode: 'MODEL_TIMEOUT', errorMessage: 'provider record #123' };
    const query = async (sql: string) => ({
      rows: [sql.includes('j.job_id AS id') ? job : { project_id: 'p', owner_member_id: actor.memberId }], rowCount: 1,
    });
    const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
    const bus = { load: async () => ({ steps: [] }), client: { publish: async () => 1 } } as unknown as Transport;
    const app = router();
    app.use('*', async (c, next) => { c.set('actor', actor); c.set('sessionSecret', 'test'); await next(); });
    app.route('/generation', generation(db, bus));
    const res = await app.request('/generation/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quoteId: 'q' }),
    });
    assert.equal(res.status, path.endsWith('/run') ? 202 : 200);
    const result = await res.json() as { jobs?: unknown[] };
    assert.deepEqual(result.jobs?.[0] ?? result, { ...job, errorMessage: null });
  });
}
