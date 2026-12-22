import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { QueueService } from '../../src/infra/queues.ts';
import { handleUploadCommitJob } from '../../src/workers/media-ingest.ts';
import { FakeLibraryFileStore } from './fake-library-store.ts';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { createDbHandle, createDbPool } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import type { PoolClient } from 'pg';
import { createLogger } from '../../src/infra/logger.ts';
import { sweepExpiredUploads } from '../../src/workers/blob-gc.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { createAssetRoutes } from '../../src/routes/assets.ts';
import { AssetLibraryService } from '../../src/services/asset-library-service.ts';
import { createLibraryQuotaGuard } from '../../src/services/library-quota-ledger.ts';
import { MemoryStorage } from './asset-cas-storage-fixture.ts';

const { env: testEnv } = await import('node:process');
const base = testEnv.OPENMOTION_TEST_DATABASE_URL;
const options = { skip: !base };
let connectionString: string;

// The real sweeper scans every workspace. Isolate these races from other test processes.
if (base) {
  const name = 'routes_' + randomUUID().replaceAll('-', '');
  const admin = createDbPool({ connectionString: base, max: 1 });
  before(async () => {
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(base);
    url.pathname = '/' + name;
    connectionString = url.toString();
    await runMigrations({ connectionString });
  });
  after(async () => {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
}

async function fixture(t: TestContext, enforce = true) {
  const handle = createDbHandle({ connectionString });
  const { db, pool } = handle;
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const auth: AuthContext = { workspaceId, userId, role: 'owner', scopes: ['assets:write'], authMode: 'dev', authMethod: 'dev_bypass' };
  t.after(async () => {
    await pool.query('DELETE FROM workspaces WHERE id=$1', [workspaceId]);
    await pool.query('DELETE FROM users WHERE id=$1', [userId]);
    await handle.close();
  });
  await pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES($1,$2,$2)', [userId, userId]);
  await pool.query('INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES($1,$2,$2,$3)', [workspaceId, workspaceId, userId]);
  const config = parseConfig({
    APP_PRODUCT: 'opengame', AUTH_MODE: 'dev', MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: connectionString, REDIS_URL: 'redis://localhost',
    LIBRARY_QUOTA_HARD_BLOCK_ENABLED: String(enforce), LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY: 'fail_closed',
    LIBRARY_QUOTA_TIERS_GIB_JSON: JSON.stringify({ free: 100 / 1024 ** 3 }),
  } as NodeJS.ProcessEnv);
  const storage = new MemoryStorage();
  const queues: Pick<QueueService, 'enqueueMediaIngest'> & Partial<Pick<QueueService, 'mediaIngest'>> = {
    enqueueMediaIngest: async () => ({} as never),
  };
  const assetService = new AssetLibraryService({ db, storage, queues, libraryQuota: createLibraryQuotaGuard({ db, config }) });
  const routes = createAssetRoutes({ assetService, getAuth: () => auth });
  const post = async (path: string, body: object = {}) => routes.request('/uploads/' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const issue = () => post('tickets', { filename: 'a.png', mimeType: 'image/png', sizeBytes: 100, multipart: true });
  const response = await issue();
  assert.equal(response.status, 201, await response.clone().text());
  const { uploadId: id, s3StagingKey: key } = await response.json();
  const complete = () => post(id + '/complete-multipart', { parts: [{ partNumber: 1, etag: 'a' }] });
  const confirm = () => post(id + '/confirm');
  const state = async () => (await pool.query(`SELECT t.state, r.state AS hold,
    CASE WHEN r.state='active' THEN r.reserved_bytes::int ELSE 0 END AS bytes
    FROM upload_tickets t JOIN library_quota_reservations r ON r.workspace_id=t.workspace_id
    AND r.request_id='upload:'||t.id WHERE t.id=$1`, [id])).rows[0];
  const cancel = () => routes.request('/uploads/' + id, { method: 'DELETE' });
  const prepare = () => post(id + '/parts');
  const sweep = () => sweepExpiredUploads({
    db, storage, libraryQuotaHardBlockEnabled: enforce, logger: createLogger(),
    queues: queues.mediaIngest ? { mediaIngest: queues.mediaIngest } : undefined,
  }, { batchSize: 100 });
  return { auth, db, pool, storage, queues, id, key, complete, confirm, issue, state, cancel, prepare, sweep };
}

function waiting(t: TestContext, writer: PoolClient, count: number) {
  return t.waitFor(async () => {
    const result = await writer.query(`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND (
        pg_backend_pid()=ANY(pg_blocking_pids(pid)) OR EXISTS (
          SELECT 1 FROM unnest(pg_blocking_pids(pid)) blocker WHERE pg_backend_pid()=ANY(pg_blocking_pids(blocker))
        ))`);
    assert.equal(result.rowCount, count);
  }, { timeout: 5000, interval: 5 });
}

const released = { state: 'expired', hold: 'released', bytes: 0 };

test('completion queued behind confirmation across expiry returns 410 and frees capacity', options, async t => {
  const { pool, storage, id, key, complete, confirm, state } = await fixture(t);
  const writer = await pool.connect();
  const assembled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  storage.completeMultipartUpload = async () => {
    await storage.putObject(key, 'assembled', 'image/png');
    assembled.resolve();
    await resume.promise;
  };
  try {
    await pool.query("UPDATE upload_tickets SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [id]);
    const first = complete();
    await Promise.race([assembled.promise, first.then(response => assert.fail('Assembly skipped with HTTP ' + response.status))]);
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM upload_tickets WHERE id=$1 FOR UPDATE', [id]);
    const confirming = confirm();
    await waiting(t, writer, 1);
    resume.resolve();
    await waiting(t, writer, 2);
    const deadline = await writer.query('SELECT extract(epoch FROM expires_at-clock_timestamp()) AS seconds FROM upload_tickets WHERE id=$1', [id]);
    assert.ok(Number(deadline.rows[0].seconds) > 0);
    await writer.query('SELECT pg_sleep($1)', [Number(deadline.rows[0].seconds) + 0.02]);
    await writer.query('COMMIT');
    const statuses = [(await first).status, (await confirming).status];
    const afterWait = await state();
    statuses.push((await complete()).status, (await confirm()).status);
    assert.deepEqual({ statuses, afterWait, ticket: await state() }, { statuses: [410, 410, 410, 410], afterWait: released, ticket: released });
    assert.equal(storage.objects.has(key), false);
  } finally {
    resume.resolve();
    await writer.query('ROLLBACK');
    writer.release();
  }
});

test('a 250 ms slow application clock cannot retain capacity after a database expiry', options, async t => {
  const { pool, storage, id, key, complete, issue, state } = await fixture(t);
  assert.equal((await issue()).status, 413);
  storage.completeMultipartUpload = async () => {
    await storage.putObject(key, 'assembled', 'image/png');
    const { rows } = await pool.query(`UPDATE upload_tickets SET expires_at=clock_timestamp()-interval '10 milliseconds'
      WHERE id=$1 RETURNING clock_timestamp() AS now`, [id]);
    t.mock.timers.enable({ apis: ['Date'], now: rows[0].now.getTime() - 250 });
  };
  const status = (await complete()).status;
  t.mock.timers.reset();
  const ticket = await state();
  assert.deepEqual({ status, ticket, next: (await issue()).status }, { status: 410, ticket: released, next: 201 });
});

// Both operations wait on the same row before either is allowed to decide. The two orders
// exercise the initial read as well as the second lock after HEAD, assembly or signing.
const actions = ['complete', 'confirm', 'cancel', 'sweep', 'prepare'] as const;
for (const first of actions) {
  for (const second of actions) {
    if (first === second) continue;
    test(`concurrent ticket operations: ${first} then ${second}`, options, async t => {
      const f = await fixture(t);
      const pair = [first, second];
      if (pair.includes('confirm')) await f.storage.putObject(f.key, 'assembled', 'image/png');
      if (pair.includes('sweep')) {
        await f.pool.query("UPDATE upload_tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.id]);
      }
      const writer = await f.pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('SELECT id FROM upload_tickets WHERE id=$1 FOR UPDATE', [f.id]);
        const a = f[first]();
        await waiting(t, writer, 1);
        const b = f[second]();
        await waiting(t, writer, 2);
        await writer.query('COMMIT');
        const results = await Promise.all([a, b]);
        const current = await f.state();
        const jobs = await f.pool.query("SELECT id FROM jobs WHERE input_payload->>'uploadId'=$1", [f.id]);
        assert.equal(jobs.rowCount, current.state === 'uploaded' ? 1 : 0);
        if (pair.includes('sweep') || pair.includes('cancel')) {
          assert.deepEqual(current, released);
          assert.equal(f.storage.objects.has(f.key), false);
          assert.equal(f.storage.abortedMultiparts.length, 1);
        } else {
          assert.deepEqual(current, { state: pair.includes('confirm') ? 'uploaded' : 'issued', hold: 'active', bytes: 100 });
          assert.equal(f.storage.objects.has(f.key), true);
        }
        for (const [index, result] of results.entries()) {
          const action = pair[index];
          if (!('status' in result)) {
            assert.equal(result.failed, 0);
          } else if (action === 'cancel') {
            assert.equal(result.status, 200);
            assert.equal((await result.json()).aborted, first !== 'sweep');
          } else if (current.state === 'expired') {
            assert.equal(result.status, 410);
          } else if ((action === 'prepare' || action === 'complete') && current.state === 'uploaded') {
            assert.ok([200, 410].includes(result.status));
          } else {
            assert.equal(result.status, action === 'confirm' ? 202 : 200);
          }
        }
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
    });
  }
}

test('observe-only cancellation still removes staging before the ticket write', options, async t => {
  const f = await fixture(t, false);
  const states: string[] = [];
  f.storage.deleteObject = async () => {
    states.push((await f.pool.query('SELECT state FROM upload_tickets WHERE id=$1 FOR UPDATE NOWAIT', [f.id])).rows[0].state);
  };
  assert.equal((await f.cancel()).status, 200);
  assert.deepEqual(states, ['issued']);
  assert.equal((await f.pool.query('SELECT state FROM upload_tickets WHERE id=$1', [f.id])).rows[0].state, 'expired');
  assert.equal(await f.state(), undefined);
});

test('cancellation sees the committed expiry before deleting staging, including a late assembly', options, async t => {
  const f = await fixture(t);
  const observed: string[] = [];
  const remove = f.storage.deleteObject.bind(f.storage);
  f.storage.deleteObject = async key => {
    const result = await f.pool.query('SELECT state FROM upload_tickets WHERE id=$1 FOR UPDATE NOWAIT', [f.id]);
    observed.push(result.rows[0].state);
    await remove(key);
  };
  f.storage.completeMultipartUpload = async () => {
    assert.equal((await f.cancel()).status, 200);
    await f.storage.putObject(f.key, 'late', 'image/png');
  };
  assert.equal((await f.complete()).status, 410);
  assert.deepEqual(observed, ['expired', 'expired']);
  assert.deepEqual(await f.state(), released);
  assert.equal(f.storage.objects.has(f.key), false);
});

test('concurrent confirmations transfer the hold and staging to one job', options, async t => {
  const f = await fixture(t);
  assert.equal((await f.complete()).status, 200);
  const results = await Promise.all([f.confirm(), f.confirm()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 202]);
  const ids = await Promise.all(results.map(async r => (await r.json()).jobId));
  assert.ok(ids[0]);
  assert.equal(ids[0], ids[1]);
  assert.equal((await (await f.cancel()).json()).aborted, false);
  assert.deepEqual(await f.state(), { state: 'uploaded', hold: 'active', bytes: 100 });
  assert.equal(f.storage.objects.has(f.key), true);
});

const redisUrl = testEnv.OPENMOTION_TEST_REDIS_URL;
const withQueue = { skip: !base || !redisUrl, timeout: 30_000 };
const uploaded = { state: 'uploaded', hold: 'active', bytes: 100 };

async function queueFixture(t: TestContext) {
  const f = await fixture(t);
  const connection = new Redis(redisUrl!, { maxRetriesPerRequest: null });
  const queue = new Queue('upload-' + randomUUID(), { connection });
  const enqueue = QueueService.prototype.enqueueMediaIngest.bind({ mediaIngest: queue });
  Object.assign(f.queues, { mediaIngest: queue, enqueueMediaIngest: enqueue });
  t.after(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  });
  assert.equal((await f.complete()).status, 200);
  const job = async () => {
    const { rows } = await f.pool.query("SELECT id, state FROM jobs WHERE input_payload->>'uploadId'=$1", [f.id]);
    assert.equal(rows.length, 1);
    return rows[0] as { id: string; state: string };
  };
  const expire = () => f.pool.query("UPDATE upload_tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.id]);
  const crash = async (input = {}) => {
    const child = fork(new URL('./upload-confirm-crash.ts', import.meta.url), [], { execArgv: [] });
    try {
      const ready = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
      child.send({ connectionString, auth: f.auth, id: f.id, key: f.key, input });
      assert.equal((await ready)[0], 'before-add');
    } finally {
      if (child.exitCode === null && !child.signalCode) {
        const exit = once(child, 'exit');
        child.kill();
        await exit;
      }
    }
    assert.deepEqual(await f.state(), uploaded);
    const { id } = await job();
    assert.equal(await queue.getJob(id), undefined);
    return id;
  };
  return { ...f, queue, connection, enqueue, job, expire, crash };
}

test('a lost BullMQ receipt preserves the uploaded ticket, job and staging', withQueue, async t => {
  const f = await queueFixture(t);
  f.queues.enqueueMediaIngest = async (...args) => {
    await f.enqueue(...args);
    throw new Error('Lost response after Redis accepted the job');
  };
  assert.equal((await f.confirm()).status, 500);
  const job = await f.job();
  assert.ok(await f.queue.getJob(job.id));
  assert.deepEqual({ ticket: await f.state(), job: job.state, staged: f.storage.objects.has(f.key) },
    { ticket: uploaded, job: 'queued', staged: true });
  await f.expire();
  await f.sweep();
  assert.deepEqual(await f.state(), uploaded);
  assert.equal(f.storage.objects.has(f.key), true);
});

test('retry after process exit restores the original BullMQ job and confirmation inputs', withQueue, async t => {
  const f = await queueFixture(t);
  const input = { name: 'Original', parentVersionId: randomUUID(), requestId: randomUUID(), expectedSha256: 'a'.repeat(64) };
  const id = await f.crash(input);
  const responses = await Promise.all([f.confirm(), f.confirm()]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).jobId, id);
  }
  const queued = await f.queue.getJob(id);
  assert.ok(queued);
  assert.equal(await f.queue.count(), 1);
  for (const [key, value] of Object.entries(input)) assert.equal(queued.data[key], value);
  assert.equal(queued.data.userId, f.auth.userId);
  assert.equal(queued.data.uploadId, f.id);
});

test('sweep after process exit frees the hold only after a definitive queue miss', withQueue, async t => {
  const f = await queueFixture(t);
  await f.crash();
  await f.expire();
  const getJob = f.queue.getJob.bind(f.queue);
  f.queue.getJob = async () => { throw new Error('Redis unavailable'); };
  await f.sweep();
  assert.deepEqual(await f.state(), uploaded);
  assert.equal(f.storage.objects.has(f.key), true);
  f.queue.getJob = getJob;
  await f.sweep();
  assert.deepEqual({ ticket: await f.state(), staged: f.storage.objects.has(f.key), next: (await f.issue()).status },
    { ticket: released, staged: false, next: 201 });
  assert.equal((await f.job()).state, 'failed');
  assert.equal((await f.confirm()).status, 410);
});

test('a late assembly returns 410 when confirmation has already taken ownership', options, async t => {
  const f = await fixture(t);
  f.storage.completeMultipartUpload = async () => {
    await f.storage.putObject(f.key, 'assembled', 'image/png');
    assert.equal((await f.confirm()).status, 202);
  };
  assert.equal((await f.complete()).status, 410);
  assert.deepEqual(await f.state(), uploaded);
  assert.equal(f.storage.objects.has(f.key), true);
});

test('an active BullMQ consumer owns staging while a lost receipt, retries and a sweep race', withQueue, async t => {
  const f = await queueFixture(t);
  const library = new FakeLibraryFileStore();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const read = f.storage.getObjectStream.bind(f.storage);
  f.storage.getObjectStream = async (...args) => {
    started.resolve();
    await resume.promise;
    return read(...args);
  };
  let runs = 0;
  const worker = new Worker(f.queue.name, async job => {
    runs++;
    return handleUploadCommitJob({
      db: f.db, storage: f.storage, library, workerId: 'consumer', logger: createLogger(),
      eventBus: { publish: async () => 1 },
      probeMedia: async () => ({ modality: 'image', mimeType: 'image/jpeg', extension: 'jpg', sizeBytes: 13 }),
      generateThumbnailBuffer: async () => null,
    }, job.data);
  }, { connection: f.connection });
  const completed = Promise.withResolvers<void>();
  worker.on('completed', () => completed.resolve());
  worker.on('failed', (_job, error) => completed.reject(error));
  f.queues.enqueueMediaIngest = async (...args) => {
    await f.enqueue(...args);
    throw new Error('Receipt lost');
  };
  try {
    assert.equal((await f.confirm()).status, 500);
    f.queues.enqueueMediaIngest = f.enqueue;
    await Promise.race([started.promise, completed.promise]);
    await f.expire();
    await Promise.all([f.sweep(), f.confirm(), f.confirm()]);
    assert.deepEqual(await f.state(), { ...uploaded, state: 'processing' });
    assert.equal(f.storage.objects.has(f.key), true);
    resume.resolve();
    await completed.promise;
    assert.equal((await f.confirm()).status, 200);
    assert.equal(runs, 1);
    assert.equal(library.files.size, 1);
    assert.equal((await f.pool.query('SELECT id FROM asset_versions WHERE workspace_id=$1', [f.auth.workspaceId])).rowCount, 1);
    assert.deepEqual(await f.state(), { state: 'committed', hold: 'committed', bytes: 0 });
    assert.equal(f.storage.objects.has(f.key), false);
  } finally {
    resume.resolve();
    await worker.close();
  }
});

test('a sweep cannot mistake an in-flight retry for a missing job', withQueue, async t => {
  const f = await queueFixture(t);
  const id = await f.crash();
  await f.expire();
  const beforeAdd = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.queues.enqueueMediaIngest = async (...args) => {
    beforeAdd.resolve();
    await resume.promise;
    return f.enqueue(...args);
  };
  const retry = f.confirm();
  try {
    await beforeAdd.promise;
    assert.equal((await f.sweep()).swept, 0);
    assert.deepEqual(await f.state(), uploaded);
    assert.ok(f.storage.objects.has(f.key));
  } finally {
    resume.resolve();
  }
  assert.equal((await retry).status, 200);
  assert.ok(await f.queue.getJob(id));
});

test('a retry queued behind a confirmed miss observes the committed expiry', withQueue, async t => {
  const f = await queueFixture(t);
  const id = await f.crash();
  await f.expire();
  const lookup = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const getJob = f.queue.getJob.bind(f.queue);
  f.queue.getJob = async jobId => {
    lookup.resolve();
    await resume.promise;
    return getJob(jobId);
  };
  const sweep = f.sweep();
  await lookup.promise;
  const retry = f.confirm();
  try {
    await t.waitFor(async () => {
      const locks = await f.pool.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`);
      assert.ok(locks.rowCount);
    }, { interval: 5, timeout: 1500 });
  } finally {
    resume.resolve();
  }
  assert.equal((await sweep).swept, 1);
  assert.equal((await retry).status, 410);
  assert.equal(await getJob(id), undefined);
  assert.deepEqual(await f.state(), released);
});
