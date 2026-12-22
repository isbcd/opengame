import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { createDbHandle } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { createLogger } from '../../src/infra/logger.ts';
import { uploadStagingKey } from '../../src/infra/storage.ts';
import { AssetLibraryService } from '../../src/services/asset-library-service.ts';
import { createLibraryQuotaGuard, settleLibraryCopyReservation } from '../../src/services/library-quota-ledger.ts';
import { sweepExpiredUploads } from '../../src/workers/blob-gc.ts';
import { InMemoryStorage } from './worker-media-fixtures.ts';

const { env: testEnv } = await import('node:process');
const connectionString = testEnv.OPENMOTION_TEST_DATABASE_URL;
const options = { skip: !connectionString };

async function fixture(t: TestContext, expired = false) {
  await runMigrations({ connectionString });
  const handle = createDbHandle({ connectionString: connectionString! });
  const { pool, db } = handle;
  const userId = randomUUID();
  const workspaceId = randomUUID();
  const id = randomUUID();
  const key = uploadStagingKey(workspaceId, id);
  const auth = { workspaceId, userId, role: 'owner' } as AuthContext;
  const aborted: string[] = [];
  const storage = Object.assign(new InMemoryStorage(), {
    abortMultipartUpload: async (_key: string, partId: string) => { aborted.push(partId); },
    completeMultipartUpload: async () => {},
    presignUploadPart: async () => 'unused',
    listMultipartParts: async () => [],
  });
  const guard = createLibraryQuotaGuard({ db });
  const libraryQuota = { ...guard, settings: { ...guard.settings, hardBlockEnabled: true } };
  const service = new AssetLibraryService({ db, storage, libraryQuota, queues: { enqueueMediaIngest: async () => ({} as never) } });
  t.after(async () => {
    await pool.query('DELETE FROM workspaces WHERE id=$1', [workspaceId]);
    await pool.query('DELETE FROM users WHERE id=$1', [userId]);
    await handle.close();
  });
  await pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES($1,$2,$2)', [userId, userId]);
  await pool.query('INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES($1,$2,$2,$3)', [workspaceId, workspaceId, userId]);
  await pool.query(`INSERT INTO upload_tickets(id,workspace_id,purpose,filename,max_bytes,s3_staging_key,expires_at,result_payload)
    VALUES ($1,$2,'project_asset','a.png',42,$3,$4,$5)`,
  [id, workspaceId, key, new Date(Date.now() + (expired ? -60_000 : 60_000)), { mode: 'multipart', s3UploadId: id, totalParts: 1, partSize: 42 }]);
  await pool.query(`INSERT INTO library_quota_reservations(workspace_id,request_id,reserved_bytes,expires_at)
    VALUES ($1,$2,42,now()+interval '1 hour')`, [workspaceId, 'project-upload:' + id]);
  const state = async () => (await pool.query(`SELECT t.state AS ticket, r.state AS hold FROM upload_tickets t
    JOIN library_quota_reservations r ON r.workspace_id=t.workspace_id AND r.request_id='project-upload:'||t.id WHERE t.id=$1`, [id])).rows[0];
  const sweep = () => sweepExpiredUploads({ db, storage, libraryQuotaHardBlockEnabled: true, logger: createLogger() }, { batchSize: 100 });
  return { db, pool, auth, id, storage, aborted, service, state, sweep };
}

for (const action of ['commit', 'renew']) {
  test(`a concurrent ${action} wins over stale upload cleanup`, options, async t => {
    const { db, pool, id, auth, service, storage, state, sweep, aborted } = await fixture(t, action === 'renew');
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(action === 'commit'
        ? "UPDATE upload_tickets SET state='committed' WHERE id=$1"
        : "UPDATE upload_tickets SET expires_at=now()+interval '1 hour' WHERE id=$1", [id]);
      const cleanup = action === 'commit' ? service.abortUploadTicket(auth, id) : sweep();
      // Observe the second connection waiting on our row, then release the writer.
      await t.waitFor(async () => {
        const result = await writer.query('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))');
        assert.ok(result.rowCount);
      }, { timeout: 5000 });
      await writer.query('COMMIT');
      await cleanup;
      assert.deepEqual(await state(), { ticket: action === 'commit' ? 'committed' : 'issued', hold: 'active' });
      assert.deepEqual(aborted, []);
      assert.deepEqual(storage.trace, []);
      if (action === 'commit') {
        await settleLibraryCopyReservation(db, auth.workspaceId, id, 'committed');
        assert.equal((await service.abortUploadTicket(auth, id)).aborted, false);
        assert.deepEqual(await state(), { ticket: 'committed', hold: 'committed' });
      }
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });
}

for (const operation of ['prepareMultipartParts', 'completeMultipartTicket'] as const) {
  test(`${operation} settles an expired multipart ticket immediately`, options, async t => {
    const { service, id, auth, state, aborted } = await fixture(t, true);
    await assert.rejects(service[operation](auth, id), { status: 410 });
    assert.deepEqual(await state(), { ticket: 'expired', hold: 'released' });
    assert.deepEqual(aborted, [id]);
  });
}

test('the expiry sweep aborts abandoned multipart uploads and skips processing tickets', options, async t => {
  const { pool, id, state, aborted, sweep } = await fixture(t, true);
  for (const ticket of ['uploaded', 'processing']) {
    await pool.query('UPDATE upload_tickets SET state=$2 WHERE id=$1', [id, ticket]);
    await sweep();
    assert.deepEqual(await state(), { ticket, hold: 'active' });
    assert.deepEqual(aborted, []);
  }
  await pool.query("UPDATE upload_tickets SET state='issued' WHERE id=$1", [id]);
  await sweep();
  assert.deepEqual(await state(), { ticket: 'expired', hold: 'released' });
  assert.deepEqual(aborted, [id]);
});

for (const sweepFirst of [true, false]) {
  test(`multipart completion crossing expiry fails consistently (swept: ${sweepFirst})`, options, async t => {
    const { pool, service, storage, auth, id, state, sweep } = await fixture(t);
    const key = uploadStagingKey(auth.workspaceId, id);
    const clock = await pool.connect();
    try {
      // Hold the storage response while a separate connection advances the ticket past its deadline.
      storage.completeMultipartUpload = async () => {
        await storage.putObject(key, 'assembled', 'image/png');
        await clock.query("UPDATE upload_tickets SET expires_at=now()-interval '1 minute' WHERE id=$1", [id]);
        if (sweepFirst) await sweep();
      };
      const complete = () => service.completeMultipartTicket(auth, id, { parts: [{ partNumber: 1, etag: 'a' }] });
      const status = (error: unknown) => (error as { status: number }).status;
      const results = [
        await complete().then(() => 200, status),
        await complete().then(() => 200, status),
        await service.confirmUploadTicket(auth, id).then(() => 200, status),
      ];
      assert.deepEqual(results, [410, 410, 410]);
      assert.deepEqual(await state(), { ticket: 'expired', hold: 'released' });
      assert.equal(storage.objects.has(key), false);
    } finally {
      clock.release();
    }
  });
}

test('an expired completed multipart ticket cannot replay a stale success', options, async t => {
  const { service, pool, auth, id, state } = await fixture(t);
  const complete = () => service.completeMultipartTicket(auth, id, { parts: [{ partNumber: 1, etag: 'a' }] });
  assert.equal((await complete()).completed, true);
  assert.equal((await complete()).completed, true);
  await pool.query("UPDATE upload_tickets SET expires_at=now()-interval '1 minute' WHERE id=$1", [id]);
  await assert.rejects(complete(), { status: 410 });
  await assert.rejects(service.confirmUploadTicket(auth, id), { status: 410 });
  assert.deepEqual(await state(), { ticket: 'expired', hold: 'released' });
});
