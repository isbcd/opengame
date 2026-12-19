import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CreateBucketCommand } from '@aws-sdk/client-s3';
import { Queue, QueueEvents } from 'bullmq';
import { spawnManaged, stopChild } from '../server/child-processes.ts';
import { Pool } from 'pg';
import { SCULTA_PRESETS, type BuildScultaOptions } from '../server/media/sculta.ts';
import { blobKey, storage } from '../server/cloud/storage/index.ts';
import { download } from '../server/cloud/workers/media/fetch.ts';
import { extractFrames, probe, stitch } from '../server/cloud/workers/media/ffmpeg.ts';
import { processMedia } from '../server/cloud/workers/media/jobs.ts';
import { objects } from '../server/cloud/workers/media/objects.ts';
import { mediaConfig, withSandbox, type Sandbox } from '../server/cloud/workers/media/runtime.ts';
import { build, sculta } from '../server/cloud/workers/media/sculta.ts';

function testConfig({ env }: Pick<NodeJS.Process, 'env'>) {
  const integration = env.OPENTV_MEDIA_INTEGRATION === '1';
  return {
    integration, media: { skip: !integration && env.OPENTV_MEDIA_TOOLS !== '1' },
    redisPort: Number(env.OPENTV_TEST_REDIS_PORT || 56379),
    pgPort: Number(env.OPENTV_TEST_PG_PORT || 55432),
    minioPort: Number(env.OPENTV_TEST_MINIO_PORT || 59000),
    sandbox: (root: string) => mediaConfig({ ...env, TMPDIR: root }),
  };
}

const { integration, media, pgPort, minioPort, redisPort, sandbox } = testConfig(process);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lane-c-'));
  t.after(async () => {
    try { assert.deepEqual(await readdir(root), []); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return sandbox(root);
}

async function sample(s: Sandbox) {
  const file = join(s.dir, 'black.mp4');
  await s.run(s.config.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=1',
    '-c:v', 'libx264', file]);
  return file;
}

const subtitles = [
  { start: 0, end: 990, text: '\u4e2d' },
  { start: 1000, end: 1990, text: '\u6587' },
];

test('real FFmpeg mixes audio and burns distinct CJK glyphs into two clips', media, async t => {
  const config = await fixture(t);
  await withSandbox(config, async s => {
    const file = await sample(s);
    const clip = { file, info: await probe(s, file) };
    const tone = join(s.dir, 'tone.wav');
    await s.run(config.ffmpeg, ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=1.5', tone]);
    const out = await stitch(s, [clip, clip], [tone], subtitles);
    assert.equal(out.info.duration, 2);
    assert.equal(out.info.hasAudio, true);
    assert.equal((await readFile(out.cover)).readUInt16BE(), 0xffd8);
    const pixels: Buffer[] = [];
    for (const time of ['0.5', '1.5']) {
      const raw = join(s.dir, time + '.gray');
      await s.run(config.ffmpeg, ['-ss', time, '-protocol_whitelist', 'file,pipe', '-i', out.file,
        '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', raw]);
      const frame = await readFile(raw);
      assert.ok(frame.filter(value => value > 128).length > 30, 'visible text');
      pixels.push(frame);
    }
    assert.ok(pixels[0].filter((v, i) => Math.abs(v - pixels[1][i]) > 90).length > 30, 'distinct glyph shapes');
    const { sheet, frames } = await extractFrames(s, out.file, out.info);
    assert.equal(frames.length, 12);
    assert.equal((await readFile(sheet)).readUInt16BE(), 0xffd8);
    await writeFile(join(s.dir, 'playlist'), 'ffconcat version 1.0\nfile black.mp4\n');
    await assert.rejects(probe(s, 'playlist'));
    config.maxDuration = 1;
    await assert.rejects(stitch(s, [clip, clip], [], []), /duration/);
  });
});

const scene = { kind: 'sculta-build', code: 'cube = box(1, 2, 3)', views: ['front', 'iso'] } as const;

test('offline Sculta produces a GLB and two previews and cleans up invalid builds', media, async t => {
  const config = await fixture(t);
  await withSandbox(config, async s => {
    const preset: BuildScultaOptions = { code: SCULTA_PRESETS[0].code, unit: SCULTA_PRESETS[0].unit };
    const model = await sculta(s, build.parse({ ...scene, ...preset }));
    assert.equal((await readFile(model.glb)).toString('ascii', 0, 4), 'glTF');
    assert.equal(model.previews.length, 2);
    for (const { file } of model.previews) assert.equal((await readFile(file)).readUInt32BE(), 0x89504e47);
  });
  assert.throws(() => build.parse({ ...scene, views: '../../bad' }));
  await assert.rejects(withSandbox(config, s => sculta(s, build.parse({ ...scene, code: 'bad syntax!' }))));
});

// Opt in only with disposable loopback Redis, migrated PostgreSQL and MinIO (deploy/docker-compose.test.yml).
test('workspace CAS, concurrent template binding, job state, Sculta assets and projectless Adapt', {
  skip: !integration,
}, async t => {
  const config = await fixture(t);
  const db = new Pool({ host: '127.0.0.1', port: pgPort,
    database: 'opentv', user: 'postgres', password: 'local-test-only' });
  t.after(() => db.end());
  const ws = 'lane-c-' + randomUUID();
  const store = storage({ S3_BUCKET: ws, S3_REGION: 'us-east-1' }, {
    endpoint: 'http://127.0.0.1:' + minioPort, forcePathStyle: true,
    credentials: { accessKeyId: 'localtest', secretAccessKey: 'local-test-only' },
  });
  t.after(() => store.client.destroy());
  await store.client.send(new CreateBucketCommand({ Bucket: ws }));
  const blobs = objects(store, ws);
  await db.query("INSERT INTO tv_projects VALUES ($1,'p','member','test')", [ws]);
  await db.query("INSERT INTO tv_canvases(workspace_id,project_id,canvas_id) VALUES ($1,'p','c')", [ws]);
  await db.query("INSERT INTO tv_dag_runs VALUES ($1,'p','c','r',1)", [ws]);
  await db.query("INSERT INTO tv_project_assets VALUES ($1,'p','template',NULL,'https://8.8.8.8/video.mp4')", [ws]);
  async function queued(jobId: string) {
    await db.query("INSERT INTO tv_jobs VALUES ($1,$2,'r','n','member','editor','queued')", [ws, jobId]);
    return { workspaceId: ws, projectId: 'p', jobId };
  }
  await withSandbox(config, async s => {
    const video = await sample(s);
    let calls = 0;
    const fetchFile: typeof download = (sandbox, raw, name, direct) =>
      download(sandbox, raw, name, direct, async (_url, ip) => {
        assert.equal(ip, '8.8.8.8');
        calls++;
        return Object.assign(createReadStream(video), {
          statusCode: 200, headers: { 'content-type': 'video/mp4' },
        }) as unknown as IncomingMessage;
      });
    const jobs = [await queued('first'), await queued('second')];
    await Promise.all(jobs.map(scope => processMedia(db, blobs, config, {
      ...scope, kind: 'probe', assetId: 'template',
    }, false, fetchFile)));
    const count = calls;
    const { rows: [row] } = await db.query('SELECT ref_count FROM tv_workspace_blobs WHERE workspace_id=$1', [ws]);
    assert.equal(row.ref_count, '1');
    const result = await processMedia(db, blobs, config, { ...await queued('export'), kind: 'stitch',
      clips: ['template', 'template'], subtitles }, false, fetchFile);
    assert.equal(calls, count);
    assert.equal(result.metadata?.duration, 2);
    const { blobSha256 } = result.outputs.video;
    assert.equal(await store.hash(blobKey(ws, blobSha256)), blobSha256);
    assert.equal((await probe(s, await blobs.get(s, ws, blobSha256, 'roundtrip'))).duration, 2);
    const adapt = await processMedia(db, blobs, config, { workspaceId: ws, kind: 'adapt_analyze',
      sourceId: 'src', videoUrl: 'https://8.8.8.8/video.mp4' }, false, fetchFile);
    assert.equal(Object.keys(adapt.outputs).length, 14);
    assert.equal((await db.query('SELECT blob_sha256 FROM tv_adapt_sources WHERE workspace_id=$1', [ws]))
      .rows[0].blob_sha256, adapt.outputs.source.blobSha256);
    const model = await processMedia(db, blobs, config, { ...await queued('model'), ...scene, views: [...scene.views] });
    assert.deepEqual(Object.keys(model.outputs), ['glb', 'script', 'front', 'iso']);
    const view = await processMedia(db, blobs, config, { ...await queued('preview'), kind: 'sculta-render',
      scriptAssetId: model.outputs.script.assetId! });
    assert.ok(view.outputs.quad.assetId);
    await assert.rejects(processMedia(db, blobs, config, { ...await queued('missing'), kind: 'probe',
      assetId: 'unavailable' }), /Missing project/);
    const scope = await queued('other');
    await assert.rejects(processMedia(db, blobs, config, { ...scope, projectId: 'wrong', kind: 'probe',
      assetId: 'template' }), /unavailable/);
    const states = await db.query('SELECT job_id,status FROM tv_jobs WHERE workspace_id=$1', [ws]);
    for (const job of states.rows) assert.equal(job.status,
      job.job_id === 'missing' ? 'failed' : job.job_id === 'other' ? 'queued' : 'succeeded');
    const large = join(s.dir, 'large');
    await writeFile(large, Buffer.alloc(config.partBytes + 1, 1));
    const multipart = await blobs.put(s, ws, large, 'video/mp4');
    assert.equal(await store.hash(blobKey(ws, multipart.blobSha256)), multipart.blobSha256);
  });
  assert.equal(config.disk.available, 8589934592);

  // Send SIGTERM after BullMQ starts the job. The worker must drain it and close its clients.
  const connection = { url: 'redis://127.0.0.1:' + redisPort };
  const queue = new Queue('tv-worker-media', { connection });
  const events = new QueueEvents(queue.name, { connection });
  t.after(async () => { await Promise.all([queue.close(), events.close()]); });
  await events.waitUntilReady();
  const task = await queue.add('sculta-build', { ...await queued('drain'), ...scene });
  const worker = spawnManaged(process.execPath, ['--experimental-strip-types', 'server/cloud/workers/media/index.ts'], {
    env: {
      PATH: config.path, HOME: config.root, TMPDIR: config.root, SCULTA_BIN: config.sculta,
      DATABASE_URL: 'postgres://postgres:local-test-only@127.0.0.1:' + pgPort + '/opentv',
      REDIS_URL: connection.url, S3_BUCKET: ws, S3_REGION: 'us-east-1',
      AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:' + minioPort,
      AWS_ACCESS_KEY_ID: 'localtest', AWS_SECRET_ACCESS_KEY: 'local-test-only',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  t.after(() => stopChild(worker));
  const signal = AbortSignal.timeout(20000);
  events.on('active', ({ jobId }) => { if (jobId === task.id) worker.kill('SIGTERM'); });
  const [exit] = await once(worker, 'exit', { signal });
  assert.equal(exit, 0);
  const finished = await queue.getJob(task.id!);
  assert.equal(await finished?.getState(), 'completed', finished?.failedReason);
  assert.ok(finished?.returnvalue.outputs.glb.assetId);
});
