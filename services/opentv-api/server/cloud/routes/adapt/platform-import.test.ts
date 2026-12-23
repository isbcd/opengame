import assert from 'node:assert/strict';
import dns, { lookup } from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { it, type TestContext } from 'node:test';
import type { Pool } from 'pg';
import { digest } from '../../auth/amr.ts';
import { router } from '../projects/common.ts';
import { adapt } from './index.ts';
import type { Ticket } from './jobs.ts';

const url = 'https://www.bilibili.com/video/BV1xx411c7mD?p=2';

function fakeDns(t: TestContext) {
  const resolve = t.mock.method(dns, 'lookup', async (host: string) => {
    const records = [{ address: '8.8.8.8', family: 4 }];
    if (host === 'mixed.bilibili.com') records.push({ address: '127.0.0.1', family: 4 });
    return records;
  });
  syncBuiltinESMExports();
  t.after(() => { resolve.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(lookup, resolve);
  return resolve.mock;
}

function fixture(enabled?: boolean) {
  const tickets: Ticket[] = [];
  const actor = { workspaceId: 'ws', memberId: 'alice', appUserId: 'alice', writable: true, role: 'owner' };
  const rows = new Map<string, { source_id: string; source_text: string; run_id: string; status: string }>();
  const query = async (sql: string, params: string[] = []) => {
    if (sql.includes('INSERT INTO tv_adapt_sources')) {
      rows.set(params[4], { source_id: params[1], source_text: params[5], run_id: '', status: 'queued' });
    }
    if (sql.includes('SELECT DISTINCT ON')) return { rows: params[1] == null ? [...rows.values()] : rows.has(params[1]) ? [rows.get(params[1])] : [] };
    const row = [...rows.values()].find(r => r.source_id === params[1]);
    if (sql.includes('FROM tv_adapt_sources')) return { rows: row ? [row] : [] };
    if (sql.includes('INSERT INTO tv_adapt_runs')) row!.run_id = params[2];
    if (sql.includes('UPDATE tv_adapt_sources')) row!.source_text = params[2];
    if (sql.includes('FROM tv_jobs')) return { rows: [{ status: 'queued' }] };
    return { rows: [] };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  const app = router();
  app.use('*', async (c, next) => {
    c.set('actor', actor);
    c.set('sessionSecret', 'test');
    await next();
  });
  app.route('/remake', adapt(db, async ticket => { tickets.push(ticket); }, undefined, false, enabled));
  const post = (path: string, data: object) => app.request('/remake/adapt/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  return { app, post, tickets, actor, rows };
}

it('keeps platform imports disabled by default while preserving direct file links and their cache keys', async t => {
  const dns = fakeDns(t);
  const { app, post, tickets, rows } = fixture();
  const response = await app.request('/remake/capabilities');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { ytDlp: false, platformImport: false, directMp4Url: true, s3DirectUpload: true, asyncJobs: true });
  for (const op of ['lookup', 'analyze']) assert.equal((await post(op, { videoUrl: url })).status, 422);
  assert.equal(dns.callCount(), 0);
  for (const ext of ['mp4', 'mov', 'webm']) {
    const videoUrl = 'https://media.example/test.' + ext;
    assert.equal((await post('analyze', { videoUrl })).status, 202);
    assert.ok(rows.has(digest(JSON.stringify(['direct_url', videoUrl, 0, undefined]))));
  }
  assert.equal(tickets.length, 3);
});

it('checks the platform allowlist, DNS, credentials and length on both routes before queueing', async t => {
  fakeDns(t);
  const { post, tickets } = fixture(true);
  for (const op of ['lookup', 'analyze']) {
    for (const videoUrl of ['https://bilibili.com.example/test', 'https://mixed.bilibili.com/test',
      'https://user@youtu.be/id', 'ftp://b23.tv/test', 'https://b23.tv:22/test', 'https://b23.tv:8080/test', 'https://b23.tv:80/test']) {
      assert.equal((await post(op, { videoUrl })).status, 422);
    }
    assert.equal((await post(op, { videoUrl: url + 'x'.repeat(8192) })).status, 400);
  }
  assert.equal(tickets.length, 0);
});

it('passes the platform URL to the Adapt worker and only reuses the same member import', async t => {
  fakeDns(t);
  const { app, post, tickets, actor, rows } = fixture(true);
  const caps = await (await app.request('/remake/capabilities')).json();
  assert.equal(caps.platformImport, true);
  assert.equal(caps.ytDlp, true);
  const input = { videoUrl: url + '#fragment', startSec: 15, endSec: 30 };
  assert.equal((await post('lookup', input)).status, 404);
  assert.equal((await post('analyze', input)).status, 202);
  assert.equal(tickets[0].ref?.videoUrl, url);
  assert.equal(tickets[0].kind, 'adapt_analyze');
  // A pending job can be resumed by analyze but must not be advertised as a completed analysis.
  assert.equal((await post('lookup', { ...input, videoUrl: url })).status, 404);
  assert.equal((await post('lookup', { ...input, startSec: 5 })).status, 404);
  assert.equal((await (await post('analyze', input)).json()).jobId, tickets[0].jobId);
  assert.equal(tickets.length, 1);
  const [sourceKey] = rows.keys();
  assert.ok(sourceKey.length <= 256);
  assert.ok(!rows.get(sourceKey)!.source_text.includes(url));
  const row = rows.get(sourceKey)!;
  assert.equal(JSON.parse(row.source_text).analysis.sourceTitle, 'www.bilibili.com · BV1xx411c7mD');
  assert.ok(!row.source_text.includes('?p=2'));
  row.status = 'analyzed';
  assert.equal((await post('lookup', { sourceKey })).status, 200);
  assert.equal((await fixture().post('lookup', { sourceKey })).status, 404);
  actor.memberId = actor.appUserId = 'bob';
  assert.equal((await post('lookup', input)).status, 404);
  assert.equal((await post('lookup', { sourceKey })).status, 404);
  assert.equal((await post('analyze', input)).status, 202);
  assert.equal(tickets.length, 2);
});

it('keeps failed or cancelled imports out of history, lookups and the legacy analysis screen', async t => {
  fakeDns(t);
  const { app, post, tickets, rows } = fixture(true);
  await post('analyze', { videoUrl: url });
  const [row] = rows.values();
  for (const status of ['failed', 'cancelled', 'queued', 'running']) {
    row.status = status;
    assert.deepEqual(await (await app.request('/remake/adapt/sessions')).json(), { sessions: [] });
    assert.equal((await post('lookup', { videoUrl: url })).status, 404);
    assert.equal((await app.request('/remake/adapt/' + row.source_id)).status, 409);
  }
  row.status = 'failed';
  assert.equal((await post('analyze', { videoUrl: url })).status, 202);
  assert.equal(tickets.length, 2);
});
