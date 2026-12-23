import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { Worker } from 'bullmq';
import type { DbHandle } from '../../src/db/client.ts';
import type { QueueService } from '../../src/infra/queues.ts';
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
  const eventBus = { publish: async () => 1, subscribe: async () => async () => {}, publishRenderWorkerHealth: async () => {} };
  await t.test('a cleaned BullMQ completion cannot render or overwrite an export twice', async () => {
    let renders = 0;
    const worker = new Worker(queues.renderExport.name, null, { connection: { url: promotedUrl }, autorun: false });
    const deps: RenderExportDeps = {
      db, storage, logger, workerId: randomUUID(), eventBus, captureWorkers: 1,
      runRenderCommand: async (_, _dir, args) => {
        renders++;
        await writeFile(args[args.indexOf('--output') + 1], Buffer.concat([Buffer.from('0000ftyp'), Buffer.alloc(40, renders)]));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    };
    const jobId = randomUUID();
    const payload = { jobId, workspaceId, projectId, versionId, revision, outputName: 'test.mov', format: 'mov' as const,
      phase1: true, skipArchive: true };
    await pool.query(`insert into jobs(id,workspace_id,project_id,version_id,revision,kind,state,stage,input_payload,updated_at)
      values($1,$2,$3,$4,$5,'export_render','queued','queued',$6,now()-interval '2 hours')`,
      [jobId, workspaceId, projectId, versionId, revision, payload]);
    const run = async () => {
      const token = randomUUID();
      const job = await worker.getNextJob(token, { block: false });
      assert.ok(job);
      assert.equal(job.id, jobId);
      const result = await processExportRenderJob(deps, job.data);
      await job.moveToCompleted(result, token, false);
      await job.remove();
      assert.equal(await queues.renderExport.getJob(jobId), undefined);
      return result;
    };
    try {
      await queues.enqueueRenderExport('export_render', payload);
      await run();
      const completed = await read(jobId);
      assert.equal(completed.state, 'completed');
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
}
