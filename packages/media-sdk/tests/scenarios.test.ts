import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createMediaClient,
  isMediaSdkError,
  MediaSdkError,
  type MediaProgressEvent,
  type MediaTaskCheckpoint,
  type MediaTelemetryEvent,
} from '../src/index.ts';
import { createNodeMediaClient } from '../src/node/index.ts';
import { defaultAmrRegistry } from '../src/registry/index.ts';

const MP4_HEADER = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9, 0, 0]);
const MP3_BYTES = Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch(err => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('OpenGame Desktop scenario: verifyBeforeRetry aborts paid retry cleanly when signed-in account switches (both conservative 409 & explicit maxBusyRetries 503)', async t => {
  let submitAttempts = 0;
  let busyAttempts = 0;
  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/images/generations') {
      submitAttempts += 1;
      res.statusCode = 409;
      res.setHeader('Retry-After', '0.25');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'request_in_progress' }));
      return;
    }
    if (req.url === '/api/v1/media/3d/tasks') {
      busyAttempts += 1;
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'service_unavailable' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  let activeAccount = 'user_A';
  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: async () => `token_${activeAccount}`,
    allowPrivateUrls: true,
    idempotentRetries: true,
    registry: defaultAmrRegistry,
    verifyBeforeRetry: () => {
      if (activeAccount !== 'user_A') {
        throw new MediaSdkError('Signed-in account changed before retry', {
          code: 'account_changed',
          source: 'local',
          retryable: false,
        });
      }
    },
    onProgress: ev => {
      if (ev.phase === 'reconnecting') activeAccount = 'user_B';
    },
  });

  // 1. Default conservative policy retries 409 request_in_progress -> verifyBeforeRetry aborts on account switch
  await assert.rejects(
    () => client.images.submit({ model: 'seedream-5.5', prompt: 'hero icon' }),
    err => isMediaSdkError(err) && err.code === 'account_changed',
  );
  assert.equal(submitAttempts, 1, 'must NOT issue a second paid POST after account switched');

  // 2. Explicit submitRetry.maxBusyRetries on 503 service_unavailable also honors verifyBeforeRetry
  activeAccount = 'user_A';
  await assert.rejects(
    () =>
      client.threeD.submit({
        model: 'tripo-3.0',
        operation: 'text_to_model',
        prompt: 'knight',
        submitRetry: { maxBusyRetries: 3, baseDelayMs: 20 },
      }),
    err => isMediaSdkError(err) && err.code === 'account_changed',
  );
  assert.equal(busyAttempts, 1, 'must NOT issue a second paid 3D POST after account switched');
});

test('Cloud / Edge scenario: openDownloadStream streams 302-redirected video without leaking Authorization', async t => {
  const payload = Buffer.concat([MP4_HEADER, Buffer.alloc(4096, 0x33)]);
  let cdnAuth: string | undefined;

  const cdn = await startServer((req, res) => {
    cdnAuth = req.headers.authorization;
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(payload.byteLength));
    res.end(payload);
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/videos/tasks/mvt_stream/content') {
      assert.equal(req.headers.authorization, 'Bearer cloud-key');
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/stream.mp4`);
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/assets/ma_42') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ asset_id: 'ma_42', url: `${cdn.url}/a.png`, mime_type: 'image/png' }));
      return;
    }
    if (req.url === '/api/v1/media/assets/ma_42/content') {
      res.setHeader('Content-Type', 'image/png');
      res.end(PNG_BYTES);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const cloud = createMediaClient({
    baseUrl: api.url,
    auth: 'cloud-key',
    allowPrivateUrls: true,
    headers: { 'X-Service': 'opengame-cloud-pilot' },
  });

  const stream = await cloud.openDownloadStream(`${cloud.config.mediaApiBase}/videos/tasks/mvt_stream/content`, {
    authenticated: true,
  });
  try {
    assert.equal(stream.status, 200);
    assert.equal(cdnAuth, undefined, 'CDN must not receive Authorization');
    const chunks: Uint8Array[] = [];
    const reader = stream.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const collected = Buffer.concat(chunks.map(c => Buffer.from(c)));
    assert.deepEqual(collected, payload);
  } finally {
    stream.cleanup();
  }

  const assetMeta = await cloud.assets.get('ma_42');
  assert.equal(assetMeta.asset_id, 'ma_42');
  const assetBytes = await cloud.assets.download('ma_42');
  assert.equal(assetBytes.mimeType, 'image/png');
});

test('Multi-step 3D pipeline (text_to_model -> rig -> retarget) shares one deadline and supports mid-pipeline checkpoint resume', async t => {
  const submittedOps: Array<{ operation: string; original_model_task_id?: unknown }> = [];
  const api = await startServer((req, res, body) => {
    if (req.url === '/api/v1/media/3d/tasks' && req.method === 'POST') {
      const parsed = JSON.parse(body.toString('utf8')) as { operation: string; parameters?: Record<string, unknown> };
      submittedOps.push({
        operation: parsed.operation,
        original_model_task_id: parsed.parameters?.original_model_task_id,
      });
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: `m3d_${parsed.operation}`, status: 'queued' }));
      return;
    }
    if (req.url?.startsWith('/api/v1/media/3d/tasks/m3d_')) {
      const taskId = req.url.split('/').pop()!;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: taskId, status: 'succeeded', model: 'tripo-3.0', artifacts: [{ name: `${taskId}.glb` }] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const checkpoints: MediaTaskCheckpoint[] = [];
  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    allowPrivateUrls: true,
    pollIntervalMs: 50,
    onTaskSubmitted: cp => { checkpoints.push(cp); },
  });

  const sharedDeadline = client.threeD.createPipelineDeadline(30_000);
  const base = await client.threeD.generate({
    model: 'tripo-3.0',
    operation: 'text_to_model',
    prompt: 'Armored knight A-pose',
    deadlineAt: sharedDeadline,
  });
  const rig = await client.threeD.generate({
    model: 'tripo-3.0',
    operation: 'rig',
    parameters: { original_model_task_id: base.taskId },
    deadlineAt: sharedDeadline,
  });
  const retarget = await client.threeD.generate({
    model: 'tripo-3.0',
    operation: 'retarget',
    parameters: { original_model_task_id: rig.taskId, animation: 'preset:run' },
    deadlineAt: sharedDeadline,
  });

  assert.deepEqual(submittedOps, [
    { operation: 'text_to_model', original_model_task_id: undefined },
    { operation: 'rig', original_model_task_id: 'm3d_text_to_model' },
    { operation: 'retarget', original_model_task_id: 'm3d_rig' },
  ]);
  assert.deepEqual(checkpoints.map(c => c.taskId), ['m3d_text_to_model', 'm3d_rig', 'm3d_retarget']);

  // Crash recovery: resume step 3 directly without re-running steps 1 & 2
  const resumed = await client.threeD.resume(checkpoints[2].taskId);
  assert.equal(resumed.taskId, retarget.taskId);
  assert.equal(submittedOps.length, 3, 'resume must not submit any new paid task');
});

test('resilience edge cases: 409 request_in_progress submit recovery, non-JSON 200, 403 tier gate, poll timeout (resumable), and abort', async t => {
  let inProgressHits = 0;
  const seenKeys: string[] = [];

  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/images/generations' && req.method === 'POST') {
      seenKeys.push(String(req.headers['idempotency-key'] ?? ''));
      inProgressHits += 1;
      if (inProgressHits === 1) {
        res.statusCode = 409;
        res.setHeader('Retry-After', '0.1');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'request_in_progress' }));
        return;
      }
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mit_recovered', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_slow') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mit_slow', status: 'running', model: 'seedream-5.5' }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks') {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'media_tier_not_included' }));
      return;
    }
    if (req.url === '/api/v1/media/models?include_audio=true') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html');
      res.end('<html>Bad Gateway Proxy</html>');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    allowPrivateUrls: true,
    idempotentRetries: true,
    pollIntervalMs: 50,
  });

  // 409 request_in_progress retries with IDENTICAL Idempotency-Key
  const receipt = await client.images.submit({ model: 'seedream-5.5', prompt: 'test', idempotencyKey: 'stable-key-1' });
  assert.equal(receipt.taskId, 'mit_recovered');
  assert.deepEqual(seenKeys, ['stable-key-1', 'stable-key-1']);

  // Non-JSON 200 returns clean MediaSdkError
  await assert.rejects(
    () => client.models.list(),
    err => isMediaSdkError(err) && err.code === 'invalid_json_response' && err.retryable === false,
  );

  // 403 media_tier_not_included is structured & non-retryable
  await assert.rejects(
    () => client.videos.submit({ model: 'wan-2.7', prompt: 'test' }),
    err => isMediaSdkError(err) && err.status === 403 && err.code === 'media_tier_not_included' && err.retryable === false,
  );

  // Polling timeout preserves taskId & retryable=true & remoteTerminal=false (caller can resume!)
  await assert.rejects(
    () => client.images.wait('mit_slow', { timeoutMs: 120, pollIntervalMs: 50 }),
    err => isMediaSdkError(err) && err.code === 'timeout' && err.retryable === true && err.remoteTerminal === false && err.taskId === 'mit_slow',
  );

  // Caller abort produces non-retryable aborted error
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 70);
  await assert.rejects(
    () => client.images.wait('mit_slow', { signal: ac.signal, pollIntervalMs: 50, timeoutMs: 10_000 }),
    err => isMediaSdkError(err) && err.code === 'aborted' && err.retryable === false,
  );
});

test('P0-1 anti-double-billing: 429 scheduler requeue NEVER re-uploads files and ALWAYS reuses identical Idempotency-Key & payload across image edit, video, and 3D', async t => {
  let uploadPresignCount = 0;
  let storagePutCount = 0;
  let commitCount = 0;

  const submitRecords: Record<string, Array<{ key: string; jobId: string; body: string }>> = {
    edit: [],
    video: [],
    '3d': [],
  };
  let activeDuringCooldown: number | undefined;

  const storage = await startServer((_req, res) => {
    storagePutCount += 1;
    res.statusCode = 200;
    res.end();
  });
  t.after(() => storage.close());

  let clientRef: ReturnType<typeof createMediaClient> | undefined;

  const api = await startServer((req, res, body) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/v1/media/uploads' && req.method === 'POST') {
      uploadPresignCount += 1;
      res.statusCode = 201;
      res.end(JSON.stringify({
        asset_id: `ma_memo_${uploadPresignCount}`,
        upload_url: `${storage.url}/obj/${uploadPresignCount}`,
        upload_expires_in_seconds: 300,
      }));
      return;
    }
    if (url.startsWith('/api/v1/media/uploads/') && url.endsWith('/commit')) {
      commitCount += 1;
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    const handleSubmit = (bucket: 'edit' | 'video' | '3d', taskId: string) => {
      const list = submitRecords[bucket];
      list.push({
        key: String(req.headers['idempotency-key'] ?? ''),
        jobId: String(req.headers['x-openmotion-job-id'] ?? ''),
        body: body.toString('utf8'),
      });
      if (list.length === 1) {
        res.statusCode = 429;
        res.setHeader('Retry-After', '0.06');
        res.end(JSON.stringify({ error: 'server_busy' }));
        // Verify scheduler releases slot during cooldown (checked shortly after 429 returns)
        setTimeout(() => {
          if (bucket === 'edit' && clientRef?.scheduler) {
            activeDuringCooldown = clientRef.scheduler.stats().activeTotal;
          }
        }, 15);
        return;
      }
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: taskId, status: 'queued' }));
    };
    if (url === '/api/v1/media/images/edits' && req.method === 'POST') {
      handleSubmit('edit', 'mit_memo_edit');
      return;
    }
    if (url === '/api/v1/media/videos/tasks' && req.method === 'POST') {
      handleSubmit('video', 'mvt_memo_vid');
      return;
    }
    if (url === '/api/v1/media/3d/tasks' && req.method === 'POST') {
      handleSubmit('3d', 'm3d_memo_3d');
      return;
    }
    if (url === '/api/v1/media/images/tasks/mit_memo_edit') {
      res.end(JSON.stringify({ task_id: 'mit_memo_edit', status: 'succeeded', model: 'seedream-5.5', assets: [{ url: `${storage.url}/out.png` }] }));
      return;
    }
    if (url === '/api/v1/media/videos/tasks/mvt_memo_vid') {
      res.end(JSON.stringify({ task_id: 'mvt_memo_vid', status: 'succeeded', model: 'wan-2.7' }));
      return;
    }
    if (url === '/api/v1/media/3d/tasks/m3d_memo_3d') {
      res.end(JSON.stringify({ task_id: 'm3d_memo_3d', status: 'succeeded', model: 'tripo-3.0', artifacts: [{ name: 'mesh.glb' }] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    allowPrivateUrls: true,
    pollIntervalMs: 20,
    attribution: { sourceProduct: 'opengame' },
    // Deliberately pass maxBusyRetries: 3 alongside concurrency to prove schedulerActive forces maxBusyRetries: 0!
    submitRetry: { maxBusyRetries: 3, baseDelayMs: 10 },
    concurrency: {
      maxConcurrent: 2,
      baseBusyCooldownMs: 60,
      maxBusyCooldownMs: 200,
      maxBusyRequeues: 2,
    },
  });
  clientRef = client;

  // 1. Image edit with 2 raw files (image + mask) -> 2 uploads total, NEVER 4
  const editRes = await client.images.edit({
    model: 'seedream-5.5',
    prompt: 'replace sky',
    images: [new Uint8Array(PNG_BYTES)],
    mask: new Uint8Array(JPEG_BYTES),
  });
  assert.equal(editRes.taskId, 'mit_memo_edit');
  assert.equal(activeDuringCooldown, 0, 'scheduler MUST release concurrency slot on 429 instead of holding it inside retryIdempotentSubmit');
  assert.equal(submitRecords.edit.length, 2);
  assert.equal(submitRecords.edit[0].key, submitRecords.edit[1].key, 'image edit requeue must reuse exact Idempotency-Key');
  assert.equal(submitRecords.edit[0].jobId, submitRecords.edit[1].jobId, 'image edit requeue must reuse exact X-OpenMotion-Job-Id');
  assert.equal(submitRecords.edit[0].body, submitRecords.edit[1].body, 'image edit requeue must send identical payload with same asset_ids');

  // 2. Video generate with 3 raw files (image + video + audio) -> +3 uploads total (5 cumulative)
  const vidRes = await client.videos.generate({
    model: 'wan-2.7',
    prompt: 'animate',
    images: [{ input: new Uint8Array(PNG_BYTES), role: 'first_frame' }],
    videos: [new Uint8Array(MP4_HEADER)],
    audios: [new Uint8Array(MP3_BYTES)],
  });
  assert.equal(vidRes.taskId, 'mvt_memo_vid');
  assert.equal(submitRecords.video.length, 2);
  assert.equal(submitRecords.video[0].key, submitRecords.video[1].key);
  assert.equal(submitRecords.video[0].body, submitRecords.video[1].body);

  // 3. 3D generate with 1 raw file -> +1 upload total (6 cumulative)
  const d3Res = await client.threeD.generate({
    model: 'tripo-3.0',
    operation: 'image_to_model',
    images: [new Uint8Array(PNG_BYTES)],
  });
  assert.equal(d3Res.taskId, 'm3d_memo_3d');
  assert.equal(submitRecords['3d'].length, 2);
  assert.equal(submitRecords['3d'][0].key, submitRecords['3d'][1].key);
  assert.equal(submitRecords['3d'][0].body, submitRecords['3d'][1].body);

  // Exact total uploads across all 3 requeued calls: 2 + 3 + 1 = 6 (ZERO re-uploads!)
  assert.equal(uploadPresignCount, 6);
  assert.equal(storagePutCount, 6);
  assert.equal(commitCount, 6);
});

test('P1-1: telemetry & progress accuracy — zero onProgress double-firing, 3D/World real operation, requeue timing, empty_media_output remoteTerminal, and two-step submit/wait/resume telemetry without double-emission', async t => {
  let requeueHits = 0;
  const api = await startServer(async (req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/v1/media/3d/tasks' && req.method === 'POST') {
      requeueHits += 1;
      if (requeueHits === 1) {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: 'server_busy' }));
        return;
      }
      await new Promise(r => setTimeout(r, 15));
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'm3d_op_1', status: 'queued' }));
      return;
    }
    if (url === '/api/v1/media/3d/tasks/m3d_op_1') {
      res.end(JSON.stringify({ task_id: 'm3d_op_1', status: 'succeeded', model: 'tripo-3.0', artifacts: [{ name: 'mesh.glb' }] }));
      return;
    }
    if (url === '/api/v1/media/worlds/tasks' && req.method === 'POST') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'invalid_request', issues: [{ path: 'prompt', message: 'too long' }] }));
      return;
    }
    if (url === '/api/v1/media/images/generations' && req.method === 'POST') {
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'mit_two_step', status: 'queued' }));
      return;
    }
    if (url === '/api/v1/media/images/tasks/mit_two_step') {
      res.end(JSON.stringify({ task_id: 'mit_two_step', status: 'succeeded', model: 'gpt-image-2', assets: [{ url: `${api.url}/out.png` }] }));
      return;
    }
    if (url === '/api/v1/media/images/tasks/mit_empty') {
      res.end(JSON.stringify({ task_id: 'mit_empty', status: 'succeeded', model: 'gpt-image-2', assets: [] }));
      return;
    }
    if (url === '/api/v1/media/audio/tasks/mat_empty') {
      res.end(JSON.stringify({ task_id: 'mat_empty', status: 'succeeded', model: 'byteplus-tts-2', assets: [] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const clientProgress: MediaProgressEvent[] = [];
  const telemetry: MediaTelemetryEvent[] = [];

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    allowPrivateUrls: true,
    pollIntervalMs: 20,
    concurrency: { maxConcurrent: 2, baseBusyCooldownMs: 80, maxBusyCooldownMs: 200, maxBusyRequeues: 2 },
    onProgress: ev => { clientProgress.push(ev); },
    onTelemetry: ev => { telemetry.push(ev); },
  });

  // 1. 3D generate with 429 requeue: verify real operation, requeue queueWaitMs/submitMs, and ZERO onProgress double-firing
  const res3d = await client.threeD.generate({
    model: 'tripo-3.0',
    operation: 'text_to_model',
    prompt: 'dragon statue',
  });
  assert.equal(res3d.taskId, 'm3d_op_1');

  // Verify clientProgress did NOT double-fire any phase
  assert.equal(clientProgress.filter(e => e.phase === 'succeeded').length, 1, 'onProgress must fire ONCE for succeeded');
  assert.equal(clientProgress.filter(e => e.phase === 'submitting').length, 2, 'onProgress must fire ONCE per submit attempt (2 attempts = 2 events, never 4)');
  assert.equal(clientProgress.filter(e => e.phase === 'queued_locally').length, 1, 'onProgress must fire ONCE for queued_locally requeue');

  // Verify telemetry for 3D generate: exactly 1 task_submitted + 1 task_finished, both with real operation 'text_to_model'
  assert.equal(telemetry.length, 2);
  assert.equal(telemetry[0].event, 'task_submitted');
  assert.equal(telemetry[0].operation, 'text_to_model');
  assert.equal(telemetry[1].event, 'task_finished');
  assert.equal(telemetry[1].operation, 'text_to_model', '3D task_finished.operation MUST preserve real operation, never hardcoded spatial');
  assert.ok(telemetry[1].queueWaitMs >= 65, `queueWaitMs (${telemetry[1].queueWaitMs}ms) must reflect ~80ms requeue cooldown`);
  assert.ok(telemetry[1].submitMs < 65, `submitMs (${telemetry[1].submitMs}ms) must reflect final attempt only, not cooldown`);

  // 2. World submit failure BEFORE checkpoint still preserves real operation 'atlasGenerate'
  telemetry.length = 0;
  await assert.rejects(() =>
    client.worlds.generate({ model: 'worldlabs-atlas', operation: 'atlasGenerate', prompt: 'x' }),
  );
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].event, 'task_finished');
  assert.equal(telemetry[0].operation, 'atlasGenerate');
  assert.equal(telemetry[0].outcome, 'failed');

  // 3. Standalone two-step submit() + wait() / resume() emits exact telemetry without double-emission
  telemetry.length = 0;
  clientProgress.length = 0;
  const receipt = await client.images.submit({ model: 'gpt-image-2', prompt: 'two step' });
  assert.equal(receipt.taskId, 'mit_two_step');
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].event, 'task_submitted');
  assert.equal(telemetry[0].operation, 'generations');
  assert.equal(clientProgress.filter(e => e.phase === 'submitting').length, 1, 'standalone submit onProgress must fire ONCE');

  const waited = await client.images.resume(receipt.taskId, { model: receipt.model, operation: 'generations' });
  assert.equal(waited.taskId, 'mit_two_step');
  assert.equal(telemetry.length, 2);
  assert.equal(telemetry[1].event, 'task_finished');
  assert.equal(telemetry[1].outcome, 'succeeded');
  assert.equal(telemetry[1].operation, 'generations');
  assert.equal(telemetry[1].assetCount, 1);
  assert.equal(telemetry[1].remoteTerminal, true);
  assert.equal(clientProgress.filter(e => e.phase === 'succeeded').length, 1, 'standalone resume onProgress must fire ONCE');

  // 4. Standalone submit failure emits task_finished(failed)
  telemetry.length = 0;
  await assert.rejects(() => client.worlds.submit({ model: 'worldlabs-atlas', operation: 'atlasGenerate', prompt: 'x' }));
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].event, 'task_finished');
  assert.equal(telemetry[0].outcome, 'failed');
  assert.equal(telemetry[0].operation, 'atlasGenerate');

  // 5. One-step generate() emits EXACTLY 1 task_submitted + 1 task_finished (zero double-emission from internal submit/wait!)
  telemetry.length = 0;
  await client.images.generate({ model: 'gpt-image-2', prompt: 'one step' });
  assert.equal(telemetry.length, 2);
  assert.equal(telemetry[0].event, 'task_submitted');
  assert.equal(telemetry[1].event, 'task_finished');

  // 6. empty_media_output is marked remoteTerminal: true (both image & audio)
  telemetry.length = 0;
  await assert.rejects(
    () => client.images.wait('mit_empty'),
    err => isMediaSdkError(err) && err.code === 'empty_media_output' && err.remoteTerminal === true,
  );
  assert.equal(telemetry[0].event, 'task_finished');
  assert.equal(telemetry[0].remoteTerminal, true);
  assert.equal(telemetry[0].errorCode, 'empty_media_output');

  await assert.rejects(
    () => client.audio.wait('mat_empty'),
    err => isMediaSdkError(err) && err.code === 'empty_media_output' && err.remoteTerminal === true,
  );
});

test('P1-3: end-to-end timeoutMs & deadlineAt across submit, stalled poll getTask, upload, and full generate pipeline', async t => {
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const scheduleDelay = (ms: number, fn: () => void) => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      fn();
    }, ms);
    pendingTimers.add(timer);
  };
  t.after(() => {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
  });

  const api = await startServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/v1/media/images/generations' && req.method === 'POST') {
      // Slow submit (500ms) -> must time out at caller's 100ms timeoutMs, NOT 90s!
      scheduleDelay(500, () => {
        if (!res.writableEnded) {
          res.statusCode = 202;
          res.end(JSON.stringify({ task_id: 'mit_never', status: 'queued' }));
        }
      });
      return;
    }
    if (url === '/api/v1/media/images/tasks/mit_stalled_get') {
      // Stalled GET poll (500ms) -> wait({ timeoutMs: 100 }) must abort GET via effectiveDeadline!
      scheduleDelay(500, () => {
        if (!res.writableEnded) {
          res.end(JSON.stringify({ task_id: 'mit_stalled_get', status: 'running', model: 'gpt-image-2' }));
        }
      });
      return;
    }
    if (url === '/api/v1/media/uploads' && req.method === 'POST') {
      // Slow presign (80ms)
      scheduleDelay(80, () => {
        if (!res.writableEnded) {
          res.statusCode = 201;
          res.end(JSON.stringify({
            asset_id: 'ma_slow_upl',
            upload_url: `${api.url}/slow-put`,
            upload_expires_in_seconds: 300,
          }));
        }
      });
      return;
    }
    if (url === '/slow-put' && req.method === 'PUT') {
      scheduleDelay(80, () => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end();
        }
      });
      return;
    }
    if (url === '/api/v1/media/uploads/ma_slow_upl/commit' && req.method === 'POST') {
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    if (url === '/api/v1/media/images/edits' && req.method === 'POST') {
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'mit_stalled_get', status: 'queued' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    allowPrivateUrls: true,
    idempotentRetries: true,
    pollIntervalMs: 50,
  });

  // 1. submitMediaTask honors controls.timeoutMs (aborts ~100ms, never hangs for 90s request timeout)
  const t0 = Date.now();
  await assert.rejects(
    () => client.images.submit({ model: 'gpt-image-2', prompt: 'slow submit', timeoutMs: 100 }),
    err => isMediaSdkError(err) && err.code === 'timeout',
  );
  assert.ok(Date.now() - t0 < 400, 'submit must abort near 100ms timeoutMs');

  // 2. pollTaskUntilTerminal passes effectiveDeadline into getTask so stalled GET aborts near 100ms & keeps taskId
  const t1 = Date.now();
  await assert.rejects(
    () => client.images.wait('mit_stalled_get', { timeoutMs: 100 }),
    err => isMediaSdkError(err) && err.code === 'timeout' && err.taskId === 'mit_stalled_get',
  );
  assert.ok(Date.now() - t1 < 400, 'stalled GET poll must abort via effectiveDeadline');

  // 3. uploads.upload enforces deadlineAt across presign + PUT + commit
  const t2 = Date.now();
  await assert.rejects(
    () => client.uploads.upload(new Uint8Array(PNG_BYTES), { deadlineAt: Date.now() + 110 }),
    err => isMediaSdkError(err) && err.code === 'timeout',
  );
  assert.ok(Date.now() - t2 < 400, 'upload must abort when deadlineAt expires mid-PUT');

  // 4. images.edit shares ONE effectiveDeadline across upload (~160ms) + submit + wait
  const t3 = Date.now();
  await assert.rejects(
    () =>
      client.images.edit({
        model: 'seedream-5.5',
        prompt: 'shared budget',
        images: [new Uint8Array(PNG_BYTES)],
        timeoutMs: 220,
      }),
    err => isMediaSdkError(err) && err.code === 'timeout',
  );
  assert.ok(Date.now() - t3 < 450, 'edit must share one 220ms deadline across upload + submit + wait');
});
