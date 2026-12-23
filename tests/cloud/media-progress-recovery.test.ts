import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { DisklessStudioDeps } from '../../src/studio/context.ts';
import { createStudioMediaRoutes } from '../../src/studio/routes/media.ts';

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const id = randomUUID(), workspaceId = randomUUID();
  const row = { id, workspaceId, state: 'running', stage: 'saving', progress: 42 };
  const queries: string[] = [];
  let read: () => Promise<unknown[]> = async () => [row];
  let publish!: (message: unknown) => void;
  const unsubscribe = t.mock.fn(async () => {});
  const deps = {
    resolveAuth: () => ({ workspaceId, scopes: ['projects:read'], role: 'owner' }),
    db: { select: () => ({ from: () => ({ where: (condition: SQL) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      assert.deepEqual(params, [workspaceId, id]);
      queries.push(sql);
      return read();
    } }) }) },
    eventBus: { subscribe: async (_channel: string, listener: typeof publish) => {
      publish = listener;
      return unsubscribe;
    } },
  } as unknown as DisklessStudioDeps;
  const app = createStudioMediaRoutes(deps);
  const path = app.routes.find(route => route.path.endsWith('/media-jobs/:jobId/progress'))!.path;
  const response = await app.request(path.replace(':jobId', id));
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const chunks: string[] = [];
  const stream = (async () => {
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      chunks.push(part.value);
    }
  })();
  await setImmediate();
  const events = () => chunks.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const tick = async () => { t.mock.timers.tick(20_000); await setImmediate(); };
  t.after(async () => { await reader.cancel(); await stream; });
  return { id, workspaceId, queries, reader, unsubscribe, publish, events, tick, setRead(fn: typeof read) { read = fn; } };
}

for (const state of ['completed', 'failed', 'cancelled']) {
  it(`recovers a missing ${state} event at the next heartbeat and stops reading`, async t => {
    const f = await fixture(t);
    const row = { state, progress: 100, stage: state, resultJson: { ok: true }, errorMessage: null };
    f.setRead(async () => [row]);
    await f.tick();
    assert.equal(f.events().length, 2);
    assert.deepEqual(f.events()[1], { jobId: f.id, state, progress: 100, stage: state, result: { ok: true }, error: null });
    assert.equal(f.unsubscribe.mock.callCount(), 1);
    await f.tick();
    assert.equal(f.queries.length, 2);
    assert.equal(f.queries[0], f.queries[1]);
  });
}

it('keeps a single read in flight and lets a live terminal event win the race', async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<unknown[]>();
  f.setRead(() => pending.promise);
  await f.tick();
  await f.tick();
  assert.equal(f.queries.length, 2);
  f.publish({ workspaceId: randomUUID(), state: 'failed' });
  f.publish({ workspaceId: f.workspaceId, state: 'completed' });
  pending.resolve([{ state: 'failed' }]);
  await setImmediate();
  assert.deepEqual(f.events().map(e => e.state), ['running', 'completed']);
  assert.equal(f.unsubscribe.mock.callCount(), 1);
});

it('recovers after a read error and closes without disclosing missing or deleted rows', async t => {
  const f = await fixture(t);
  f.setRead(async () => { throw new Error('temporary'); });
  await f.tick();
  f.setRead(async () => [{ state: 'running' }]);
  await f.tick();
  f.setRead(async () => []);
  await f.tick();
  assert.equal(f.events().length, 1);
  assert.equal(f.queries.length, 4);
  assert.match(f.queries[0], /deleted_at.*is null/i);
  assert.equal(f.unsubscribe.mock.callCount(), 1);
});

it('stops checks on client disconnect and ignores late results', async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<unknown[]>();
  f.setRead(() => pending.promise);
  await f.tick();
  await f.reader.cancel();
  await setImmediate();
  pending.resolve([{ state: 'completed' }]);
  await f.tick();
  assert.equal(f.events().length, 1);
  assert.equal(f.queries.length, 2);
  assert.equal(f.unsubscribe.mock.callCount(), 1);
});
