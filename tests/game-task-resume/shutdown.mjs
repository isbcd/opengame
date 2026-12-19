import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Redis } from 'ioredis';
import { amrPilotSessionCacheKey } from '../../src/auth/session.ts';
import { local, startContainer } from './local.mjs';

async function fullApi(t, fixture, redis, label) {
  const { port, dir, pilotUrl } = fixture;
  const child = fork(new URL('./api-replica.mjs', import.meta.url), [port, join(dir, label), redis, pilotUrl], {
    env: { TMPDIR: dir, HOME: dir, PILOT_URLS: pilotUrl }, execArgv: [], silent: true,
  });
  const trace = [];
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  child.stdout.resume();
  child.on('message', entry => { if (entry.event) trace.push(entry); });
  const exit = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGKILL');
    await exit;
    t.diagnostic(JSON.stringify({ label, pid: child.pid, trace, duplicateHeaders: errors.includes('ERR_HTTP_HEADERS_SENT') }));
  });
  const ready = await Promise.race([once(child, 'message'), exit]);
  if (!ready[0]?.port) throw new Error('API startup failed');
  return { select: () => fixture.select(ready[0].port), child, exit, trace, duplicateHeaders: () => errors.includes('ERR_HTTP_HEADERS_SENT') };
}

for (const drain of [false, true]) test(drain ? 'full API SIGTERM' : 'full API control', { timeout: 170000 }, async t => {
  const f = await local(t);
  const name = 'game-redis-' + randomUUID();
  const redis = await startContainer(name, 6379, ['redis:7-alpine']);
  t.after(() => execFileSync('docker', ['rm', '-f', name]));
  const cache = new Redis(Number(redis), '127.0.0.1');
  await cache.set(amrPilotSessionCacheKey(f.owner.tokenHash), JSON.stringify({ actor: 'synthetic', workspace: 'test' }));
  await cache.quit();
  await f.query("UPDATE workspaces SET external_workspace_id='test' WHERE id=$1", [f.workspaceId]);
  const [a, b] = await Promise.all(['A', 'B'].map(label => fullApi(t, f, redis, label)));
  t.after(() => {
    for (const api of [a, b]) {
      assert.equal(api.duplicateHeaders(), false);
      assert.ok(api.trace.every(item => !['writeHead', 'Connection'].includes(item.event) || !item.sent));
    }
  });
  a.select();
  const task = 'shutdown';
  const data = { intent: 'game', requestId: task, turn: { requestId: task, text: 'Build a game' } };
  const create = await f.send('?taskResume=1', data, { 'x-synthetic-id': 'create' });
  const start = await create.json();
  assert.equal(create.status, 200, start.code || start.error);
  const id = start.conversation.id;
  const input = await f.pilot.waitForInput('og-turn:' + id + ':' + task);
  const body = JSON.stringify(data);
  const post = request(f.origin + '/cloud-api/super-agent/chats?taskResume=1', { method: 'POST', headers: {
    origin: 'http://game.invalid', cookie: f.owner.cookie, 'content-type': 'application/json',
    'content-length': Buffer.byteLength(body), 'x-synthetic-id': 'duplicate',
  } });
  const response = once(post, 'response');
  const started = new Promise(resolve => a.child.on('message', m => { if (m.request === 'duplicate') resolve(); }));
  post.write(body.slice(0, -1));
  await started;
  const outfile = join(f.dir, 'transport.mjs');
  await build({ entryPoints: ['studio/src/super-agent/gameTaskStream.ts'], bundle: true, format: 'esm', platform: 'node', outfile });
  const { followGameTask } = await import(outfile);
  const browser = globalThis.fetch;
  t.after(() => { globalThis.fetch = browser; });
  const calls = [];
  const raw = [];
  globalThis.fetch = async (path, options) => {
    const cursor = options.headers['Last-Event-ID'];
    const r = await browser(f.origin + path, { ...options, headers: { ...options.headers, cookie: f.owner.cookie,
      'x-synthetic-id': 'events-' + calls.length } });
    calls.push([cursor, r.status]);
    raw.push(r.clone().text());
    return r;
  };
  let duplicate;
  const applied = [];
  const result = await followGameTask(id, task, AbortSignal.timeout(90000), chat => {
    applied.push(chat);
    if (duplicate) return;
    duplicate = (async () => {
      if (drain) {
        b.select();
        a.child.kill('SIGTERM');
        await raw[0];
      }
      post.end(body.slice(-1));
      const [reply] = await response;
      reply.resume();
      assert.equal(reply.statusCode, 200);
      if (drain) assert.equal((await a.exit)[0], 0);
      input.complete = true;
    })();
  });
  await duplicate;
  const chunks = await Promise.all(raw);
  assert.equal(result, 'terminal');
  assert.ok(chunks.every(chunk => chunk.endsWith('\n\n')));
  const frames = chunks.map(chunk => chunk.split('\n\n').filter(part => part.startsWith('id:')).map(part =>
    JSON.parse(part.split('\ndata: ')[1])));
  assert.equal(frames[0].at(-1).terminal, !drain);
  const seen = frames.flat();
  assert.deepEqual(seen.map(e => e.seq), seen.map((_, i) => i + 1));
  assert.equal(seen.at(-1).terminal, true);
  assert.equal(applied.at(-1).messages.at(-1).text, 'Synthetic final ✓');
  assert.equal(applied.filter(chat => chat.state === 'idle').length, 1);
  assert.deepEqual(calls, drain ? [['0', 200], [String(frames[0].at(-1).seq), 200]] : [['0', 200]]);
  for (const api of [a, b]) {
    assert.ok(api.trace.some(item => item.event === 'RESPONSE_ALREADY_SENT' && item.sent) || (!drain && api === b));
  }
  b.select();
  const snapshot = await f.send('/' + id + '?taskId=' + task, null, { 'x-synthetic-id': 'snapshot' });
  assert.deepEqual(await snapshot.json(), seen.at(-1));
  assert.equal(f.pilot.submitted.length, 1);
  assert.equal(f.pilot.charges.length, 1);
  assert.ok(!input.cancelled);
  t.diagnostic(JSON.stringify({ drain, calls, frames: frames.map(events => events.map(e => e.seq)),
    terminal: frames.map(events => events.at(-1).terminal), state: applied.at(-1).state, charges: f.pilot.charges }));
});
