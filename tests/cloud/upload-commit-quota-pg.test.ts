import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { mediaIngestAttempt } from '../../src/workers/upload-claim.ts';
import { QueueService } from '../../src/infra/queues.ts';
import { handleUploadCommitJob } from '../../src/workers/media-ingest.ts';
import { FakeLibraryFileStore } from './fake-library-store.ts';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { createDbHandle, createDbPool } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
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
  const library = new FakeLibraryFileStore();
  const queues: Pick<QueueService, 'enqueueMediaIngest'> & Partial<Pick<QueueService, 'hasUploadCommit'>> = {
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
  const hold = async () => (await pool.query(`SELECT t.state, r.state AS hold,
    CASE WHEN r.state='active' THEN r.reserved_bytes::int ELSE 0 END AS bytes
    FROM upload_tickets t JOIN library_quota_reservations r ON r.workspace_id=t.workspace_id
    AND r.request_id='upload:'||t.id WHERE t.id=$1`, [id])).rows[0];
  const cancel = () => routes.request('/uploads/' + id.toUpperCase(), { method: 'DELETE' });
  const prepare = () => post(id + '/parts');
  const sweep = () => sweepExpiredUploads({
    db, storage, library, libraryQuotaHardBlockEnabled: enforce, logger: createLogger(),
  }, { batchSize: 100 });
  return { auth, db, pool, storage, library, queues, id, key, post, complete, confirm, issue, hold, cancel, prepare, sweep };
}


async function ingestFixture(t: TestContext, enforce: boolean) {
  const f = await fixture(t, enforce);
  const { workspaceId } = f.auth;
  const deps = {
    db: f.db, storage: f.storage, library: f.library, workerId: 'consumer', logger: createLogger(),
    libraryQuotaHardBlockEnabled: enforce, isFinalAttempt: false,
    eventBus: { publish: async () => 1 },
    probeMedia: async () => ({ modality: 'image' as const, mimeType: 'image/jpeg', extension: 'jpg', sizeBytes: 100 }),
    generateThumbnailBuffer: async () => null,
  };
  const deliver = async (id: string, key: string, byte: number) => {
    await f.storage.putObject(key, Buffer.alloc(100, byte), 'image/jpeg');
    const response = await f.post(id + '/confirm');
    assert.equal(response.status, 202);
    const { jobId } = await response.json();
    const payload = { workspaceId, uploadId: id, jobId, purpose: 'library_asset' as const, name: byte + '.jpg' };
    const run = (recoveringStalledUpload = false) => handleUploadCommitJob({ ...deps, recoveringStalledUpload }, payload);
    return { jobId, payload, run };
  };
  const first = await deliver(f.id, f.key, 1);
  const expire = () => f.pool.query("UPDATE upload_tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.id]);
  const lapse = () => f.pool.query("UPDATE library_quota_reservations SET expires_at=clock_timestamp() WHERE workspace_id=$1", [workspaceId]);
  const replace = async () => {
    const response = await f.issue();
    assert.equal(response.status, 201);
    const { uploadId, s3StagingKey } = await response.json();
    return deliver(uploadId, s3StagingKey, 2);
  };
  const job = async () => (await f.pool.query(
    'SELECT state, error_code, terminal_at, started_at FROM jobs WHERE id=$1', [first.jobId])).rows[0];
  const check = async (bytes: number) => {
    const { rows: [row] } = await f.pool.query(`SELECT
      (SELECT coalesce(sum(size_bytes),0)::int FROM asset_versions WHERE workspace_id=$1) AS versions,
      (SELECT coalesce(sum(size_bytes),0)::int FROM library_quota_ledger WHERE workspace_id=$1 AND state IN ('active','trash')) AS ledger,
      (SELECT count(*)::int FROM library_quota_reservations WHERE workspace_id=$1 AND state='active' AND expires_at>now()) AS holds`, [workspaceId]);
    assert.deepEqual(row, { versions: bytes, ledger: bytes, holds: 0 });
    assert.equal(f.library.files.size, bytes / 100);
    assert.equal([...f.library.files.values()].reduce((n, file) => n + file.body.length, 0), bytes);
    assert.equal(f.storage.objects.size, 0);
  };
  return { ...f, ...first, deps, job, expire, lapse, replace, check };
}

for (const enforce of [false, true]) {
  const mode = enforce ? 'enforced' : 'observe';
  for (const action of ['confirm', 'cancel'] as const) {
    test(`${mode}: ${action} before assembly receipt`, options, async t => {
      const f = await fixture(t, enforce);
      const complete = f.storage.completeMultipartUpload.bind(f.storage);
      f.storage.completeMultipartUpload = async (...args) => {
        await complete(...args);
        assert.equal((await f[action]()).status, action === 'confirm' ? 202 : 200);
      };
      assert.equal((await f.complete()).status, 200);
      if (action === 'confirm') {
        const replay = await (await f.confirm()).json();
        assert.equal(replay.state, 'uploaded');
        if (enforce) assert.ok(replay.jobId);
        else assert.equal(replay.jobId, null);
      } else {
        assert.equal(f.storage.objects.size, 0);
        assert.equal((await f.confirm()).status, 410);
      }
    });
  }

  test(`${mode}: completion before cancellation`, options, async t => {
    const f = await fixture(t, enforce);
    assert.equal((await f.complete()).status, 200);
    assert.equal((await f.cancel()).status, 200);
    assert.equal(f.storage.objects.size, 0);
    assert.equal(f.storage.abortedMultiparts.length, 1);
  });

  test(`${mode}: failed dispatch is retryable`, options, async t => {
    const f = await fixture(t, enforce);
    let calls = 0;
    f.queues.enqueueMediaIngest = async () => {
      if (++calls === 1) throw new Error('Not submitted');
      return {} as never;
    };
    assert.equal((await f.complete()).status, 200);
    assert.equal((await f.confirm()).status, 500);
    assert.equal((await f.confirm()).status, 202);
    assert.equal(calls, 2);
    const { rows } = await f.pool.query('SELECT state, error_code FROM jobs WHERE workspace_id=$1 ORDER BY created_at', [f.auth.workspaceId]);
    assert.deepEqual(rows, [{ state: 'failed', error_code: 'QUEUE_ENQUEUE_FAILED' }, { state: 'queued', error_code: null }]);
  });

  test(`${mode}: an expired first delivery has an observable outcome before sweeping`, options, async t => {
    const f = await ingestFixture(t, enforce);
    await f.expire();
    if (enforce) {
      await assert.rejects(f.run(), { status: 410 });
      assert.equal((await f.job()).state, 'failed');
      assert.equal((await f.confirm()).status, 410);
      await f.check(0);
    } else {
      await f.run();
      assert.equal((await (await f.confirm()).json()).state, 'committed');
      await f.check(100);
    }
  });

  test(`${mode}: a delayed job runs while sweep deletion is paused`, options, async t => {
    const f = await ingestFixture(t, enforce);
    await f.expire();
    const remove = f.storage.deleteObject.bind(f.storage);
    f.storage.deleteObject = async key => {
      f.storage.deleteObject = remove;
      assert.equal(key, f.key);
      if (enforce) assert.equal((await f.hold()).hold, 'released');
      await (await f.replace()).run();
      if (enforce) await assert.rejects(f.run(), { status: 410 });
      else await f.run();
      await remove(key);
    };
    assert.deepEqual(await f.sweep(), { swept: 1, failed: 0 });
    assert.equal((await f.job()).state, enforce ? 'failed' : 'completed');
    await f.check(enforce ? 100 : 200);
  });

  for (const timing of ['before claim', 'after put', 'retry', 'released', 'simultaneous']) {
    test(`${mode}: capacity after expiration, ${timing}`, options, async t => {
      const f = await ingestFixture(t, enforce);
      const compete = async () => {
        if (timing === 'retry' || timing === 'after put') await f.expire();
        await f.lapse();
        if (timing === 'released' || timing === 'simultaneous') {
          await f.pool.query("UPDATE library_quota_reservations SET state='released' WHERE workspace_id=$1", [f.auth.workspaceId]);
        }
        const other = await f.replace();
        if (timing === 'simultaneous') {
          await f.lapse();
          const results = await Promise.allSettled([f.run(), other.run()]);
          assert.equal(results.filter(r => r.status === 'fulfilled').length, enforce ? 1 : 2);
        } else await other.run();
      };
      if (timing === 'after put') {
        const put = f.library.put.bind(f.library);
        f.library.put = async input => {
          f.library.put = put;
          const result = await put(input);
          await compete();
          return result;
        };
      } else {
        if (timing === 'retry') {
          f.library.failNextPut = Object.assign(new Error('Unavailable'), { status: 503 });
          await assert.rejects(f.run(), /Unavailable/);
          assert.equal((await f.job()).state, 'queued');
        }
        await compete();
      }
      if (timing !== 'simultaneous') {
        if (enforce) {
          await assert.rejects(f.run(), { code: 'LIBRARY_QUOTA_EXCEEDED', status: 413 });
          assert.equal((await f.job()).state, 'failed');
          assert.ok([400, 410].includes((await f.confirm()).status));
          assert.equal([...f.library.files.values()][0].body[0], 2);
        } else await f.run();
      }
      await f.check(enforce ? 100 : 200);
    });
  }
}

const redisUrl = testEnv.OPENMOTION_TEST_REDIS_URL;
const withQueue = { skip: !base || !redisUrl, timeout: 30_000 };

function queueFixture(t: TestContext) {
  const connection = new Redis(redisUrl!, { maxRetriesPerRequest: null });
  const queue = new Queue('upload-' + randomUUID(), { connection });
  t.after(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  });
  return { queue, connection };
}

for (const enforce of [false, true]) {
  const mode = enforce ? 'enforced' : 'observe';

  test(`${mode}: exhausted claim writes settle an unclaimed job`, withQueue, async t => {
    const f = await ingestFixture(t, enforce);
    const { queue, connection } = queueFixture(t);
    await f.pool.query(`CREATE FUNCTION reject_claim() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'claim unavailable'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_claim BEFORE UPDATE ON jobs FOR EACH ROW WHEN (NEW.state='running')
      EXECUTE FUNCTION reject_claim()`);
    const queued = await queue.add('upload_commit', f.payload, { jobId: f.jobId, attempts: 3 });
    let attempts = 0;
    const worker = new Worker(queue.name, job => {
      attempts++;
      return handleUploadCommitJob({ ...f.deps, ...mediaIngestAttempt(job) }, job.data);
    }, { connection });
    try {
      await t.waitFor(async () => assert.equal(await queued.getState(), 'failed'), { timeout: 10_000 });
      assert.equal(attempts, 3);
      const job = await f.job();
      assert.equal(job.state, 'failed');
      assert.equal(job.error_code, 'UPLOAD_COMMIT_FAILED');
      assert.equal((await f.confirm()).status, 400);
      if (enforce) await f.check(0);
      else assert.equal(f.storage.objects.has(f.key), true);
    } finally {
      await worker.close();
      await f.pool.query('DROP FUNCTION reject_claim() CASCADE');
    }
  });

  test(`${mode}: BullMQ recovers a killed claimant after another upload commits`, withQueue, async t => {
    const f = await ingestFixture(t, enforce);
    const { queue, connection } = queueFixture(t);
    const queued = await queue.add('upload_commit', f.payload, { jobId: f.jobId });
    const child = fork(new URL('./upload-stalled-worker.ts', import.meta.url), [], { execArgv: [] });
    try {
      const ready = once(child, 'message', { signal: AbortSignal.timeout(15_000) });
      child.send({ connectionString, redisUrl, queueName: queue.name, enforce });
      assert.equal((await ready)[0], 0);
      assert.equal((await f.job()).state, 'running');
    } finally {
      if (child.exitCode === null && !child.signalCode) {
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
      }
    }
    await f.expire();
    await f.lapse();
    await (await f.replace()).run();
    let stalled = 0;
    const worker = new Worker(queue.name, job => {
      stalled = job.stalledCounter;
      return handleUploadCommitJob({ ...f.deps, ...mediaIngestAttempt(job) }, job.data);
    }, { connection, stalledInterval: 100 });
    try {
      const expected = enforce ? 'failed' : 'completed';
      await t.waitFor(async () => assert.equal(await queued.getState(), expected), { timeout: 10_000 });
      assert.equal(stalled, 1);
      assert.equal((await f.job()).state, expected);
      if (enforce) assert.equal((await f.job()).error_code, 'LIBRARY_QUOTA_EXCEEDED');
      await f.check(enforce ? 100 : 200);
    } finally {
      await worker.close();
    }
  });

  test(`${mode}: the previous consumer cannot fail a completed job after lease loss`, withQueue, async t => {
    const f = await ingestFixture(t, enforce);
    const { queue, connection } = queueFixture(t);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = f.storage.getObjectStream.bind(f.storage);
    f.storage.getObjectStream = async key => {
      f.storage.getObjectStream = read;
      paused.resolve();
      await resume.promise;
      return read(key);
    };
    const queued = await queue.add('upload_commit', f.payload, { jobId: f.jobId });
    const old = new Worker(queue.name, job =>
      handleUploadCommitJob({ ...f.deps, ...mediaIngestAttempt(job) }, job.data),
    { connection, skipLockRenewal: true, skipStalledCheck: true, lockDuration: 400 });
    // The late consumer reports the expected missing BullMQ lock on return.
    old.on('error', error => assert.match(error.message, /Missing lock/));
    let replacement: Worker | undefined;
    try {
      await paused.promise;
      await old.pause(true);
      assert.deepEqual(await f.run(), { state: 'processing' });
      let stalled = 0;
      replacement = new Worker(queue.name, job => {
        stalled = job.stalledCounter;
        return handleUploadCommitJob({ ...f.deps, ...mediaIngestAttempt(job) }, job.data);
      }, { connection, stalledInterval: 100 });
      await t.waitFor(async () => assert.equal(await queued.getState(), 'completed'), { timeout: 10_000 });
      assert.equal(stalled, 1);
      resume.resolve();
      await old.close();
      assert.equal((await f.job()).state, 'completed');
      assert.equal((await (await f.confirm()).json()).state, 'committed');
      assert.equal(await queued.getState(), 'completed');
      await f.check(100);
    } finally {
      resume.resolve();
      await old.close();
      await replacement?.close();
    }
  });

  test(`${mode}: a superseded success cannot overwrite or remove a committed version`, options, async t => {
    const f = await ingestFixture(t, enforce);
    const write = f.library.put.bind(f.library);
    f.library.put = async input => {
      f.library.put = write;
      const location = await write(input);
      await f.run(true);
      return location;
    };
    await assert.rejects(f.run(), /superseded/);
    assert.equal((await f.job()).state, 'completed');
    await f.check(100);
  });
}

test('a retained queue entry survives a lost enqueue acknowledgement', withQueue, async t => {
  const f = await fixture(t);
  const { queue } = queueFixture(t);
  const enqueue = QueueService.prototype.enqueueMediaIngest.bind({ mediaIngest: queue });
  f.queues.hasUploadCommit = QueueService.prototype.hasUploadCommit.bind({ mediaIngest: queue });
  f.queues.enqueueMediaIngest = async (...args) => {
    await enqueue(...args);
    throw new Error('Lost acknowledgement');
  };
  assert.equal((await f.complete()).status, 200);
  assert.equal((await f.confirm()).status, 500);
  const replay = await (await f.confirm()).json();
  assert.equal(replay.state, 'uploaded');
  assert.ok(await queue.getJob(replay.jobId));
  assert.equal(await queue.count(), 1);
});

test('sweep retries a rejected file deletion without touching the winning upload', options, async t => {
  const f = await ingestFixture(t, true);
  await f.lapse();
  await (await f.replace()).run();
  const remove = f.library.remove.bind(f.library);
  f.library.remove = async () => { throw new Error('Delete unavailable'); };
  await assert.rejects(f.run(), { code: 'LIBRARY_QUOTA_EXCEEDED' });
  assert.equal(f.library.files.size, 2);
  f.library.remove = remove;
  assert.deepEqual(await f.sweep(), { swept: 1, failed: 0 });
  assert.deepEqual(await f.sweep(), { swept: 0, failed: 0 });
  await f.check(100);
  assert.equal([...f.library.files.values()][0].body[0], 2);
});

test('a late put after a replacement rejection leaves no orphan', options, async t => {
  const f = await ingestFixture(t, true);
  await f.lapse();
  await (await f.replace()).run();
  const write = f.library.put.bind(f.library);
  f.library.put = async input => {
    f.library.put = write;
    await assert.rejects(f.run(true), { code: 'LIBRARY_QUOTA_EXCEEDED' });
    return write(input);
  };
  await assert.rejects(f.run(), /superseded/);
  assert.equal((await f.job()).state, 'failed');
  await f.check(100);
});

test('sweep retries staging deletion after commit without leaking the internal receipt', options, async t => {
  const f = await ingestFixture(t, true);
  const remove = f.storage.deleteObject.bind(f.storage);
  f.storage.deleteObject = async () => { throw new Error('Delete unavailable'); };
  await f.run();
  assert.equal(f.storage.objects.size, 1);
  assert.equal((await f.run()).cleanup, undefined);
  const replay = await (await f.confirm()).json();
  assert.equal(replay.state, 'committed');
  assert.equal(replay.result.cleanup, undefined);
  f.storage.deleteObject = remove;
  assert.deepEqual(await f.sweep(), { swept: 1, failed: 0 });
  await f.check(100);
});

test('a lost or released hold can be reacquired when capacity is still available', options, async t => {
  for (const missing of [false, true]) {
    const f = await ingestFixture(t, true);
    await f.pool.query(missing ? 'DELETE FROM library_quota_reservations WHERE workspace_id=$1'
      : "UPDATE library_quota_reservations SET state='released' WHERE workspace_id=$1", [f.auth.workspaceId]);
    await handleUploadCommitJob({ ...f.deps, libraryQuotaLimitBytes: 100 }, f.payload);
    await f.check(100);
    if (!missing) assert.equal((await f.hold()).hold, 'committed');
  }
});

test('the commit guard counts trash even with no reservation row', options, async t => {
  const f = await ingestFixture(t, true);
  await f.pool.query('DELETE FROM library_quota_reservations WHERE workspace_id=$1', [f.auth.workspaceId]);
  await (await f.replace()).run();
  await f.pool.query('UPDATE assets SET trashed=true, trashed_at=now() WHERE workspace_id=$1', [f.auth.workspaceId]);
  await assert.rejects(handleUploadCommitJob({ ...f.deps, libraryQuotaLimitBytes: 100 }, f.payload),
    { code: 'LIBRARY_QUOTA_EXCEEDED' });
  await f.check(100);
});

for (const enforce of [false, true]) {
  const mode = enforce ? 'enforced' : 'observe';
  test(`${mode}: expiry while waiting for the ticket lock`, options, async t => {
    const f = await ingestFixture(t, enforce);
    const writer = await f.pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT id FROM upload_tickets WHERE id=$1 FOR UPDATE', [f.id]);
      const result = Promise.allSettled([f.run()]);
      await t.waitFor(async () => {
        const { rowCount } = await writer.query('SELECT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))');
        assert.ok(rowCount);
      }, { timeout: 5000 });
      await writer.query('UPDATE upload_tickets SET expires_at=clock_timestamp() WHERE id=$1', [f.id]);
      await writer.query('COMMIT');
      assert.equal((await result)[0].status, enforce ? 'rejected' : 'fulfilled');
      await f.check(enforce ? 0 : 100);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });

  test(`${mode}: a processing retry can finish after both deadlines when there is room`, options, async t => {
    const f = await ingestFixture(t, enforce);
    f.library.failNextPut = Object.assign(new Error('Unavailable'), { status: 503 });
    await assert.rejects(f.run(), /Unavailable/);
    await f.expire();
    await f.lapse();
    assert.equal((await f.sweep()).swept, 0);
    const result = await f.run();
    assert.equal((await f.run()).versionId, result.versionId);
    await f.check(100);
  });
}

test('an issued ticket failure releases the hold immediately', options, async t => {
  const f = await fixture(t);
  await f.cancel();
  const create = f.storage.createMultipartUpload.bind(f.storage);
  f.storage.createMultipartUpload = async () => { throw new Error('Unavailable'); };
  assert.equal((await f.issue()).status, 500);
  f.storage.createMultipartUpload = create;
  assert.equal((await f.issue()).status, 201);
});

test('the upload is protected from cancellation after handoff', options, async t => {
  const f = await ingestFixture(t, true);
  const read = f.storage.getObjectStream.bind(f.storage);
  f.storage.getObjectStream = async key => {
    assert.equal((await (await f.cancel()).json()).aborted, false);
    await f.expire();
    assert.equal((await f.sweep()).swept, 0);
    assert.equal((await f.issue()).status, 413);
    return read(key);
  };
  await f.run();
  await f.check(100);
});
