import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createMediaClient,
  isMediaSdkError,
  MediaSdkError,
  type MediaTaskCheckpoint,
} from '../src/index.ts';
import { createNodeMediaClient } from '../src/node/index.ts';
import { defaultAmrRegistry } from '../src/registry/index.ts';

const MP4_HEADER = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);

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

test('OpenGame Desktop scenario: verifyBeforeRetry aborts paid retry cleanly when signed-in account switches', async t => {
  let submitAttempts = 0;
  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/images/generations') {
      submitAttempts += 1;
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

  await assert.rejects(
    () => client.images.submit({ model: 'seedream-5.5', prompt: 'hero icon' }),
    err => isMediaSdkError(err) && err.code === 'account_changed',
  );
  assert.equal(submitAttempts, 1, 'must NOT issue a second paid POST after account switched');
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
