import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createMediaClient,
  detectMediaType,
  detectUploadMime,
  isMediaSdkError,
  MediaSdkError,
  normalizeMediaBaseUrl,
  redactSecrets,
  type MediaProgressEvent,
  type MediaTaskCheckpoint,
} from '../src/index.ts';
import { createMediaRegistry, defaultAmrRegistry } from '../src/registry/index.ts';

// Minimal valid magic-byte fixtures
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9, 0, 0]);
const MP4_BYTES = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const GLB_BYTES = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 24, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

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

test('URL normalization, magic-byte sniffing, and secret redaction', () => {
  assert.equal(normalizeMediaBaseUrl().mediaApiBase, 'https://amr-api.open-design.ai/api/v1/media');
  assert.equal(normalizeMediaBaseUrl('https://example.com/api/v1/media/').mediaApiBase, 'https://example.com/api/v1/media');
  assert.equal(normalizeMediaBaseUrl('https://example.com/proxy').mediaApiBase, 'https://example.com/proxy/api/v1/media');

  assert.equal(detectUploadMime(PNG_BYTES), 'image/png');
  assert.equal(detectUploadMime(JPEG_BYTES), 'image/jpeg');
  assert.equal(detectUploadMime(MP4_BYTES), 'video/mp4');
  assert.equal(detectUploadMime(MP3_BYTES), 'audio/mpeg');
  assert.deepEqual(detectMediaType(GLB_BYTES), { mimeType: 'model/gltf-binary', extension: 'glb' });

  const redacted = redactSecrets('Failed with Bearer secret_token_123456789 at https://cdn.test/a?X-Amz-Signature=deadbeef99&ok=1');
  assert.equal(redacted.includes('secret_token_123456789'), false);
  assert.equal(redacted.includes('deadbeef99'), false);
  assert.equal(redacted.includes('[REDACTED]'), true);
});

test('catalog discovery (ADR 0005 only, never expand=schema) + pricing estimate + optional registry patching', async t => {
  const seenPaths: string[] = [];
  let pricingBody: Record<string, unknown> | undefined;

  const api = await startServer((req, res, body) => {
    seenPaths.push(req.url ?? '');
    assert.equal(req.headers.authorization, 'Bearer test-key-1');
    if (req.url === '/api/v1/media/models?include_audio=true') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          models: [
            { model: 'seedream-5.5', kind: 'image', capabilities: { edits: true, sizes: ['1K', '2K'] } },
            { model: 'hy-3d-3.6', kind: '3d_generations', capabilities: {} },
            { model: 'disabled-model', kind: 'image', enabled: false, capabilities: {} },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/v1/media/pricing/estimate') {
      pricingBody = JSON.parse(body.toString('utf8'));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ credits: 42.5, exact: true, is_estimate: true, range: false }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: async () => 'test-key-1',
    allowPrivateUrls: true,
    registry: defaultAmrRegistry,
  });

  const models = await client.models.list();
  assert.deepEqual(seenPaths, ['/api/v1/media/models?include_audio=true']);
  assert.equal(seenPaths.some(p => p.includes('expand=schema')), false);
  assert.equal(models.length, 2);
  const seedream = models.find(m => m.model === 'seedream-5.5')!;
  assert.equal(seedream.capabilities.max_input_images, 10, 'registry fills missing image edit cap');
  const hy = models.find(m => m.model === 'hy-3d-3.6')!;
  assert.ok(hy.operations?.includes('retopology'), 'registry fills missing spatial operations');
  assert.equal(hy.limits?.max_prompt_length, 1024);

  const rawModels = await client.models.list({ registry: false });
  assert.equal(rawModels.find(m => m.model === 'hy-3d-3.6')?.operations, undefined);

  const est = await client.pricing.estimate({
    model: 'hy-3d-3.6',
    taskOperation: 'retopology',
    highThinking: true,
  });
  assert.deepEqual(est, { credits: 42.5, exact: true, isEstimate: true, range: false });
  assert.equal(pricingBody?.task_operation, 'retopology');
  assert.equal(pricingBody?.high_thinking, true);
});

test('three-step uploads: strips Auth on storage PUT, retries PUT 503, recovers commit 409, recovers API 413 once via prepareUpload', async t => {
  const storageAuthHeaders: Array<string | undefined> = [];
  let uploadCalls = 0;
  let putCalls = 0;
  let commitCalls = 0;

  const storage = await startServer((req, res) => {
    storageAuthHeaders.push(req.headers.authorization);
    putCalls += 1;
    if (putCalls === 1) {
      res.statusCode = 503;
      res.end('transient storage outage');
      return;
    }
    res.statusCode = 200;
    res.end();
  });
  t.after(() => storage.close());

  const api = await startServer((req, res, body) => {
    if (req.url === '/api/v1/media/uploads' && req.method === 'POST') {
      uploadCalls += 1;
      const parsed = JSON.parse(body.toString('utf8')) as { size_bytes: number; mime_type: string };
      // Simulate pre-OPEND-5519 legacy 2 MiB rejection on first oversized payload
      if (parsed.size_bytes > 2 * 1024 * 1024) {
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'asset_too_large' }));
        return;
      }
      res.statusCode = 201;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        asset_id: `ma_${uploadCalls}`,
        upload_url: `${storage.url}/upload/${uploadCalls}`,
        upload_expires_in_seconds: 300,
      }));
      return;
    }
    if (req.url?.startsWith('/api/v1/media/uploads/') && req.url.endsWith('/commit')) {
      commitCalls += 1;
      assert.ok(req.headers['idempotency-key'], 'commit must send Idempotency-Key');
      if (commitCalls === 1) {
        res.statusCode = 409;
        res.setHeader('Retry-After', '0.25');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'request_in_progress' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const oversizedPng = new Uint8Array(2 * 1024 * 1024 + 512);
  oversizedPng.set(PNG_BYTES, 0);

  let prepareCalls = 0;
  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'secret-token',
    allowPrivateUrls: true,
    idempotentRetries: true,
    prepareUpload: candidate => {
      prepareCalls += 1;
      if (candidate.targetMaxBytes) {
        return { bytes: PNG_BYTES, mimeType: 'image/png' };
      }
      return { bytes: candidate.bytes, mimeType: candidate.mimeType };
    },
  });

  const uploaded = await client.uploads.upload(oversizedPng);
  assert.equal(uploaded.assetId, 'ma_2');
  assert.equal(uploaded.mimeType, 'image/png');
  assert.equal(uploaded.bytes, PNG_BYTES.byteLength);
  assert.equal(uploaded.kind, 'image');
  assert.equal(prepareCalls, 2, 'prepareUpload invoked initially and once for 413 recovery');
  assert.equal(uploadCalls, 2);
  assert.equal(putCalls, 2, 'storage PUT retried transient 503');
  assert.equal(commitCalls, 2, 'commit recovered from 409 request_in_progress');
  assert.deepEqual(storageAuthHeaders, [undefined, undefined], 'Authorization must NEVER leak to storage PUT');
});

test('image generate & edit: native param passthrough, multi-asset downloadAll, checkpoint & resume', async t => {
  const cdn = await startServer((req, res) => {
    assert.equal(req.headers.authorization, undefined, 'CDN download must not receive Authorization');
    res.setHeader('Content-Type', 'image/png');
    res.end(Buffer.from(PNG_BYTES));
  });
  t.after(() => cdn.close());

  let lastGenPayload: Record<string, unknown> | undefined;
  let lastEditPayload: Record<string, unknown> | undefined;
  let pollCount = 0;

  const api = await startServer((req, res, body) => {
    if (req.url === '/api/v1/media/images/generations' && req.method === 'POST') {
      lastGenPayload = JSON.parse(body.toString('utf8'));
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mit_img_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/images/edits' && req.method === 'POST') {
      lastEditPayload = JSON.parse(body.toString('utf8'));
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mit_edit_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_img_1') {
      pollCount += 1;
      res.setHeader('Content-Type', 'application/json');
      if (pollCount === 1) {
        res.end(JSON.stringify({ task_id: 'mit_img_1', status: 'running', model: 'nano-banana-2' }));
        return;
      }
      res.end(JSON.stringify({
        task_id: 'mit_img_1',
        status: 'succeeded',
        model: 'nano-banana-2',
        assets: [
          { asset_id: 'ma_out_1', url: `${cdn.url}/img-1.png` },
          { asset_id: 'ma_out_2', url: `${cdn.url}/img-2.png` },
        ],
      }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_edit_1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: 'mit_edit_1',
        status: 'succeeded',
        model: 'seedream-5.5',
        assets: [{ asset_id: 'ma_edit_out', url: `${cdn.url}/edit.png` }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const checkpoints: MediaTaskCheckpoint[] = [];
  const phases: string[] = [];
  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'api-key',
    allowPrivateUrls: true,
    pollIntervalMs: 50,
    onTaskSubmitted: cp => { checkpoints.push(cp); },
    onProgress: (ev: MediaProgressEvent) => { phases.push(ev.phase); },
  });

  const gen = await client.images.generate({
    model: 'nano-banana-2',
    prompt: 'Isometric pixel art castle',
    aspectRatio: '16:9',
    resolution: '2K',
    parameters: { thinking_level: 'high', web_search: true, seed: 42, n: 2 },
  });
  assert.deepEqual(lastGenPayload?.output, { aspect_ratio: '16:9', resolution: '2K' });
  assert.equal(lastGenPayload?.thinking_level, 'high');
  assert.equal(lastGenPayload?.web_search, true);
  assert.equal(lastGenPayload?.seed, 42);
  assert.equal(lastGenPayload?.n, 2);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].taskId, 'mit_img_1');
  assert.ok(phases.includes('running') && phases.includes('succeeded'));

  const all = await gen.downloadAll();
  assert.equal(all.length, 2);
  assert.equal(all[0].mimeType, 'image/png');
  assert.equal(all[0].extension, 'png');

  // Resume existing taskId without re-submitting
  const resumed = await client.images.resume('mit_img_1');
  assert.equal(resumed.assets.length, 2);

  // Edit with pre-uploaded assetIds
  const edited = await client.images.edit({
    model: 'seedream-5.5',
    prompt: 'Make background transparent',
    images: [{ assetId: 'ma_ref_1' }, { assetId: 'ma_ref_2' }],
    parameters: { background: 'transparent' },
  });
  assert.deepEqual(lastEditPayload?.images, ['ma_ref_1', 'ma_ref_2']);
  assert.equal(lastEditPayload?.background, 'transparent');
  assert.equal(edited.taskId, 'mit_edit_1');
});

test('video multi-role images, video/audio refs, 302 CDN auth stripping, /last-frame, and 410 terminal expiry', async t => {
  const cdnAuthHeaders: Array<string | undefined> = [];
  const cdn = await startServer((req, res) => {
    cdnAuthHeaders.push(req.headers.authorization);
    if (req.url === '/video.mp4') {
      res.setHeader('Content-Type', 'video/mp4');
      res.end(Buffer.from(MP4_BYTES));
      return;
    }
    if (req.url === '/last-frame.jpg') {
      res.setHeader('Content-Type', 'image/jpeg');
      res.end(Buffer.from(JPEG_BYTES));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => cdn.close());

  let submittedVideoBody: Record<string, unknown> | undefined;
  const api = await startServer((req, res, body) => {
    if (req.url === '/api/v1/media/videos/tasks' && req.method === 'POST') {
      submittedVideoBody = JSON.parse(body.toString('utf8'));
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mvt_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mvt_1', status: 'succeeded', model: 'wan-3.0' }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_1/content') {
      assert.equal(req.headers.authorization, 'Bearer vid-token');
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/video.mp4`);
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_1/last-frame') {
      assert.equal(req.headers.authorization, 'Bearer vid-token');
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/last-frame.jpg`);
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_expired/content') {
      res.statusCode = 410;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'video_content_expired' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'vid-token',
    allowPrivateUrls: true,
    pollIntervalMs: 50,
  });

  const video = await client.videos.generate({
    model: 'wan-3.0',
    prompt: 'Smooth transition between frames',
    images: [
      { input: { assetId: 'ma_first' }, role: 'first_frame' },
      { input: { assetId: 'ma_last' }, role: 'last_frame' },
      { input: { assetId: 'ma_ref' }, role: 'reference' },
    ],
    videos: [{ assetId: 'ma_vid_ref' }],
    audios: [{ assetId: 'ma_aud_ref' }],
    omniReferenceTaskType: 'reference',
    duration: -1,
    ratio: '16:9',
    resolution: '1080p',
    generateAudio: true,
    watermark: false,
    outputFormat: 'mp4',
    returnLastFrame: true,
  });

  assert.deepEqual(submittedVideoBody?.images, [
    { asset_id: 'ma_first', role: 'first_frame' },
    { asset_id: 'ma_last', role: 'last_frame' },
    { asset_id: 'ma_ref', role: 'reference' },
  ]);
  assert.deepEqual(submittedVideoBody?.videos, [{ asset_id: 'ma_vid_ref' }]);
  assert.deepEqual(submittedVideoBody?.audios, [{ asset_id: 'ma_aud_ref' }]);
  assert.equal(submittedVideoBody?.omni_reference_task_type, 'reference');
  assert.equal(submittedVideoBody?.duration, -1);
  assert.equal(submittedVideoBody?.watermark, false);
  assert.equal(submittedVideoBody?.return_last_frame, true);

  const mp4 = await video.downloadContent();
  assert.equal(mp4.mimeType, 'video/mp4');
  assert.equal(mp4.extension, 'mp4');

  const lastFrame = await video.downloadLastFrame();
  assert.equal(lastFrame.mimeType, 'image/jpeg');
  assert.equal(lastFrame.extension, 'jpg');
  assert.deepEqual(cdnAuthHeaders, [undefined, undefined], '302 redirect must strip Authorization before hitting CDN');

  await assert.rejects(
    () => client.videos.downloadContent('mvt_expired'),
    err => isMediaSdkError(err) && err.status === 410 && err.code === 'video_content_expired' && err.remoteTerminal === true && err.retryable === false,
  );
});

test('audio speech (with timestamps), music (durationSeconds -> music_length_ms), and soundEffects', async t => {
  const cdn = await startServer((_req, res) => {
    res.setHeader('Content-Type', 'audio/mpeg');
    res.end(Buffer.from(MP3_BYTES));
  });
  t.after(() => cdn.close());

  const captured: Record<string, Record<string, unknown>> = {};
  const api = await startServer((req, res, body) => {
    if (req.method === 'POST' && req.url?.startsWith('/api/v1/media/audio/')) {
      const op = req.url.split('/').pop()!;
      captured[op] = JSON.parse(body.toString('utf8'));
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: `mat_${op}`, status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/audio/tasks/mat_speech') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: 'mat_speech',
        status: 'succeeded',
        model: 'byteplus-tts-2',
        assets: [{ asset_id: 'ma_sp', url: `${cdn.url}/sp.mp3` }],
        result: { words: [{ word: 'Hello', start: 0, end: 0.4 }] },
      }));
      return;
    }
    if (req.url?.startsWith('/api/v1/media/audio/tasks/mat_')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: req.url.split('/').pop(),
        status: 'succeeded',
        model: 'elevenlabs',
        assets: [{ asset_id: 'ma_a', url: `${cdn.url}/a.mp3` }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({ baseUrl: api.url, auth: 'tok', allowPrivateUrls: true, pollIntervalMs: 50 });

  const sp = await client.audio.speech({ model: 'byteplus-tts-2', voice: 'zh_female_vv_uranus_bigtts', text: 'Hello' });
  assert.equal(captured.speech.voice, 'zh_female_vv_uranus_bigtts');
  assert.deepEqual(sp.result, { words: [{ word: 'Hello', start: 0, end: 0.4 }] });
  const spAudio = await sp.downloadAsset();
  assert.equal(spAudio.mimeType, 'audio/mpeg');

  await client.audio.music({ model: 'elevenlabs-music-v2', prompt: 'Lo-fi chill beat', durationSeconds: 15 });
  assert.equal((captured.music.parameters as Record<string, unknown>).music_length_ms, 15_000);

  await client.audio.soundEffects({ model: 'elevenlabs-sound-v3', text: 'Coin pickup chime', durationSeconds: 1.5, loop: false, promptInfluence: 0.4 });
  const sfxParams = captured['sound-effects'].parameters as Record<string, unknown>;
  assert.equal(sfxParams.duration_seconds, 1.5);
  assert.equal(sfxParams.loop, false);
  assert.equal(sfxParams.prompt_influence, 0.4);
});

test('3D & World spatial tasks: ~ in taskId, multi-artifact download, shared pipeline deadline, and 404/409/410 errors', async t => {
  const hyTaskId = 'hy-3d-3.6~job_98765';
  const api = await startServer((req, res, body) => {
    if (req.url === '/api/v1/media/3d/tasks' && req.method === 'POST') {
      const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      assert.equal(payload.model, 'hy-3d-3.6');
      assert.equal(payload.operation, 'image_to_model');
      assert.deepEqual(payload.image_asset_ids, ['ma_front', 'ma_back']);
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: hyTaskId, status: 'queued' }));
      return;
    }
    if (req.url === `/api/v1/media/3d/tasks/${encodeURIComponent(hyTaskId)}`) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: hyTaskId,
        status: 'succeeded',
        model: 'hy-3d-3.6',
        artifacts: [
          { name: 'mesh.glb', format: 'GLB' },
          { name: 'preview.png', format: 'PNG' },
        ],
      }));
      return;
    }
    if (req.url === `/api/v1/media/3d/tasks/${encodeURIComponent(hyTaskId)}/content?artifact=mesh.glb`) {
      res.setHeader('Content-Type', 'model/gltf-binary');
      res.end(Buffer.from(GLB_BYTES));
      return;
    }
    if (req.url === `/api/v1/media/3d/tasks/${encodeURIComponent(hyTaskId)}/content?artifact=preview.png`) {
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from(PNG_BYTES));
      return;
    }
    if (req.url === `/api/v1/media/3d/tasks/${encodeURIComponent(hyTaskId)}/content?artifact=missing.obj`) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'artifact_not_found' }));
      return;
    }
    if (req.url === '/api/v1/media/worlds/tasks' && req.method === 'POST') {
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mwt_world_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/worlds/tasks/mwt_world_1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mwt_world_1', status: 'succeeded', model: 'worldlabs-atlas', artifacts: [{ name: 'scene.glb' }] }));
      return;
    }
    if (req.url === '/api/v1/media/worlds/tasks/mwt_world_1/content?artifact=scene.glb') {
      res.setHeader('Content-Type', 'model/gltf-binary');
      res.end(Buffer.from(GLB_BYTES));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({ baseUrl: api.url, auth: 'tok', allowPrivateUrls: true, pollIntervalMs: 50 });
  const deadline = client.threeD.createPipelineDeadline(30_000);
  const res3d = await client.threeD.generate({
    model: 'hy-3d-3.6',
    operation: 'image_to_model',
    images: [{ assetId: 'ma_front' }, { assetId: 'ma_back' }],
    parameters: { face_count: 25_000, enable_pbr: true, result_format: 'GLB' },
    deadlineAt: deadline,
  });
  assert.equal(res3d.taskId, hyTaskId);
  const allArtifacts = await res3d.downloadAllArtifacts();
  assert.equal(allArtifacts.length, 2);
  assert.equal(allArtifacts[0].media.mimeType, 'model/gltf-binary');
  assert.equal(allArtifacts[1].media.mimeType, 'image/png');

  await assert.rejects(
    () => res3d.downloadArtifact('missing.obj'),
    err => isMediaSdkError(err) && err.status === 404 && err.code === 'artifact_not_found' && err.retryable === false,
  );

  const world = await client.worlds.generate({
    model: 'worldlabs-atlas',
    operation: 'atlasGenerate',
    prompt: 'Floating archipelago',
    deadlineAt: deadline,
  });
  const worldGlb = await world.downloadArtifact('scene.glb');
  assert.equal(worldGlb.extension, 'glb');
});

test('SSRF protection blocks private/HTTP download URLs by default, and structured 400/409/provider errors are parsed cleanly', async t => {
  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/images/generations') {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        error: 'invalid_request',
        issues: [{ path: 'model', message: 'unknown or unavailable model' }],
      }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks') {
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        error: 'idempotency_key_reused',
        original_task_id: 'mvt_original_42',
      }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_failed') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: 'mit_failed',
        status: 'failed',
        model: 'seedream-5.5',
        error: { code: 'safety_blocked', message: 'Blocked by content policy', retryable: false },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  // Default allowPrivateUrls=false must block localhost/private-IP downloads
  const strictClient = createMediaClient({ auth: 'tok' });
  await assert.rejects(
    () => strictClient.downloadUrl('http://127.0.0.1:8080/secret'),
    err => isMediaSdkError(err) && err.code === 'unsafe_download_url',
  );
  await assert.rejects(
    () => strictClient.downloadUrl('https://169.254.169.254/latest/meta-data/'),
    err => isMediaSdkError(err) && err.code === 'unsafe_download_url',
  );
  await assert.rejects(
    () => strictClient.downloadUrl('https://[::1]/secret'),
    err => isMediaSdkError(err) && err.code === 'unsafe_download_url',
  );

  const client = createMediaClient({ baseUrl: api.url, auth: 'tok', allowPrivateUrls: true, pollIntervalMs: 50 });

  await assert.rejects(
    () => client.images.submit({ model: 'gone-model', prompt: 'test' }),
    err =>
      isMediaSdkError(err)
      && err.status === 400
      && err.code === 'invalid_request'
      && err.invalidParam === 'model'
      && err.invalidReason === 'model_unavailable'
      && err.retryable === false,
  );

  await assert.rejects(
    () => client.videos.submit({ model: 'wan-2.7', prompt: 'test', idempotencyKey: 'dup-key' }),
    err =>
      isMediaSdkError(err)
      && err.status === 409
      && err.code === 'idempotency_key_reused'
      && err.originalTaskId === 'mvt_original_42'
      && err.retryable === false,
  );

  await assert.rejects(
    () => client.images.wait('mit_failed'),
    err =>
      isMediaSdkError(err)
      && err.source === 'provider'
      && err.code === 'safety_blocked'
      && err.remoteTerminal === true
      && err.retryable === false,
  );

  // Verify registry extend does not mutate defaults
  const customReg = createMediaRegistry({
    overrides: {
      speechVoices: { 'new-tts': [{ value: 'v1', label: 'Voice 1' }] },
    },
  });
  assert.equal(customReg.getSpeechVoices('new-tts')?.[0].value, 'v1');
  assert.equal(defaultAmrRegistry.getSpeechVoices('new-tts'), undefined);
  assert.ok(new MediaSdkError('err', { code: 'x' }) instanceof MediaSdkError);
});
