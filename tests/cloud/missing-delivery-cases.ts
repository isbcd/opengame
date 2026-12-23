import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { DbHandle } from '../../src/db/client.ts';
import type { QueueService } from '../../src/infra/queues.ts';
import { jobChannel, projectChannel } from '../../src/infra/redis.ts';
import { createStudioRenderRoutes } from '../../src/studio/routes/render.ts';
import { processBlobGcJob } from '../../src/workers/blob-gc.ts';
import { SILENT_LOGGER as logger } from './media-queue-test-helpers.ts';
import { InMemoryStorage } from './worker-media-fixtures.ts';

export async function testMissingDeliveries(t: TestContext, handle: DbHandle, auth: AuthContext,
  old: QueueService, queues: QueueService, peer: QueueService) {
  const { db, pool } = handle;
  const { workspaceId, userId } = auth;
  const sessionId = randomUUID(), projectId = randomUUID(), versionId = randomUUID();
  await pool.query("insert into sessions(id,workspace_id,title) values($1,$2,'test')", [sessionId, workspaceId]);
  await pool.query(`insert into projects(id,workspace_id,session_id,title,revision,current_version_id,owner_user_id)
    values($1,$2,$3,'test',$4,$5,$6)`, [projectId, workspaceId, sessionId, 'b'.repeat(64), versionId, userId]);
  const read = async (id: string) => (await pool.query(
    'select state,error_code,failure_stage,terminal_at,xmin::text from jobs where id=$1', [id],
  )).rows[0];
  const post = async (service: QueueService, requestId: string) => {
    const app = createStudioRenderRoutes({ db, queues: service, resolveAuth: async () => ({
      ...auth, scopes: ['exports:write', 'projects:read'],
    }) } as unknown as Parameters<typeof createStudioRenderRoutes>[0]);
    const response = await app.request('/api/projects/' + projectId + '/render', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, format: 'mp4' }),
    });
    assert.equal(response.status, 200);
    return await response.json() as { id: string; state: string; replayed?: boolean };
  };
  await t.test('a missing export fails once and a new Studio request can export again', async () => {
    const notices: string[] = [];
    const request = randomUUID();
    const { id } = await post(old, request);
    const scan = async (service: QueueService) => {
      const deps = { db, storage: new InMemoryStorage(), queues: service, mediaGenerate: service.mediaGenerate, logger,
        eventBus: { async publish(channel: string) {
          notices.push(channel + ':' + (await read(id)).state);
          return 1;
        } } };
      await processBlobGcJob(deps, 'reconcile_media_queue', {});
    };
    assert.ok(await old.renderExport.getJob(id));
    assert.equal(await queues.renderExport.getJob(id), undefined);
    await scan(queues);
    assert.equal((await read(id)).state, 'queued');
    await pool.query("update jobs set updated_at=now()-interval '61 minutes' where id=$1", [id]);
    await Promise.all([scan(queues), scan(peer)]);
    const failed = await read(id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error_code, 'QUEUE_ENQUEUE_FAILED');
    assert.equal(failed.failure_stage, 'enqueue');
    assert.ok(failed.terminal_at);
    await scan(peer);
    assert.deepEqual(await read(id), failed);
    assert.deepEqual(notices.sort(), [jobChannel(id) + ':failed', projectChannel(workspaceId, projectId) + ':failed'].sort());
    assert.equal((await post(queues, request)).state, 'failed');
    assert.equal(await queues.renderExport.getJob(id), undefined);
    const retry = await post(queues, randomUUID());
    assert.notEqual(retry.id, id);
    assert.equal(await queues.renderExport.getJobState(retry.id), 'prioritized');
    await (await queues.renderExport.getJob(retry.id))!.remove();
  });
}
