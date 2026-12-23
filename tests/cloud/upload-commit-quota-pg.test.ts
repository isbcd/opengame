import assert from 'node:assert/strict';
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
