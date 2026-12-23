import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { Worker } from 'bullmq';
import sharp from 'sharp';
import type { MediaIngestJobName } from '../../src/contracts/jobs.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { AssetLibraryService } from '../../src/services/asset-library-service.ts';
import { DEFAULT_LIBRARY_QUOTA_SETTINGS } from '../../src/services/library-quota-config.ts';
import { reserveLibraryCapacity } from '../../src/services/library-quota-ledger.ts';
import { processMediaIngestJob, type MediaIngestDeps } from '../../src/workers/media-ingest.ts';
import { reconcileMediaQueue } from '../../src/workers/media-queue-reconciliation.ts';
import { FakeLibraryFileStore } from './fake-library-store.ts';
import { exportIngestRecoveryEnabled, queuedDeliveryWhere, type RecoverableDelivery } from '../../src/db/queued-delivery.ts';
import { jobs } from '../../src/db/schema/jobs.ts';
import type { DbHandle } from '../../src/db/client.ts';
import type { QueueService } from '../../src/infra/queues.ts';
import { jobChannel, projectChannel } from '../../src/infra/redis.ts';
import { claimIngest, completeIngest } from '../../src/workers/media-ingest-claim.ts';
import { workspaceBlobKey } from '../../src/infra/storage.ts';
import { processExportRenderJob, type RenderExportDeps } from '../../src/workers/render-export.ts';
import { SILENT_LOGGER as logger } from './media-queue-test-helpers.ts';
import { InMemoryStorage } from './worker-media-fixtures.ts';

interface Fixture {
  handle: DbHandle;
  old: QueueService;
  queues: QueueService;
  peer: QueueService;
  promotedUrl: string;
  workspaceId: string;
  userId: string;
}

export async function testExportAndIngestRecovery(t: TestContext, fixture: Fixture) {
  const { handle: { db, pool }, queues, promotedUrl, workspaceId } = fixture;
  const original = process.env.APP_EXPORT_INGEST_RECOVERY;
  t.after(() => {
    if (original === undefined) delete process.env.APP_EXPORT_INGEST_RECOVERY;
    else process.env.APP_EXPORT_INGEST_RECOVERY = original;
  });
  process.env.APP_EXPORT_INGEST_RECOVERY = '1';
  const session = randomUUID(), projectId = randomUUID(), versionId = randomUUID();
  const storage = new InMemoryStorage();
  const html = '<html><body><div data-composition-id="main">Test</div></body></html>';
  const revision = createHash('sha256').update(html).digest('hex');
  await storage.putObject(workspaceBlobKey(workspaceId, revision), html, 'text/html');
  await pool.query("insert into sessions(id,workspace_id,title) values($1,$2,'test')", [session, workspaceId]);
  await pool.query("insert into projects(id,workspace_id,session_id,title,revision) values($1,$2,$3,'test',$4)",
    [projectId, workspaceId, session, revision]);
  await pool.query(`insert into project_versions(id,workspace_id,project_id,version_number,revision,source,summary)
    values($1,$2,$3,1,$4,'studio','test')`, [versionId, workspaceId, projectId, revision]);
  await pool.query(`insert into project_version_files(version_id,workspace_id,project_id,path,blob_scope,sha256,size_bytes,mime_type)
    values($1,$2,$3,'index.html','workspace',$4,$5,'text/html')`, [versionId, workspaceId, projectId, revision, html.length]);
  const read = async (id: string) => (await pool.query(
    'select xmin::text, state, result_json from jobs where id=$1', [id],
  )).rows[0];
  const claimable = async (name: RecoverableDelivery, jobId: string, tenant = workspaceId) =>
    (await db.select({ id: jobs.id }).from(jobs).where(queuedDeliveryWhere(name, { jobId, workspaceId: tenant }))).length === 1;
  const eventBus = { publish: async () => 1, subscribe: async () => async () => {}, publishRenderWorkerHealth: async () => {} };
  await t.test('a cleaned BullMQ completion cannot render or overwrite an export twice', async () => {
    let renders = 0;
    const worker = new Worker(queues.renderExport.name, null, { connection: { url: promotedUrl }, autorun: false });
    const deps: RenderExportDeps = {
      db, storage, logger, workerId: randomUUID(), eventBus, captureWorkers: 1,
      runRenderCommand: async (_, _dir, args) => {
        renders++;
        assert.equal((await processExportRenderJob(deps, payload)).skipped, true);
        await writeFile(args[args.indexOf('--output') + 1], Buffer.concat([Buffer.from('0000ftyp'), Buffer.alloc(40, renders)]));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    };
    const jobId = randomUUID();
    const payload = { jobId, workspaceId, projectId, versionId, revision, outputName: 'test.mov', format: 'mov' as const,
      phase1: true, skipArchive: true };
    await pool.query(`insert into jobs(id,workspace_id,project_id,version_id,revision,kind,state,stage,input_payload,updated_at)
      values($1,$2,$3,$4,$5,'export_render','queued','queued',$6,now()-interval '2 hours')`,
      [jobId, workspaceId, projectId, versionId, revision, {
        outputName: payload.outputName, format: payload.format, skipArchive: true, phase1: true,
      }]);
    const run = async () => {
      const token = randomUUID();
      const job = await worker.getNextJob(token, { block: false });
      assert.ok(job);
      assert.equal(job.id, jobId);
      assert.deepEqual(job.data, payload);
      const result = await processExportRenderJob(deps, job.data);
      await job.moveToCompleted(result, token, false);
      await job.remove();
      assert.equal(await queues.renderExport.getJob(jobId), undefined);
      return result;
    };
    try {
      assert.equal(await claimable('export_render', jobId), true);
      await fixture.old.enqueueRenderExport('export_render', payload);
      assert.equal(await queues.renderExport.getJob(jobId), undefined);
      delete process.env.APP_EXPORT_INGEST_RECOVERY;
      assert.equal(exportIngestRecoveryEnabled(), false);
      assert.equal((await reconcileMediaQueue(db, queues.renderExport, logger)).scanned, 0);
      assert.equal(await queues.renderExport.getJob(jobId), undefined);
      process.env.APP_EXPORT_INGEST_RECOVERY = '1';
      const results = await Promise.all([queues, fixture.peer].map(q => reconcileMediaQueue(db, q.renderExport, logger)));
      assert.equal(results.reduce((count, r) => count + r.requeued, 0), 1);
      assert.equal((await reconcileMediaQueue(db, queues.renderExport, logger)).present, 1);
      await run();
      const completed = await read(jobId);
      assert.equal(completed.state, 'completed');
      assert.equal(await claimable('export_render', jobId), false);
      const key = completed.result_json.s3Key;
      const original = await storage.getObjectBuffer(key);
      await queues.enqueueRenderExport('export_render', payload);
      assert.equal((await run()).skipped, true);
      assert.deepEqual(await read(jobId), completed);
      assert.deepEqual(await storage.getObjectBuffer(key), original);
      assert.equal(renders, 1);
    } finally {
      await worker.close();
    }
  });
  await t.test('an expired render claim with no remaining queue record fails without another render', async () => {
    const id = randomUUID();
    await pool.query(`insert into jobs(id,workspace_id,project_id,version_id,revision,kind,state,stage,claim_token,worker_id)
      values($1,$2,$3,$4,$5,'export_render','running','rendering',$6,'lost-worker')`,
      [id, workspaceId, projectId, versionId, revision, randomUUID()]);
    assert.equal((await reconcileMediaQueue(db, queues.renderExport, logger)).scanned, 0);
    await pool.query("update jobs set updated_at=now()-interval '2 hours' where id=$1", [id]);
    assert.equal((await reconcileMediaQueue(db, queues.renderExport, logger)).failed, 1);
    assert.equal((await read(id)).state, 'failed');
    assert.equal(await queues.renderExport.getJob(id), undefined);
  });

  const library = new FakeLibraryFileStore();
  const assets = new AssetLibraryService({ db, storage, queues: fixture.old });
  const auth: AuthContext = { workspaceId, userId: fixture.userId, authMethod: 'dev_bypass', role: 'owner', authMode: 'dev', scopes: [] };
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } }).png().toBuffer();
  const hash = createHash('sha256').update(png).digest('hex');
  const queue = queues.mediaIngest;
  const worker = new Worker(queue.name, null, { connection: { url: promotedUrl }, autorun: false });
  let downloads = 0, commands = 0;
  const ingest: MediaIngestDeps = {
    db, storage, library, eventBus, logger, workerId: randomUUID(),
    libraryQuotaHardBlockEnabled: true, libraryQuotaLimitBytes: 1024 ** 3,
    probeMedia: async () => ({ modality: 'image', mimeType: 'image/png', extension: 'png', sizeBytes: png.length, width: 8, height: 8 }),
    fetchPublicUrlToFile: async (url, file) => {
      downloads++;
      await writeFile(file, png);
      return { finalUrl: url, bytes: png.length, sha256: hash };
    },
    runFfmpegCommand: async (_, args) => {
      commands++;
      if (args.at(-1)?.endsWith('.png')) await writeFile(args.at(-1)!, png);
      return { code: 0, stdout: '', stderr: 'Summary:\n  Integrated loudness:\n    I: -22.4 LUFS\n  True peak:\n    Peak: -4.1 dBFS\n' };
    },
  };
  const sweep = (service = queues) => reconcileMediaQueue(db, service.mediaIngest, logger);
  const insert = async (stage: string, input: Record<string, unknown>, project: string | null = null) => {
    const id = randomUUID();
    await pool.query(`insert into jobs(id,workspace_id,project_id,kind,state,stage,input_payload,request_id,updated_at)
      values($1,$2,$3,'media_ingest','queued',$4,$5,$6,now()-interval '20 minutes')`, [id, workspaceId, project, stage, input, randomUUID()]);
    return id;
  };
  const run = async (id: string, name: MediaIngestJobName & RecoverableDelivery) => {
    assert.equal(await claimable(name, id), true);
    assert.equal(await claimable(name, id, randomUUID()), false);
    assert.equal(await claimable(name === 'url_fetch' ? 'upload_commit' : 'url_fetch', id), false);
    const results = await Promise.all([sweep(), sweep(fixture.peer), sweep()]);
    assert.equal(results.reduce((count, r) => count + r.requeued, 0), 1);
    assert.equal((await sweep()).present, 1);
    const token = randomUUID();
    const job = await worker.getNextJob(token, { block: false });
    assert.ok(job);
    assert.equal(job.id, id);
    assert.equal(job.name, name);
    const execute = () => processMediaIngestJob(ingest, name, job.data) as Promise<Record<string, unknown>>;
    const outcomes = await Promise.all([execute(), execute()]);
    assert.equal(outcomes.filter(r => r.skipped).length, 1);
    await job.moveToCompleted({}, token, false);
    await job.remove();
    const completed = await read(id);
    assert.equal(completed.state, 'completed');
    assert.equal(await claimable(name, id), false);
    assert.equal((await execute()).skipped, true);
    assert.deepEqual(await read(id), completed);
    return job.data;
  };

  try {
    await t.test('mixed consumers receive no recovery deliveries until explicitly enabled', async () => {
      const id = await insert('queued', { kind: 'url', itemId: 'old', url: 'https://example.org/input.png',
        targetPath: 'assets/mixed.png', name: 'input.png' }, projectId);
      const before = await read(id);
      try {
        for (const value of [undefined, '0', 'true', '']) {
          if (value === undefined) delete process.env.APP_EXPORT_INGEST_RECOVERY;
          else process.env.APP_EXPORT_INGEST_RECOVERY = value;
          assert.equal(exportIngestRecoveryEnabled(), false);
          assert.equal((await sweep()).scanned, 0);
          assert.equal(await queue.getJob(id), undefined);
          assert.deepEqual(await read(id), before);
        }
      } finally {
        process.env.APP_EXPORT_INGEST_RECOVERY = '1';
        await pool.query("update jobs set state='cancelled' where id=$1", [id]);
      }
    });

    await t.test('ten rounds of concurrent upload recovery commit exactly one ticket, hold and asset version', async () => {
      for (let round = 0; round < 10; round++) {
        const ticket = await assets.createUploadTicket(auth, {
          purpose: 'library_asset', filename: 'test.png', mimeType: 'image/png', sizeBytes: png.length,
        });
        const uploadId = ticket.uploadId;
        const requestId = 'upload:' + uploadId;
        await reserveLibraryCapacity(db, { workspaceId, requestId, plan: 'free', sizeBytes: png.length, settings: DEFAULT_LIBRARY_QUOTA_SETTINGS });
        await storage.putObject(ticket.s3StagingKey, png, 'image/png');
        const { jobId } = await assets.confirmUploadTicket(auth, uploadId, { expectedSha256: hash });
        assert.ok(jobId);
        const oldJob = await fixture.old.mediaIngest.getJob(jobId);
        assert.ok(oldJob);
        assert.equal(await queue.getJob(jobId), undefined);
        assert.equal((await sweep()).scanned, 0);
        await pool.query("update jobs set updated_at=now()-interval '12 minutes' where id=$1", [jobId]);
        const data = await run(jobId, 'upload_commit');
        assert.deepEqual(data, oldJob.data);
        const versions = await pool.query(`select v.id from asset_versions v join library_quota_ledger l
          on l.asset_version_id=v.id where v.job_id=$1 and l.state='active'`, [jobId]);
        assert.equal(versions.rowCount, 1);
        const snapshot = async () => (await pool.query(`select t.state, t.xmin::text as ticket, r.state as hold, r.xmin::text as reservation
          from upload_tickets t join library_quota_reservations r on t.workspace_id=r.workspace_id and r.request_id=$2 where t.id=$1`,
          [uploadId, requestId])).rows;
        const before = await snapshot();
        assert.equal(before.length, 1);
        assert.equal(before[0].state, 'committed');
        assert.equal(before[0].hold, 'committed');
        assert.deepEqual(await processMediaIngestJob(ingest, 'upload_commit', oldJob.data), { skipped: true, jobId });
        assert.deepEqual(await snapshot(), before);
        assert.equal(library.trace.filter(line => line.startsWith('put:')).length, round + 1);
      }
    });

    await t.test('URL, loudness and frame deliveries run once and preserve their source constraints', async () => {
      const { jobId: url } = await assets.importFromPublicUrl(auth, {
        url: 'https://cdn.example.com/test.png', name: 'test.png', expectedModality: 'image', requestId: randomUUID(),
      });
      await pool.query("update jobs set updated_at=now()-interval '12 minutes' where id=$1", [url]);
      const original = await fixture.old.mediaIngest.getJob(url);
      assert.ok(original);
      assert.deepEqual(await run(url, 'url_fetch'), original.data);
      assert.equal(downloads, 1);
      const source = { sha256: revision, blobScope: 'workspace' };
      const loud = await insert('loudness_normalize', { ...source, targetLufs: -16, targetPath: 'assets/test.wav' }, projectId);
      await run(loud, 'loudness_normalize');
      const frame = await insert('freeze_frame', { ...source, timestampSec: 1.5, targetPath: 'assets/test.png' }, projectId);
      assert.equal((await run(frame, 'freeze_frame')).timestampSec, 1.5);
      assert.equal(commands, 2);
    });

    await t.test('legacy library failures release the matching hold and URL receipt after the locked recheck', async () => {
      const ticket = await assets.createUploadTicket(auth, {
        purpose: 'library_asset', filename: 'old.png', mimeType: 'image/png', sizeBytes: png.length,
      });
      const requestId = 'upload:' + ticket.uploadId;
      await reserveLibraryCapacity(db, { workspaceId, requestId, plan: 'free', sizeBytes: png.length, settings: DEFAULT_LIBRARY_QUOTA_SETTINGS });
      await storage.putObject(ticket.s3StagingKey, png, 'image/png');
      const { jobId } = await assets.confirmUploadTicket(auth, ticket.uploadId);
      const request = { url: 'https://cdn.example.com/old.png', name: 'old.png', requestId: randomUUID() };
      const url = await assets.importFromPublicUrl(auth, request);
      await pool.query(`update jobs set updated_at=now()-interval '12 minutes', input_payload=input_payload-'parentVersionId'
        where id in ($1,$2)`, [jobId, url.jobId]);
      const notifications: unknown[] = [];
      const result = await reconcileMediaQueue(db, queue, logger, { async publish(_, event) {
        notifications.push(event);
        return 1;
      } });
      assert.equal(result.failed, 2);
      assert.equal(notifications.length, 2);
      assert.equal((await pool.query('select state from upload_tickets where id=$1', [ticket.uploadId])).rows[0].state, 'failed');
      assert.equal((await pool.query('select state from library_quota_reservations where request_id=$1', [requestId])).rows[0].state, 'released');
      assert.notEqual((await assets.importFromPublicUrl(auth, request)).jobId, url.jobId);
    });

    await t.test('MCP imports retain the project path, item and digest without falling back to the library', async () => {
      const id = await insert('queued', { kind: 'url', itemId: 'item-1', targetPath: 'assets/import.png',
        expectedSha256: hash, name: 'import.png', url: 'https://cdn.example.com/import.png' }, projectId);
      const restored = await run(id, 'url_fetch');
      assert.equal(restored.targetProjectId, projectId);
      assert.equal(restored.expectedSha256, hash);
      assert.equal(restored.itemId, 'item-1');
      assert.equal((await read(id)).result_json.projectPath, 'assets/import.png');
    });

    await t.test('losing a claim during staging publishes no library version or shared object', async () => {
      const expire = async (id: string) => {
        await pool.query("update jobs set updated_at=now()-interval '11 minutes' where id=$1", [id]);
        assert.equal((await sweep()).failed, 1);
        assert.equal((await read(id)).state, 'failed');
      };
      for (const name of ['upload_commit', 'url_fetch'] as const) {
        const ticket = await assets.createUploadTicket(auth, {
          purpose: 'library_asset', filename: 'staged.png', mimeType: 'image/png', sizeBytes: png.length,
        });
        await storage.putObject(ticket.s3StagingKey, png, 'image/png');
        const { jobId } = name === 'upload_commit'
          ? await assets.confirmUploadTicket(auth, ticket.uploadId, { expectedSha256: hash })
          : await assets.importFromPublicUrl(auth, {
            url: 'https://example.org/staged.png', name: 'staged.png', requestId: randomUUID(),
          });
        assert.ok(jobId);
        const job = await fixture.old.mediaIngest.getJob(jobId);
        assert.ok(job);
        const shelf = new FakeLibraryFileStore();
        shelf.seed('other', 'preserved', png);
        const put = shelf.put.bind(shelf);
        shelf.put = async input => {
          const location = await put(input);
          await expire(jobId);
          return location;
        };
        await assert.rejects(processMediaIngestJob({ ...ingest, library: shelf }, name, job.data), /COMMAND_CANCELLED/);
        assert.equal(shelf.files.size, 1);
        assert.ok(shelf.files.has('other:preserved'));
        assert.equal((await pool.query('select 1 from asset_versions where job_id=$1', [jobId])).rowCount, 0);
        assert.equal((await read(jobId)).state, 'failed');
      }
      for (const name of ['loudness_normalize', 'freeze_frame', 'url_fetch'] as const) {
        const source = { sha256: revision, blobScope: 'workspace' as const, timestampSec: 1, targetLufs: -16,
          targetPath: 'assets/late.png', name: 'late.png', url: 'https://example.org/late.png' };
        const id = await insert(name === 'url_fetch' ? 'queued' : name,
          name === 'url_fetch' ? { ...source, kind: 'url' } : source, projectId);
        const store = new InMemoryStorage();
        await store.putObject(workspaceBlobKey(workspaceId, revision), html, 'text/html');
        const before = new Map(store.objects);
        const put = store.putObject.bind(store);
        store.putObject = async (...args) => {
          assert.match(args[0], /\/uploads\//);
          await put(...args);
          await expire(id);
        };
        store.copyObject = async () => assert.fail('lost owner published a shared file');
        await assert.rejects(processMediaIngestJob({ ...ingest, storage: store }, name, {
          ...source, jobId: id, workspaceId, projectId, targetProjectId: projectId, requestId: randomUUID(),
        }), /COMMAND_CANCELLED/);
        assert.deepEqual(store.objects, before);
        assert.equal((await read(id)).state, 'failed');
      }
    });

    await t.test('conflicting operation, legacy kind and stage cannot select a consumer', async () => {
      for (const stage of ['queued', 'loudness_normalize', 'freeze_frame']) {
        const id = await insert(stage, { operation: 'url_fetch', kind: 'upload_ticket' });
        for (const name of ['loudness_normalize', 'freeze_frame', 'upload_commit', 'url_fetch', 'export_render'] as const) {
          assert.equal(await claimable(name, id), false);
        }
        assert.equal((await sweep()).failed, 1);
        assert.equal(await queue.getJob(id), undefined);
      }
    });

    await t.test('a retryable Studio failure releases the claim and only the last failure publishes a terminal result', async () => {
      const id = await insert('loudness_normalize', { targetLufs: -16, blobScope: 'workspace', sha256: revision,
        targetPath: 'assets/quiet.wav' }, projectId);
      assert.equal((await sweep()).requeued, 1);
      const job = await queue.getJob(id);
      assert.ok(job);
      const events: unknown[] = [];
      for (const final of [false, true]) {
        await assert.rejects(processMediaIngestJob({
          ...ingest, isFinalAttempt: final, runFfmpegCommand: async () => { throw new Error('test'); },
          eventBus: { async publish(_, event) { events.push(event); return 1; } },
        }, 'loudness_normalize', job.data), /test/);
        assert.equal((await read(id)).state, final ? 'failed' : 'queued');
        assert.equal(events.length, final ? 1 : 0);
      }
      await job.remove();
    });

    await t.test('a failed claim release expires after an ordinary retry finishes without a stall', async () => {
      for (const outcome of ['completed', 'failed']) {
        const id = await insert('loudness_normalize', { targetLufs: -16, blobScope: 'workspace', sha256: revision,
          targetPath: 'assets/orphan.wav' }, projectId);
        assert.equal((await sweep()).requeued, 1);
        const token = randomUUID();
        const job = await worker.getNextJob(token, { block: false });
        assert.ok(job);
        assert.equal(job.id, id);
        const abandoned = await claimIngest(ingest, job.data, 'loudness_normalize');
        assert.ok(abandoned);
        clearInterval(abandoned.heartbeat);
        const before = commands;
        const skipped = await processMediaIngestJob(ingest, 'loudness_normalize', job.data);
        assert.deepEqual(skipped, { jobId: id, skipped: true });
        if (outcome === 'completed') await job.moveToCompleted(skipped, token, false);
        else {
          job.discard();
          await job.moveToFailed(new Error('worker stopped'), token, false);
        }
        assert.equal(job.stalledCounter, 0);
        assert.equal((await sweep()).scanned, 0);
        await pool.query("update jobs set updated_at=now()-interval '11 minutes' where id=$1", [id]);
        assert.equal((await sweep()).failed, 1);
        assert.equal((await read(id)).state, 'failed');
        assert.equal(await job.getState(), outcome);
        assert.equal((await sweep()).scanned, 0);
        assert.equal(commands, before);
        await job.remove();
      }
    });

    await t.test('a stalled retry never repeats external work and an expired abandoned claim reaches failure', async () => {
      const id = await insert('queued', { kind: 'url', itemId: 'stalled', name: 'clip.png',
        targetPath: 'assets/clip.png', url: 'https://cdn.example.com/clip.png' }, projectId);
      assert.equal((await sweep()).requeued, 1);
      const first = await worker.getNextJob(randomUUID(), { block: false });
      assert.ok(first);
      assert.equal(first.id, id);
      const owner = await claimIngest(ingest, { jobId: id, workspaceId }, 'url_fetch');
      assert.ok(owner);
      clearInterval(owner.heartbeat);
      const age = () => pool.query("update jobs set updated_at = now() - interval '20 minutes' where id=$1", [id]);
      await age();
      assert.equal((await sweep()).present, 1, 'an active queue job must win even if the heartbeat is old');
      await pool.query('update jobs set updated_at=now() where id=$1', [id]);
      const redis = await queue.client;
      await redis.del(queue.toKey(id) + ':lock', queue.toKey('stalled-check'));
      await worker.scripts.moveStalledJobsToWait();
      await redis.del(queue.toKey('stalled-check'));
      await worker.scripts.moveStalledJobsToWait();
      const token = randomUUID();
      const retry = await worker.getNextJob(token, { block: false });
      assert.ok(retry);
      assert.equal(retry.id, id);
      assert.ok(retry.stalledCounter > 0);
      const before = downloads;
      const skipped = await processMediaIngestJob(ingest, 'url_fetch', retry.data);
      assert.deepEqual(skipped, { jobId: id, skipped: true });
      await retry.moveToCompleted(skipped, token, false);
      assert.equal((await sweep()).scanned, 0, 'a fresh owner is protected');
      await age();
      assert.equal((await sweep()).failed, 1);
      assert.equal((await read(id)).state, 'failed');
      assert.equal(await retry.getState(), 'completed');
      assert.equal(downloads, before);
      await assert.rejects(completeIngest(db, { jobId: id, workspaceId }, owner.claimToken, {}), /COMMAND_CANCELLED/);
    });

    await t.test('a legacy project import notifies both progress streams only after the failure commits', async () => {
      const id = await insert('queued', { kind: 'upload_ticket', uploadId: randomUUID(), name: 'legacy.png' }, projectId);
      const notices = new Map<string, unknown>();
      const recovery = await reconcileMediaQueue(db, queue, logger, { async publish(channel, event) {
        assert.equal((await read(id)).state, 'failed');
        notices.set(channel, event);
        return 1;
      } });
      assert.equal(recovery.failed, 1);
      assert.equal(recovery.errors, 0);
      assert.equal(notices.size, 2);
      assert.ok(notices.has(jobChannel(id)));
      assert.ok(notices.has(projectChannel(workspaceId, projectId)));
      const project = notices.get(projectChannel(workspaceId, projectId)) as Record<string, unknown>;
      assert.equal(project.type, 'media-ingest-status');
      assert.equal(project.source, 'mcp_upload');
      assert.equal(project.jobId, id);
      assert.equal(project.state, 'failed');
    });

    await t.test('uncertain reads defer the decision and missing legacy constraints fail closed', async () => {
      const id = await insert('freeze_frame', { sha256: revision, timestampSec: 0, targetPath: 'assets/old.png' }, projectId);
      const redis = await queue.client;
      await redis.set(queue.toKey(id), 'unreadable');
      assert.equal((await sweep()).errors, 1);
      assert.equal((await read(id)).state, 'queued');
      await redis.del(queue.toKey(id));
      assert.equal((await sweep()).failed, 1);
      assert.equal((await read(id)).state, 'failed');
      assert.equal(await queue.getJob(id), undefined);
      const incomplete = await insert('queued', {});
      assert.equal((await sweep()).failed, 1);
      assert.equal((await read(incomplete)).state, 'failed');
      assert.equal(await queue.getJob(incomplete), undefined);
      const archive = await insert('export_archive', { exportJobId: randomUUID() });
      assert.equal((await sweep()).scanned, 0);
      assert.equal((await read(archive)).state, 'queued');
    });

    await t.test('every ingest handler skips running, terminal and deleted rows before touching files', async () => {
      for (const state of ['running', 'completed', 'failed', 'cancelled', 'deleted']) {
        const id = await insert('queued', { kind: 'url' });
        if (state === 'deleted') await pool.query('update jobs set deleted_at=now() where id=$1', [id]);
        else await pool.query('update jobs set state=$2 where id=$1', [id, state]);
        const before = await read(id);
        for (const name of ['upload_commit', 'url_fetch', 'loudness_normalize', 'freeze_frame'] as const) {
          const payload = { jobId: id, workspaceId, projectId, uploadId: randomUUID(), purpose: 'library_asset' as const,
            name: 'clip', requestId: randomUUID(), url: 'https://cdn.example.com/test.png', blobScope: 'workspace' as const,
            sha256: revision, targetLufs: -16, timestampSec: 0, targetPath: 'assets/result.png' };
          assert.deepEqual(await processMediaIngestJob(ingest, name, payload), { skipped: true, jobId: id });
        }
        assert.deepEqual(await read(id), before);
        assert.equal((await sweep()).scanned, 0);
      }
    });
  } finally {
    await worker.close();
  }
}
