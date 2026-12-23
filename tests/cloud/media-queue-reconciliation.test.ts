import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Worker } from 'bullmq';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { MediaGenerateJobName } from '../../src/contracts/jobs.ts';
import { createDbHandle } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { createCloudMediaJobsPort } from '../../src/entrypoints/api.ts';
import { QueueService, validateMediaGeneratePayload } from '../../src/infra/queues.ts';
import { createRedisClient } from '../../src/infra/redis.ts';
import { processMediaGenerateJob, type MediaGenerateDeps, type PlatformModelGateway } from '../../src/workers/media-generate.ts';
import { MEDIA_RECONCILE_BATCH_SIZE, reconcileMediaQueue } from '../../src/workers/media-queue-reconciliation.ts';
import { FakeLibraryFileStore } from './fake-library-store.ts';
import { SILENT_LOGGER as logger } from './media-queue-test-helpers.ts';
import { InMemoryStorage } from './worker-media-fixtures.ts';

// RUN_MEDIA_FAILOVER_TEST=1 node --test tests/cloud/media-queue-reconciliation.test.ts
test('media dispatch after Redis promotion', { skip: process.env.RUN_MEDIA_FAILOVER_TEST !== '1' }, async (t) => {
  const project = 'media-' + randomUUID();
  const compose = (...args: string[]) => execFileSync('docker', [
    'compose', '-p', project, '-f', 'tests/cloud/fixtures/media-failover.yml', ...args,
  ], { encoding: 'utf8', timeout: 60_000 }).trim();
  const address = (service: string, port = '6379') => compose('port', service, port);
  try {
    compose('up', '-d', '--wait');
    const connectionString = `postgres://postgres@${address('db', '5432')}/postgres`;
    await runMigrations({ connectionString });
    const handle = createDbHandle({ connectionString });
    const { db, pool } = handle;
    const oldUrl = 'redis://' + address('primary');
    const promotedUrl = 'redis://' + address('replica');
    const primary = createRedisClient(oldUrl);
    const replica = createRedisClient(promotedUrl);
    const old = new QueueService(oldUrl);
    const workspaceId = randomUUID();
    const userId = randomUUID();
    const auth: AuthContext = { workspaceId, userId, authMode: 'dev', authMethod: 'dev_bypass', role: 'owner', scopes: [], entry: 'web' };
    await pool.query("insert into users(id,oidc_sub,display_name) values ($1,$2,'Test')", [userId, userId]);
    await pool.query("insert into workspaces(id,slug,name,owner_user_id) values ($1,$2,'Test',$3)", [workspaceId, workspaceId, userId]);
    await pool.query("insert into workspace_members(workspace_id,user_id,role) values ($1,$2,'owner')", [workspaceId, userId]);

    await old.mediaGenerate.waitUntilReady();
    await primary.set('barrier', '1');
    assert.equal(await primary.wait(1, 5_000), 1);
    assert.equal(await replica.get('barrier'), '1');
    await replica.replicaof('NO', 'ONE');
    const queues = new QueueService(promotedUrl);
    const queue = queues.mediaGenerate;
    const peer = new QueueService(promotedUrl);
    const worker = new Worker(queue.name, null, { connection: { url: promotedUrl }, autorun: false });
    const calls = { reserve: 0, submit: 0, polls: [] as string[] };
    const gateway: PlatformModelGateway & { mode: 'mock' } = { mode: 'mock',
      providerId: 'opendesign',
      async listMediaModels() { return []; },
      async uploadReference() { throw new Error('Unexpected upload'); },
      async downloadOutput() { throw new Error('Unexpected download'); },
      async submitTask() { calls.submit++; return { remoteTaskId: randomUUID() }; },
      async pollTask(_, { remoteTaskId }) {
        calls.polls.push(remoteTaskId);
        return { remoteTaskId, status: 'succeeded', outputs: [{ inlineBytes: Buffer.from('test'), mimeType: 'image/png', sizeBytes: 4 }] };
      },
    };
    const eventBus = { publish: async () => 1, subscribe: async () => async () => {} };
    const deps: MediaGenerateDeps = {
      db, gateway, eventBus, logger, workerId: randomUUID(), storage: new InMemoryStorage(), library: new FakeLibraryFileStore(),
      probeMedia: async () => ({ modality: 'image', mimeType: 'image/png', extension: 'png', sizeBytes: 4, width: 16, height: 16 }),
    };
    const port = createCloudMediaJobsPort({
      db, gateway, eventBus, queues: old, consoleUrl: '',
      assets: { libraryQuota: {
        settings: { hardBlockEnabled: false },
        async reserveGeneration() { calls.reserve++; return false; },
      } } as unknown as Parameters<typeof createCloudMediaJobsPort>[0]['assets'],
    });
    const input = () => ({
      requestId: randomUUID(), prompt: 'test', modality: 'image', modelId: 'mock-image-1', mode: 'text-to-image', parameters: {},
    });
    const submit = async (request = input()) => ((await port.submitGeneration(auth, request)).job as { id: string }).id;
    const age = async (id: string) => pool.query("update jobs set updated_at = now() - interval '3 hours' where id = $1", [id]);
    const read = async (id: string) => (await pool.query('select state, remote_id, deleted_at from jobs where id = $1', [id])).rows[0];
    const sweep = (service = queues) => reconcileMediaQueue(db, service.mediaGenerate, logger);
    const take = async (id: string) => {
      const token = randomUUID();
      const job = await worker.getNextJob(token, { block: false });
      assert.ok(job);
      assert.equal(job.id, id);
      const name = job.name as MediaGenerateJobName;
      return { job, token, async run() {
        const result = await processMediaGenerateJob(deps, name, validateMediaGeneratePayload(name, job.data));
        await job.moveToCompleted(result, token, false);
        return result;
      } };
    };

    try {
      await t.test('an isolated primary accepts a job missing on the promoted replica and replay cannot dispatch it', async () => {
        const request = input();
        const id = await submit(request);
        assert.ok(await old.mediaGenerate.getJob(id));
        assert.equal((await port.submitGeneration(auth, request)).replayed, true);
        assert.equal((await read(id)).state, 'queued');
        assert.equal(await queue.getJob(id), undefined);
        assert.equal((await sweep()).scanned, 0);
        await age(id);
        const results = await Promise.all([sweep(), sweep(peer), sweep()]);
        assert.equal(results.reduce((n, r) => n + r.requeued, 0), 1);
        assert.equal((await sweep()).present, 1);
        const delivery = await take(id);
        assert.equal((await sweep()).present, 1);
        await delivery.run();
        assert.equal((await read(id)).state, 'completed');
        assert.equal((await sweep()).scanned, 0);
        assert.equal(calls.reserve, 1);
        assert.equal(calls.submit, 1);
        assert.equal(calls.polls.length, 1);
      });
    } finally {
      await worker.close();
      await Promise.all([queues.close(), peer.close(), old.close(), primary.quit(), replica.quit(), handle.close()]);
    }
  } finally {
    compose('down', '-v');
  }
});
