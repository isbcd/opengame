import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  classifyMediaErrorCategory,
  clearPublicCatalogCache,
  createMediaClient,
  deterministicAttributionUuid,
  detectMediaType,
  detectUploadMime,
  fetchPublicMediaCatalog,
  isMediaSdkError,
  MediaSdkError,
  normalizeMediaBaseUrl,
  redactSecrets,
  SUPPORTED_UPLOAD_MIME_TYPES,
  type AuthRequestContext,
  type MediaErrorCategory,
  type MediaProgressEvent,
  type MediaTaskCheckpoint,
  type MediaTelemetryEvent,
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

test('P0-1: conservative submit retry policy skips generic 500/502/504/503, retries transport & 409 in-progress, and honors explicit maxBusyRetries', async t => {
  const counts = { s500: 0, s502: 0, s504: 0, s503: 0, busy: 0, recover409: 0, transport: 0 };
  const busyKeys: string[] = [];
  const recoverKeys: string[] = [];
  const transportKeys: string[] = [];

  const api = await startServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/v1/media/images/generations') {
      const tag = String(req.headers['x-case'] ?? '');
      if (tag === '500') {
        counts.s500 += 1;
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'internal_error' }));
        return;
      }
      if (tag === '502') {
        counts.s502 += 1;
        res.statusCode = 502;
        res.end(JSON.stringify({ error: 'bad_gateway' }));
        return;
      }
      if (tag === '504') {
        counts.s504 += 1;
        res.statusCode = 504;
        res.end(JSON.stringify({ error: 'gateway_timeout' }));
        return;
      }
      if (tag === '503-default') {
        counts.s503 += 1;
        res.statusCode = 503;
        res.end(JSON.stringify({ error: 'server_busy' }));
        return;
      }
      if (tag === '409-recover') {
        counts.recover409 += 1;
        recoverKeys.push(String(req.headers['idempotency-key'] ?? ''));
        if (counts.recover409 === 1) {
          res.statusCode = 409;
          res.setHeader('Retry-After', '0.25');
          res.end(JSON.stringify({ error: 'output_recovery_pending' }));
          return;
        }
        res.statusCode = 202;
        res.end(JSON.stringify({ task_id: 'mit_409_ok', status: 'queued' }));
        return;
      }
      if (tag === 'transport') {
        counts.transport += 1;
        transportKeys.push(String(req.headers['idempotency-key'] ?? ''));
        res.statusCode = 202;
        res.end(JSON.stringify({ task_id: 'mit_net_ok', status: 'queued' }));
        return;
      }
    }
    if (url === '/api/v1/media/3d/tasks') {
      counts.busy += 1;
      busyKeys.push(String(req.headers['idempotency-key'] ?? ''));
      if (counts.busy < 3) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: 'server_busy' }));
        return;
      }
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'm3d_busy_ok', status: 'queued' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  let transportFailOnce = true;
  const wrappedFetch: typeof fetch = async (input, init) => {
    const hdrs = init?.headers as Record<string, string> | undefined;
    if (hdrs?.['x-case'] === 'transport' && transportFailOnce) {
      transportFailOnce = false;
      const err = new Error('connection reset') as Error & { code?: string };
      err.code = 'ECONNRESET';
      throw err;
    }
    return globalThis.fetch(input, init);
  };

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    fetcher: wrappedFetch,
    allowPrivateUrls: true,
    idempotentRetries: true,
  });

  assert.equal(client.config.origin, api.url);
  assert.equal(client.config.submitRetryPolicy, 'conservative');

  // Conservative default NEVER retries generic 500, 502, 504, or 503 server_busy
  for (const [tag, status] of [['500', 500], ['502', 502], ['504', 504], ['503-default', 503]] as const) {
    await assert.rejects(
      () => client.images.submit({ model: 'gpt-image-2', prompt: 'hi', headers: { 'x-case': tag } }),
      err => isMediaSdkError(err) && err.status === status,
    );
  }
  assert.equal(counts.s500, 1);
  assert.equal(counts.s502, 1);
  assert.equal(counts.s504, 1);
  assert.equal(counts.s503, 1);

  // Conservative default DOES retry 409 output_recovery_pending and transient ECONNRESET with identical Idempotency-Key
  const rec409 = await client.images.submit({
    model: 'gpt-image-2',
    prompt: 'hi',
    idempotencyKey: 'key-409',
    headers: { 'x-case': '409-recover' },
  });
  assert.equal(rec409.taskId, 'mit_409_ok');
  assert.deepEqual(recoverKeys, ['key-409', 'key-409']);

  const recNet = await client.images.submit({
    model: 'gpt-image-2',
    prompt: 'hi',
    idempotencyKey: 'key-net',
    headers: { 'x-case': 'transport' },
    submitRetry: { baseDelayMs: 20 },
  });
  assert.equal(recNet.taskId, 'mit_net_ok');
  assert.deepEqual(transportKeys, ['key-net']);

  // Explicit submitRetry.maxBusyRetries (e.g. standalone 3D outside scheduler) retries 503 server_busy cleanly
  const recBusy = await client.threeD.submit({
    model: 'tripo-3.0',
    operation: 'text_to_model',
    prompt: 'knight',
    idempotencyKey: 'key-3d-busy',
    submitRetry: { maxBusyRetries: 3, baseDelayMs: 20 },
  });
  assert.equal(recBusy.taskId, 'm3d_busy_ok');
  assert.equal(counts.busy, 3);
  assert.deepEqual(busyKeys, ['key-3d-busy', 'key-3d-busy', 'key-3d-busy']);
});

test('P0-2: multi-tenant Cloud auth (internal strips Authorization, none sends neither, callback context, per-request auth & X-Vela-Workspace-Id)', async t => {
  const seenRequests: Array<{
    url: string;
    method: string;
    authorization?: string;
    internalToken?: string;
    memberId?: string;
    teamId?: string;
    role?: string;
    workspaceId?: string;
    cookie?: string;
  }> = [];
  const cdnHeaders: Array<http.IncomingHttpHeaders> = [];

  const cdn = await startServer((req, res) => {
    cdnHeaders.push(req.headers);
    res.setHeader('Content-Type', 'image/png');
    res.end(Buffer.from(PNG_BYTES));
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    seenRequests.push({
      url: req.url ?? '',
      method: req.method ?? '',
      authorization: req.headers.authorization,
      internalToken: req.headers['x-internal-token'] as string | undefined,
      memberId: req.headers['x-workspace-member-id'] as string | undefined,
      teamId: req.headers['x-workspace-team-id'] as string | undefined,
      role: req.headers['x-workspace-role'] as string | undefined,
      workspaceId: req.headers['x-vela-workspace-id'] as string | undefined,
      cookie: req.headers.cookie,
    });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/media/models?include_audio=true') {
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/v1/media/pricing/estimate') {
      res.end(JSON.stringify({ credits: 5, exact: true }));
      return;
    }
    if (req.url === '/api/v1/media/assets/ma_dl/content') {
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/asset.png`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const observedAuthCtxs: AuthRequestContext[] = [];
  const client = createMediaClient({
    baseUrl: api.url,
    allowPrivateUrls: true,
    headers: { Authorization: 'Bearer stale-default-must-be-stripped' },
    workspaceId: 'ws_client_default',
    auth: ctx => {
      observedAuthCtxs.push(ctx);
      return { kind: 'bearer', token: `tok_${ctx.scopeKey ?? 'default'}` };
    },
  });

  // 1. Default callback auth receives { scopeKey, headers, url, method } + client workspaceId
  await client.models.list({ scopeKey: 'user_42' });
  assert.equal(observedAuthCtxs.length, 1);
  assert.equal(observedAuthCtxs[0].scopeKey, 'user_42');
  assert.equal(observedAuthCtxs[0].method, 'GET');
  assert.ok(observedAuthCtxs[0].url.endsWith('/api/v1/media/models?include_audio=true'));
  assert.equal(seenRequests[0].authorization, 'Bearer tok_user_42');
  assert.equal(seenRequests[0].workspaceId, 'ws_client_default');

  // 2. Per-request internal auth injects x-internal-token + headers and STRIPS Authorization (even if in defaultHeaders or cred.headers!)
  await client.pricing.estimate({
    model: 'gpt-image-2',
    workspaceId: 'ws_override',
    auth: {
      kind: 'internal',
      internalToken: 'internal-secret-999',
      headers: {
        'x-workspace-member-id': 'mem_1',
        'x-workspace-team-id': 'team_1',
        'x-workspace-role': 'owner',
        Authorization: 'Bearer forbidden-on-internal',
      },
    },
  });
  assert.equal(seenRequests[1].authorization, undefined, 'internal auth MUST strip Authorization header for AMR trust-upstream');
  assert.equal(seenRequests[1].internalToken, 'internal-secret-999');
  assert.equal(seenRequests[1].memberId, 'mem_1');
  assert.equal(seenRequests[1].teamId, 'team_1');
  assert.equal(seenRequests[1].role, 'owner');
  assert.equal(seenRequests[1].workspaceId, 'ws_override');

  // 3. Per-request { kind: 'none' } sends neither Bearer nor internal token while preserving Cookie
  await client.models.list({
    auth: { kind: 'none' },
    headers: { Cookie: 'session=abc' },
  });
  assert.equal(seenRequests[2].authorization, undefined);
  assert.equal(seenRequests[2].internalToken, undefined);
  assert.equal(seenRequests[2].cookie, 'session=abc');

  // 4. Authenticated asset download sends internal auth to AMR origin and strips EVERYTHING on 302 cross-origin CDN hop
  const downloaded = await client.assets.download('ma_dl', {
    auth: {
      kind: 'internal',
      internalToken: 'internal-dl-tok',
      headers: { 'x-workspace-member-id': 'm2', 'x-workspace-team-id': 't2', 'x-workspace-role': 'member' },
    },
    workspaceId: 'ws_dl',
  });
  assert.equal(downloaded.mimeType, 'image/png');
  assert.equal(seenRequests[3].authorization, undefined);
  assert.equal(seenRequests[3].internalToken, 'internal-dl-tok');
  assert.equal(seenRequests[3].workspaceId, 'ws_dl');
  assert.equal(cdnHeaders[0].authorization, undefined);
  assert.equal(cdnHeaders[0]['x-internal-token'], undefined);
  assert.equal(cdnHeaders[0]['x-workspace-member-id'], undefined);
  assert.equal(cdnHeaders[0]['x-vela-workspace-id'], undefined);
});

test('P0-5: deterministicAttributionUuid, AMR attribution pair validation/injection, and maxResponseBytes enforcement', async t => {
  const uuidV5Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const u1 = deterministicAttributionUuid('opengame-job-42');
  const u2 = deterministicAttributionUuid('opengame-job-42');
  const u3 = deterministicAttributionUuid('opengame-job-43');
  const uUtf8 = deterministicAttributionUuid('你好-世界-🎮');
  assert.match(u1, uuidV5Regex);
  assert.equal(u1, u2);
  assert.notEqual(u1, u3);
  assert.match(uUtf8, uuidV5Regex);

  // Invalid client attribution.sourceProduct throws invalid_request
  assert.throws(
    () => createMediaClient({ auth: 'tok', attribution: { sourceProduct: 'BadProduct!' } }),
    err => isMediaSdkError(err) && err.code === 'invalid_request' && err.source === 'local',
  );

  const seenAttribution: Array<{ product?: string; jobId?: string }> = [];
  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/images/generations' && req.method === 'POST') {
      seenAttribution.push({
        product: req.headers['x-source-product'] as string | undefined,
        jobId: req.headers['x-openmotion-job-id'] as string | undefined,
      });
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mit_attr_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/models?include_audio=true') {
      // Chunked response without Content-Length exceeding maxResponseBytes
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.write('{"models":[');
      res.write(`"${'x'.repeat(2048)}"`);
      res.end(']}');
      return;
    }
    if (req.url === '/api/v1/media/pricing/estimate') {
      const payload = JSON.stringify({ credits: 10, padding: 'y'.repeat(1024) });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Length', String(Buffer.byteLength(payload)));
      res.end(payload);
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
    attribution: { sourceProduct: 'opengame' },
  });

  // 1. Client attribution without jobId -> derives deterministic UUID from idempotencyKey
  await client.images.submit({ model: 'gpt-image-2', prompt: 'hi', idempotencyKey: 'idem-seed-1' });
  assert.deepEqual(seenAttribution[0], {
    product: 'opengame',
    jobId: deterministicAttributionUuid('idem-seed-1'),
  });

  // 2. Per-request attribution with uppercase UUID jobId -> lowercased verbatim
  await client.images.submit({
    model: 'gpt-image-2',
    prompt: 'hi',
    attribution: { sourceProduct: 'openmotion_web', jobId: '550E8400-E29B-41D4-A716-446655440000' },
  });
  assert.deepEqual(seenAttribution[1], {
    product: 'openmotion_web',
    jobId: '550e8400-e29b-41d4-a716-446655440000',
  });

  // 3. Per-request attribution with non-UUID jobId -> deterministic UUID derived from jobId
  await client.images.submit({
    model: 'gpt-image-2',
    prompt: 'hi',
    attribution: { sourceProduct: 'chat-cut', jobId: 'custom-non-uuid-job' },
  });
  assert.deepEqual(seenAttribution[2], {
    product: 'chat-cut',
    jobId: deterministicAttributionUuid('custom-non-uuid-job'),
  });

  // 4. Per-request invalid sourceProduct throws invalid_request
  await assert.rejects(
    () => client.images.submit({ model: 'gpt-image-2', prompt: 'hi', attribution: { sourceProduct: '1bad' } }),
    err => isMediaSdkError(err) && err.code === 'invalid_request',
  );

  // 5. maxResponseBytes rejects BOTH chunked streaming JSON and Content-Length JSON with response_too_large
  await assert.rejects(
    () => client.models.list({ maxResponseBytes: 256 }),
    err => isMediaSdkError(err) && err.code === 'response_too_large' && err.source === 'api' && err.retryable === false,
  );
  await assert.rejects(
    () => client.pricing.estimate({ model: 'gpt-image-2', maxResponseBytes: 256 }),
    err => isMediaSdkError(err) && err.code === 'response_too_large' && err.source === 'api' && err.retryable === false,
  );
});

test('P1-4 & P2: assets.delete (204 & 200), SUPPORTED_UPLOAD_MIME_TYPES enforcement, original_task_id with ./:, download options & cancel retryRead', async t => {
  assert.deepEqual(
    [...SUPPORTED_UPLOAD_MIME_TYPES],
    ['image/webp', 'image/jpeg', 'image/png', 'audio/wav', 'audio/mpeg', 'video/mp4', 'video/quicktime'],
  );

  // Broad detectMediaType still detects GIF/BMP for downloads while detectUploadMime rejects them
  const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0]);
  const BMP_BYTES = new Uint8Array([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(detectMediaType(GIF_BYTES), { mimeType: 'image/gif', extension: 'gif' });
  assert.deepEqual(detectMediaType(BMP_BYTES), { mimeType: 'image/bmp', extension: 'bmp' });
  assert.equal(detectUploadMime(GIF_BYTES), undefined);
  assert.equal(detectUploadMime(BMP_BYTES), undefined);

  let cancelAttempts = 0;
  const seenDeleteAuth: Array<{ path: string; auth?: string; ws?: string }> = [];
  const seenDownloadRanges: Array<{ path: string; range?: string; auth?: string; ws?: string }> = [];

  const api = await startServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'DELETE' && url.startsWith('/api/v1/media/assets/')) {
      seenDeleteAuth.push({
        path: url,
        auth: req.headers.authorization,
        ws: req.headers['x-vela-workspace-id'] as string | undefined,
      });
      if (url.endsWith('/ma_204')) {
        res.statusCode = 204;
        res.end();
        return;
      }
      if (url.endsWith('/ma_200')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'asset_not_found' }));
      return;
    }
    if (req.method === 'DELETE' && url === '/api/v1/media/images/tasks/mit_cancel_1') {
      cancelAttempts += 1;
      if (cancelAttempts === 1) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'service_unavailable' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ task_id: 'mit_cancel_1', status: 'cancelled' }));
      return;
    }
    if (req.method === 'POST' && url === '/api/v1/media/3d/tasks') {
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        error: 'idempotency_key_reused',
        original_task_id: 'hy-3d-3.6~provider:job.42',
      }));
      return;
    }
    if (req.method === 'GET' && url === '/api/v1/media/images/tasks/mit_dl_1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: 'mit_dl_1',
        status: 'succeeded',
        model: 'gpt-image-2',
        assets: [{ asset_id: 'ma_1', url: `${api.url}/dl/img.png` }],
      }));
      return;
    }
    if (req.method === 'GET' && url === '/api/v1/media/audio/tasks/mat_dl_1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        task_id: 'mat_dl_1',
        status: 'succeeded',
        model: 'byteplus-tts-2',
        assets: [{ asset_id: 'ma_2', url: `${api.url}/dl/aud.mp3` }],
      }));
      return;
    }
    if (req.method === 'GET' && (url.startsWith('/dl/') || url === '/api/v1/media/assets/ma_dl/content')) {
      seenDownloadRanges.push({
        path: url,
        range: req.headers.range,
        auth: req.headers.authorization,
        ws: req.headers['x-vela-workspace-id'] as string | undefined,
      });
      res.statusCode = req.headers.range ? 206 : 200;
      res.setHeader('Content-Type', url.endsWith('.mp3') ? 'audio/mpeg' : 'image/png');
      res.end(Buffer.from(url.endsWith('.mp3') ? MP3_BYTES : PNG_BYTES));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({ baseUrl: api.url, auth: 'tok', allowPrivateUrls: true, pollIntervalMs: 20 });

  // Uploads reject GIF/BMP locally with 415 unsupported_media_type
  await assert.rejects(
    () => client.uploads.upload(GIF_BYTES),
    err => isMediaSdkError(err) && err.code === 'unsupported_media_type' && err.status === 415 && err.source === 'local',
  );
  await assert.rejects(
    () => client.uploads.upload(PNG_BYTES, { mimeType: 'image/bmp' }),
    err => isMediaSdkError(err) && err.code === 'unsupported_media_type' && err.status === 415 && err.source === 'local',
  );

  // assets.delete handles 204, 200, and 404 cleanly and forwards auth & workspaceId
  await client.assets.delete('ma_204', { auth: 'del-tok', workspaceId: 'ws_del' });
  await client.assets.delete('ma_200');
  assert.deepEqual(seenDeleteAuth[0], { path: '/api/v1/media/assets/ma_204', auth: 'Bearer del-tok', ws: 'ws_del' });
  await assert.rejects(
    () => client.assets.delete('ma_missing'),
    err => isMediaSdkError(err) && err.status === 404 && err.code === 'asset_not_found',
  );

  // original_task_id with `.` and `:` is preserved by parseUpstreamError
  await assert.rejects(
    () => client.threeD.submit({ model: 'hy-3d-3.6', operation: 'text_to_model', prompt: 'cube', idempotencyKey: 'dup' }),
    err => isMediaSdkError(err) && err.code === 'idempotency_key_reused' && err.originalTaskId === 'hy-3d-3.6~provider:job.42',
  );

  // images.cancel retries transient 503 via retryRead
  const cancelled = await client.images.cancel('mit_cancel_1');
  assert.deepEqual(cancelled, { taskId: 'mit_cancel_1', status: 'cancelled' });
  assert.equal(cancelAttempts, 2);

  // Download options (onProgress, range, timeoutMs, auth, workspaceId) forwarded across image, audio, assets
  const progressEvents: MediaProgressEvent[] = [];
  const imgRes = await client.images.wait('mit_dl_1');
  await imgRes.downloadAsset(0, {
    range: 'bytes=0-15',
    timeoutMs: 5_000,
    auth: 'img-dl-tok',
    workspaceId: 'ws_img',
    onProgress: ev => { progressEvents.push(ev); },
  });
  await imgRes.downloadAll({ range: 'bytes=0-7', auth: 'img-all-tok', workspaceId: 'ws_all' });
  const audRes = await client.audio.wait('mat_dl_1');
  await audRes.downloadAsset(0, {
    range: 'bytes=0-15',
    timeoutMs: 5_000,
    auth: 'aud-dl-tok',
    workspaceId: 'ws_aud',
    onProgress: ev => { progressEvents.push(ev); },
  });
  await client.assets.download('ma_dl', {
    range: 'bytes=0-15',
    timeoutMs: 5_000,
    auth: 'asset-dl-tok',
    workspaceId: 'ws_asset',
    onProgress: ev => { progressEvents.push(ev); },
  });

  assert.ok(progressEvents.some(e => e.phase === 'downloading'), 'download onProgress must fire');
  assert.deepEqual(seenDownloadRanges, [
    { path: '/dl/img.png', range: 'bytes=0-15', auth: 'Bearer img-dl-tok', ws: 'ws_img' },
    { path: '/dl/img.png', range: 'bytes=0-7', auth: 'Bearer img-all-tok', ws: 'ws_all' },
    { path: '/dl/aud.mp3', range: 'bytes=0-15', auth: 'Bearer aud-dl-tok', ws: 'ws_aud' },
    { path: '/api/v1/media/assets/ma_dl/content', range: 'bytes=0-15', auth: 'Bearer asset-dl-tok', ws: 'ws_asset' },
  ]);
});

test('Wave-2: unknown intermediate task status gracefully continues polling until succeeded and reports last status on timeout', async t => {
  let pollAttempt = 0;
  const api = await startServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/media/images/tasks/mit_unknown_ok') {
      pollAttempt += 1;
      if (pollAttempt === 1) {
        res.end(JSON.stringify({ task_id: 'mit_unknown_ok', status: 'rendering_v2', model: 'gpt-image-2' }));
        return;
      }
      if (pollAttempt === 2) {
        res.end(JSON.stringify({ task_id: 'mit_unknown_ok', status: 'post_processing', model: 'gpt-image-2' }));
        return;
      }
      res.end(JSON.stringify({
        task_id: 'mit_unknown_ok',
        status: 'succeeded',
        model: 'gpt-image-2',
        assets: [{ asset_id: 'ma_u1', url: `${api.url}/img.png` }],
      }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_unknown_timeout') {
      res.end(JSON.stringify({ task_id: 'mit_unknown_timeout', status: 'upscaling_stage_3', model: 'gpt-image-2' }));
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
    pollIntervalMs: 50,
  });

  const events: MediaProgressEvent[] = [];
  const res = await client.images.wait('mit_unknown_ok', {
    onProgress: ev => {
      events.push(ev);
    },
  });
  assert.equal(res.taskId, 'mit_unknown_ok');
  assert.equal(res.assets.length, 1);

  const unknownEvents = events.filter(e => e.unknownStatus === true);
  assert.equal(unknownEvents.length, 2);
  assert.equal(unknownEvents[0].phase, 'generating');
  assert.equal(unknownEvents[0].status, 'rendering_v2');
  assert.equal(unknownEvents[1].phase, 'generating');
  assert.equal(unknownEvents[1].status, 'post_processing');
  assert.equal(events[events.length - 1]?.phase, 'succeeded');

  // Deadline expiry reports last observed unknown status in timeout error message
  await assert.rejects(
    () => client.images.wait('mit_unknown_timeout', { timeoutMs: 130, pollIntervalMs: 50 }),
    err =>
      isMediaSdkError(err)
      && err.code === 'timeout'
      && err.taskId === 'mit_unknown_timeout'
      && err.retryable === true
      && err.message.includes('upscaling_stage_3'),
  );
});

test('Wave-2: fine-grained MediaErrorCategory taxonomy, toJSON(), telemetry errorCategory, and model_not_found/model_unavailable catalog cache invalidation', async t => {
  // 1. All 7 MediaErrorCategory classifications
  const cases: Array<[Parameters<typeof classifyMediaErrorCategory>[0], MediaErrorCategory]> = [
    // tenant_concurrency
    [{ code: 'local_queue_full', source: 'local' }, 'tenant_concurrency'],
    [{ code: 'queue_full', source: 'local' }, 'tenant_concurrency'],
    [{ code: 'local_concurrency_timeout', source: 'local' }, 'tenant_concurrency'],
    [{ code: 'concurrency_limit_exceeded', status: 429 }, 'tenant_concurrency'],
    [{ code: 'plan_concurrency_limit', status: 429 }, 'tenant_concurrency'],
    [{ code: 'tenant_concurrency_limit' }, 'tenant_concurrency'],
    [{ code: 'too_many_concurrent_tasks' }, 'tenant_concurrency'],
    [{ code: 'rate_limited', status: 429 }, 'tenant_concurrency'],
    [{ code: 'too_many_requests', status: 429 }, 'tenant_concurrency'],
    [{ code: 'http_429', status: 429 }, 'tenant_concurrency'],
    // provider_capacity
    [{ code: 'server_busy', status: 503 }, 'provider_capacity'],
    [{ code: 'provider_overloaded', status: 503 }, 'provider_capacity'],
    [{ code: 'provider_busy' }, 'provider_capacity'],
    [{ code: 'upstream_busy' }, 'provider_capacity'],
    [{ code: 'upstream_rate_limited', status: 429 }, 'provider_capacity'],
    [{ code: 'capacity_exceeded', status: 503 }, 'provider_capacity'],
    [{ code: 'model_overloaded', status: 503 }, 'provider_capacity'],
    [{ code: 'http_503', status: 503, message: 'Upstream provider overloaded at capacity' }, 'provider_capacity'],
    // user_input
    [{ code: 'invalid_request', status: 400 }, 'user_input'],
    [{ code: 'invalid_parameters', status: 422 }, 'user_input'],
    [{ code: 'invalid_media_attribution', status: 400 }, 'user_input'],
    [{ code: 'unsupported_media_type', status: 415 }, 'user_input'],
    [{ code: 'asset_too_large', status: 413 }, 'user_input'],
    [{ code: 'file_too_large', status: 413 }, 'user_input'],
    [{ code: 'model_edits_unsupported', status: 400 }, 'user_input'],
    [{ code: 'model_not_found', status: 404 }, 'user_input'],
    [{ code: 'model_unavailable', status: 400 }, 'user_input'],
    [{ code: 'custom_err', invalidParam: 'aspect_ratio' }, 'user_input'],
    // policy_blocked
    [{ code: 'content_policy_violation', status: 400 }, 'policy_blocked'],
    [{ code: 'safety_blocked', source: 'provider' }, 'policy_blocked'],
    [{ code: 'moderation_blocked', status: 422 }, 'policy_blocked'],
    [{ code: 'nsfw_blocked' }, 'policy_blocked'],
    [{ code: 'policy_violation' }, 'policy_blocked'],
    [{ code: 'content_filtered' }, 'policy_blocked'],
    [{ code: 'prohibited_content' }, 'policy_blocked'],
    [{ code: 'safety_filter' }, 'policy_blocked'],
    // auth_or_billing
    [{ code: 'untrusted_caller', status: 401 }, 'auth_or_billing'],
    [{ code: 'unauthorized', status: 401 }, 'auth_or_billing'],
    [{ code: 'forbidden', status: 403 }, 'auth_or_billing'],
    [{ code: 'tier_not_entitled', status: 403 }, 'auth_or_billing'],
    [{ code: 'insufficient_credits', status: 402 }, 'auth_or_billing'],
    [{ code: 'insufficient_balance' }, 'auth_or_billing'],
    [{ code: 'quota_exceeded' }, 'auth_or_billing'],
    [{ code: 'plan_required' }, 'auth_or_billing'],
    [{ code: 'billing_error' }, 'auth_or_billing'],
    [{ code: 'account_suspended' }, 'auth_or_billing'],
    // delivery_failed
    [{ code: 'any_code', source: 'download' }, 'delivery_failed'],
    [{ code: 'any_code', source: 'delivery' }, 'delivery_failed'],
    [{ code: 'delivery_failed' }, 'delivery_failed'],
    [{ code: 'staging_failed' }, 'delivery_failed'],
    [{ code: 'truncated_download' }, 'delivery_failed'],
    [{ code: 'download_failed' }, 'delivery_failed'],
    [{ code: 'video_content_expired', status: 410 }, 'delivery_failed'],
    [{ code: 'video_task_not_found', status: 410 }, 'delivery_failed'],
    [{ code: 'gone', status: 410 }, 'delivery_failed'],
    // infra_error
    [{ code: 'network_error', source: 'api' }, 'infra_error'],
    [{ code: 'timeout', source: 'api' }, 'infra_error'],
    [{ code: 'aborted', source: 'local' }, 'infra_error'],
    [{ code: 'storage_http_500', source: 'storage', status: 500 }, 'infra_error'],
    [{ code: 'http_503', status: 503, message: 'Generic gateway error' }, 'infra_error'],
    [{ code: 'internal_error', status: 500 }, 'infra_error'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(classifyMediaErrorCategory(input), expected, `Expected ${JSON.stringify(input)} -> ${expected}`);
  }

  // MediaSdkError auto-classifies, respects explicit override, and preserves category in toJSON()
  const autoErr = new MediaSdkError('Blocked by safety filter', { code: 'safety_blocked', source: 'provider', taskId: 't_1' });
  assert.equal(autoErr.category, 'policy_blocked');
  const json = autoErr.toJSON();
  assert.equal(json.category, 'policy_blocked');
  assert.equal(json.code, 'safety_blocked');
  assert.equal(json.source, 'provider');
  assert.equal(json.taskId, 't_1');

  const explicitErr = new MediaSdkError('Custom override', { code: 'custom', category: 'auth_or_billing' });
  assert.equal(explicitErr.category, 'auth_or_billing');
  assert.equal(explicitErr.toJSON().category, 'auth_or_billing');

  // 2. Telemetry surfaces errorCategory + model_not_found / model_unavailable invalidates origin public catalog cache
  let publicCatalogHits = 0;
  const api = await startServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/public/media/catalog') {
      publicCatalogHits += 1;
      res.end(JSON.stringify({
        catalog_version: `v${publicCatalogHits}`,
        models: [{ model: 'gpt-image-2', kind: 'image' }],
      }));
      return;
    }
    if (req.url === '/api/v1/media/images/generations' && req.method === 'POST') {
      const mode = String(req.headers['x-err'] ?? '');
      if (mode === 'model_not_found') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'model_not_found', message: 'Model retired' }));
        return;
      }
      if (mode === 'model_unavailable') {
        res.statusCode = 400;
        res.end(JSON.stringify({
          error: 'invalid_request',
          issues: [{ path: 'model', message: 'unknown or unavailable model' }],
        }));
        return;
      }
      res.statusCode = 403;
      res.end(JSON.stringify({ error: 'tier_not_entitled' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => {
    clearPublicCatalogCache(api.url);
    return api.close();
  });

  clearPublicCatalogCache(api.url);
  // Warm both module-global public catalog cache and client-scoped public catalog cache
  const telemetry: MediaTelemetryEvent[] = [];
  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'tok',
    allowPrivateUrls: true,
    onTelemetry: ev => {
      telemetry.push(ev);
    },
  });

  const firstCat = await fetchPublicMediaCatalog({ origin: api.url, fallbackToSnapshot: false });
  assert.equal(firstCat.source, 'live');
  assert.equal(publicCatalogHits, 1);
  const cachedCat = await fetchPublicMediaCatalog({ origin: api.url, fallbackToSnapshot: false });
  assert.equal(cachedCat.source, 'cache');
  const clientCatWarm = await client.models.getPublicCatalog({ fallbackToSnapshot: false });
  assert.equal(clientCatWarm.source, 'live');
  assert.equal(publicCatalogHits, 2);
  const clientCatCached = await client.models.getPublicCatalog({ fallbackToSnapshot: false });
  assert.equal(clientCatCached.source, 'cache');
  assert.equal(publicCatalogHits, 2);

  // Failing with `model_not_found` surfaces errorCategory='user_input' and invalidates BOTH global & client catalog caches
  await assert.rejects(
    () => client.images.generate({ model: 'retired-model', prompt: 'hi', headers: { 'x-err': 'model_not_found' } }),
    err => isMediaSdkError(err) && err.code === 'model_not_found' && err.category === 'user_input',
  );
  assert.equal(telemetry[0]?.event, 'task_finished');
  assert.equal(telemetry[0]?.errorCategory, 'user_input');

  const refreshedCat1 = await fetchPublicMediaCatalog({ origin: api.url, fallbackToSnapshot: false });
  assert.equal(refreshedCat1.source, 'live', 'model_not_found must invalidate origin public catalog cache');
  const refreshedClientCat = await client.models.getPublicCatalog({ fallbackToSnapshot: false });
  assert.equal(refreshedClientCat.source, 'live', 'model_not_found must invalidate client-scoped public catalog cache');
  assert.equal(publicCatalogHits, 4);

  // Failing with `invalidReason: 'model_unavailable'` on a client WITHOUT telemetry also invalidates cache!
  const plainClient = createMediaClient({ baseUrl: api.url, auth: 'tok', allowPrivateUrls: true });
  await assert.rejects(
    () => plainClient.images.submit({ model: 'gone-model', prompt: 'hi', headers: { 'x-err': 'model_unavailable' } }),
    err => isMediaSdkError(err) && err.invalidReason === 'model_unavailable' && err.category === 'user_input',
  );
  const refreshedCat2 = await fetchPublicMediaCatalog({ origin: api.url, fallbackToSnapshot: false });
  assert.equal(refreshedCat2.source, 'live', 'model_unavailable must invalidate origin public catalog cache even without telemetry');
  assert.equal(publicCatalogHits, 5);

  // Auth/billing error surfaces errorCategory='auth_or_billing' in telemetry
  telemetry.length = 0;
  await assert.rejects(
    () => client.images.generate({ model: 'pro-model', prompt: 'hi', headers: { 'x-err': 'tier' } }),
    err => isMediaSdkError(err) && err.category === 'auth_or_billing',
  );
  assert.equal(telemetry[0]?.errorCategory, 'auth_or_billing');
});

test('Wave-2: streaming uploads (ReadableStream, AsyncIterable, replayable createStream retry, single-use no-retry, upfront validation)', async t => {
  const payloadChunks = [
    MP4_BYTES,
    new Uint8Array(4096).fill(0x22),
    new Uint8Array(4096).fill(0x33),
  ];
  const fullPayload = Buffer.concat(payloadChunks.map(c => Buffer.from(c)));

  const receivedPuts: Array<{ url: string; contentLength?: string; contentType?: string; auth?: string; body: Buffer }> = [];
  let putAttemptForReplay = 0;
  let putAttemptForSingleUse = 0;
  let uploadSeq = 0;

  const storage = await startServer((req, res, body) => {
    receivedPuts.push({
      url: req.url ?? '',
      contentLength: req.headers['content-length'],
      contentType: req.headers['content-type'],
      auth: req.headers.authorization,
      body,
    });
    if (req.url === '/put/replay-fail-once') {
      putAttemptForReplay += 1;
      if (putAttemptForReplay === 1) {
        res.statusCode = 503;
        res.end('transient storage error');
        return;
      }
    }
    if (req.url === '/put/single-use-fail') {
      putAttemptForSingleUse += 1;
      res.statusCode = 503;
      res.end('storage unavailable');
      return;
    }
    res.statusCode = 200;
    res.end();
  });
  t.after(() => storage.close());

  let nextPutPath = '/put/normal';
  const api = await startServer((req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/media/uploads' && req.method === 'POST') {
      uploadSeq += 1;
      const parsed = JSON.parse(body.toString('utf8')) as { size_bytes: number; mime_type: string };
      assert.equal(parsed.size_bytes, fullPayload.byteLength);
      assert.equal(parsed.mime_type, 'video/mp4');
      res.statusCode = 201;
      res.end(JSON.stringify({
        asset_id: `ma_stream_${uploadSeq}`,
        upload_url: `${storage.url}${nextPutPath}`,
        upload_expires_in_seconds: 300,
      }));
      return;
    }
    if (req.url?.startsWith('/api/v1/media/uploads/') && req.url.endsWith('/commit')) {
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'stream-tok',
    allowPrivateUrls: true,
    idempotentRetries: true,
  });

  const makeReadableStream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of payloadChunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  const makeAsyncIterable = (): AsyncIterable<Uint8Array> => ({
    async *[Symbol.asyncIterator]() {
      for (const chunk of payloadChunks) {
        await Promise.resolve();
        yield chunk;
      }
    },
  });

  // 1. Direct ReadableStream with options.byteLength & options.mimeType
  nextPutPath = '/put/direct-stream';
  const res1 = await client.uploads.upload(makeReadableStream(), {
    byteLength: fullPayload.byteLength,
    mimeType: 'video/mp4',
  });
  assert.equal(res1.assetId, 'ma_stream_1');
  assert.equal(res1.bytes, fullPayload.byteLength);
  assert.equal(res1.kind, 'video');
  assert.deepEqual(receivedPuts[0].body, fullPayload);
  assert.equal(receivedPuts[0].contentLength, String(fullPayload.byteLength));
  assert.equal(receivedPuts[0].contentType, 'video/mp4');
  assert.equal(receivedPuts[0].auth, undefined);

  // 2. Single-use AsyncIterable `{ stream, byteLength, mimeType, sha256 }`
  nextPutPath = '/put/async-iter';
  const res2 = await client.uploads.upload({
    stream: makeAsyncIterable(),
    byteLength: fullPayload.byteLength,
    mimeType: 'video/mp4',
    filename: 'clip.mp4',
    sha256: 'abc123',
  });
  assert.equal(res2.assetId, 'ma_stream_2');
  assert.equal(res2.sha256, 'abc123');
  assert.deepEqual(receivedPuts[1].body, fullPayload);

  // 3. Replayable `createStream` retries transient 503 cleanly by opening a fresh stream
  nextPutPath = '/put/replay-fail-once';
  let factoryCalls = 0;
  const res3 = await client.uploads.upload({
    createStream: () => {
      factoryCalls += 1;
      return makeAsyncIterable();
    },
    byteLength: fullPayload.byteLength,
    mimeType: 'video/mp4',
  });
  assert.equal(res3.assetId, 'ma_stream_3');
  assert.equal(factoryCalls, 2, 'createStream must be called once per PUT attempt');
  assert.equal(putAttemptForReplay, 2);
  assert.deepEqual(receivedPuts[receivedPuts.length - 1].body, fullPayload);

  // 4. Single-use `{ stream }` MUST NOT retry PUT on 503
  nextPutPath = '/put/single-use-fail';
  await assert.rejects(
    () =>
      client.uploads.upload({
        stream: makeReadableStream(),
        byteLength: fullPayload.byteLength,
        mimeType: 'video/mp4',
      }),
    err => isMediaSdkError(err) && err.source === 'storage' && err.status === 503,
  );
  assert.equal(putAttemptForSingleUse, 1, 'single-use stream must NEVER retry storage PUT once streaming started');

  // 5. Upfront validation rejects bad byteLength, unsupported MIME, and missing options BEFORE /uploads
  const seqBeforeValidation = uploadSeq;
  await assert.rejects(
    () => client.uploads.upload({ stream: makeReadableStream(), byteLength: 0, mimeType: 'video/mp4' }),
    err => isMediaSdkError(err) && err.code === 'invalid_request' && err.category === 'user_input',
  );
  await assert.rejects(
    () => client.uploads.upload({ stream: makeReadableStream(), byteLength: 100, mimeType: 'image/gif' }),
    err => isMediaSdkError(err) && err.code === 'unsupported_media_type' && err.status === 415 && err.category === 'user_input',
  );
  await assert.rejects(
    () => client.uploads.upload(makeReadableStream(), { mimeType: 'video/mp4' }),
    err => isMediaSdkError(err) && err.code === 'invalid_request' && err.invalidParam === 'byteLength',
  );
  assert.equal(uploadSeq, seqBeforeValidation, 'invalid streaming inputs must fail locally before POST /uploads');
});

test('S2S UploadOptions.headers: forwards only to /uploads & /commit, strips from presigned storage PUT (including 413 retry), and prevents caller Idempotency-Key spoofing', async t => {
  const presignReqs: Array<{ headers: http.IncomingHttpHeaders }> = [];
  const putReqs: Array<{ headers: http.IncomingHttpHeaders }> = [];
  const commitReqs: Array<{ headers: http.IncomingHttpHeaders }> = [];

  const storageServer = await startServer((req, res) => {
    putReqs.push({ headers: { ...req.headers } });
    res.writeHead(200);
    res.end();
  });
  t.after(() => storageServer.close());

  let presignSeq = 0;
  const apiServer = await startServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/media/uploads') {
      presignReqs.push({ headers: { ...req.headers } });
      presignSeq += 1;
      if (presignSeq === 1) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'payload_too_large', message: 'Image too large' } }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        asset_id: `ma_s2s_${presignSeq}`,
        upload_url: `${storageServer.url}/presigned-obj-${presignSeq}`,
      }));
      return;
    }
    if (req.method === 'POST' && req.url?.endsWith('/commit')) {
      commitReqs.push({ headers: { ...req.headers } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => apiServer.close());

  const largePng = new Uint8Array(2 * 1024 * 1024 + 64);
  largePng.set(PNG_BYTES, 0);

  const client = createMediaClient({
    baseUrl: apiServer.url,
    auth: { kind: 'internal', internalToken: 's2s-internal-secret' },
    allowPrivateUrls: true,
    prepareUpload: async ({ bytes, mimeType, attempt }) => ({
      bytes: attempt === 2 ? PNG_BYTES : bytes,
      mimeType,
    }),
  });

  const uploaded = await client.uploads.upload(largePng, {
    idempotencyKey: 'sdk_real_upload_key_123456',
    workspaceId: 'ws_cloud_01',
    headers: {
      'x-workspace-member-id': 'mem_cloud_01',
      'X-OpenDesign-User-Id': 'usr_cloud_99',
      'idempotency-key': 'spoofed-lowercase-key',
      'Idempotency-Key': 'spoofed-title-key',
    },
  });
  assert.equal(uploaded.assetId, 'ma_s2s_2');
  assert.equal(presignReqs.length, 2, '413 prepareUpload retry issues second POST /uploads');
  assert.equal(putReqs.length, 1);
  assert.equal(commitReqs.length, 1);

  for (const req of [...presignReqs, ...commitReqs]) {
    assert.equal(req.headers['authorization'], undefined);
    assert.equal(req.headers['x-internal-token'], 's2s-internal-secret');
    assert.equal(req.headers['x-vela-workspace-id'], 'ws_cloud_01');
    assert.equal(req.headers['x-workspace-member-id'], 'mem_cloud_01');
    assert.equal(req.headers['x-opendesign-user-id'], 'usr_cloud_99');
    assert.notEqual(req.headers['idempotency-key'], 'spoofed-lowercase-key');
    assert.notEqual(req.headers['idempotency-key'], 'spoofed-title-key');
    assert.ok(String(req.headers['idempotency-key']).startsWith('sdk_real_upload_key_123456'));
  }

  // Presigned storage PUT MUST NEVER receive API auth, workspace, S2S custom headers, or Idempotency-Key
  const putHeaders = putReqs[0].headers;
  assert.equal(putHeaders['authorization'], undefined);
  assert.equal(putHeaders['x-internal-token'], undefined);
  assert.equal(putHeaders['x-vela-workspace-id'], undefined);
  assert.equal(putHeaders['x-workspace-member-id'], undefined);
  assert.equal(putHeaders['x-opendesign-user-id'], undefined);
  assert.equal(putHeaders['idempotency-key'], undefined);
});

test('S2S download headers (openDownloadStream & downloadUrl): forwards only on same-origin authenticated hops, strips on multi-hop 302 cross-origin CDN and unauthenticated/third-party URLs', async t => {
  const apiHops: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  const cdnHops: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];

  const cdnServer = await startServer((req, res) => {
    cdnHops.push({ url: req.url ?? '', headers: { ...req.headers } });
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(MP4_BYTES);
  });
  t.after(() => cdnServer.close());

  const apiServer = await startServer((req, res) => {
    apiHops.push({ url: req.url ?? '', headers: { ...req.headers } });
    if (req.url === '/api/v1/media/videos/tasks/vt_s2s/content') {
      res.writeHead(302, { Location: '/api/v1/media/videos/tasks/vt_s2s/signed' });
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/vt_s2s/signed') {
      res.writeHead(302, { Location: `${cdnServer.url}/signed.mp4?token=cdn-sig` });
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/public-sample') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(MP4_BYTES);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => apiServer.close());

  const client = createMediaClient({
    baseUrl: apiServer.url,
    auth: { kind: 'internal', internalToken: 's2s-dl-secret' },
    allowPrivateUrls: true,
  });

  const s2sHeaders = {
    'x-workspace-member-id': 'mem_dl_1',
    'X-OpenDesign-User-Id': 'usr_dl_42',
  };

  // 1. openDownloadStream: same-origin hop 0 -> same-origin hop 1 -> cross-origin CDN hop 2
  const opened = await client.openDownloadStream(`${apiServer.url}/api/v1/media/videos/tasks/vt_s2s/content`, {
    authenticated: true,
    workspaceId: 'ws_dl_1',
    headers: s2sHeaders,
    range: 'bytes=0-23',
  });
  try {
    assert.equal(opened.status, 200);
    await opened.response.arrayBuffer();
  } finally {
    opened.cleanup();
  }
  assert.equal(apiHops.length, 2);
  assert.equal(cdnHops.length, 1);
  for (const hop of apiHops) {
    assert.equal(hop.headers['authorization'], undefined);
    assert.equal(hop.headers['x-internal-token'], 's2s-dl-secret');
    assert.equal(hop.headers['x-vela-workspace-id'], 'ws_dl_1');
    assert.equal(hop.headers['x-workspace-member-id'], 'mem_dl_1');
    assert.equal(hop.headers['x-opendesign-user-id'], 'usr_dl_42');
    assert.equal(hop.headers['range'], 'bytes=0-23');
  }
  assert.equal(cdnHops[0].headers['authorization'], undefined);
  assert.equal(cdnHops[0].headers['x-internal-token'], undefined);
  assert.equal(cdnHops[0].headers['x-vela-workspace-id'], undefined);
  assert.equal(cdnHops[0].headers['x-workspace-member-id'], undefined);
  assert.equal(cdnHops[0].headers['x-opendesign-user-id'], undefined);
  assert.equal(cdnHops[0].headers['range'], 'bytes=0-23');

  // 2. downloadUrl preserves exact same isolation
  apiHops.length = 0;
  cdnHops.length = 0;
  const dl = await client.downloadUrl(`${apiServer.url}/api/v1/media/videos/tasks/vt_s2s/content`, {
    authenticated: true,
    workspaceId: 'ws_dl_2',
    headers: s2sHeaders,
  });
  assert.deepEqual(dl.bytes, MP4_BYTES);
  assert.equal(apiHops[0].headers['x-opendesign-user-id'], 'usr_dl_42');
  assert.equal(apiHops[0].headers['x-vela-workspace-id'], 'ws_dl_2');
  assert.equal(cdnHops[0].headers['x-opendesign-user-id'], undefined);
  assert.equal(cdnHops[0].headers['x-workspace-member-id'], undefined);
  assert.equal(cdnHops[0].headers['x-internal-token'], undefined);

  // 3. authenticated: false on same-origin & direct third-party URL with authenticated: true NEVER leak S2S headers
  apiHops.length = 0;
  cdnHops.length = 0;
  await client.downloadUrl(`${apiServer.url}/api/v1/media/public-sample`, {
    authenticated: false,
    workspaceId: 'ws_dl_3',
    headers: s2sHeaders,
  });
  assert.equal(apiHops[0].headers['x-internal-token'], undefined);
  assert.equal(apiHops[0].headers['x-workspace-member-id'], undefined);
  assert.equal(apiHops[0].headers['x-opendesign-user-id'], undefined);

  await client.downloadUrl(`${cdnServer.url}/direct-third-party.mp4`, {
    authenticated: true,
    workspaceId: 'ws_dl_3',
    headers: s2sHeaders,
  });
  assert.equal(cdnHops[0].headers['x-internal-token'], undefined);
  assert.equal(cdnHops[0].headers['x-vela-workspace-id'], undefined);
  assert.equal(cdnHops[0].headers['x-workspace-member-id'], undefined);
  assert.equal(cdnHops[0].headers['x-opendesign-user-id'], undefined);
});

test('Multi-tenant concurrency isolation: single shared MediaClient isolates dynamic internal auth, workspaceId, attribution, and S2S headers across concurrent tenants', async t => {
  const recorded: Array<{ path: string; headers: http.IncomingHttpHeaders; prompt?: string }> = [];

  const apiServer = await startServer(async (req, res, body) => {
    const parsed = body.length > 0 ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {};
    recorded.push({ path: req.url ?? '', headers: { ...req.headers }, prompt: typeof parsed.prompt === 'string' ? parsed.prompt : undefined });
    // Interleave response latency across tenants so requests overlap in flight
    await new Promise(r => setTimeout(r, parsed.prompt === 'alpha-prompt' ? 25 : 5));
    if (req.method === 'POST' && req.url === '/api/v1/media/images/generations') {
      const taskId = parsed.prompt === 'alpha-prompt' ? 'mit_alpha_1' : 'mit_beta_1';
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task_id: taskId, status: 'queued' }));
      return;
    }
    if (req.method === 'GET' && (req.url === '/api/v1/media/images/tasks/mit_alpha_1' || req.url === '/api/v1/media/images/tasks/mit_beta_1')) {
      const taskId = req.url.endsWith('mit_alpha_1') ? 'mit_alpha_1' : 'mit_beta_1';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        task_id: taskId,
        status: 'succeeded',
        assets: [{ asset_id: `ma_${taskId}`, url: `https://cdn.open-design.ai/${taskId}.png`, mime_type: 'image/png' }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => apiServer.close());

  const client = createMediaClient({
    baseUrl: apiServer.url,
    allowPrivateUrls: true,
    pollIntervalMs: 10,
    auth: async (ctx: AuthRequestContext) => {
      await new Promise(r => setTimeout(r, ctx.scopeKey === 'tenant-alpha' ? 15 : 2));
      return {
        kind: 'internal',
        internalToken: `tok_${ctx.scopeKey}`,
        headers: { 'x-workspace-member-id': `mem_${ctx.scopeKey}` },
      };
    },
  });

  const [resA, resB] = await Promise.all([
    client.images.generate({
      model: 'nano-banana-3-lite',
      prompt: 'alpha-prompt',
      scopeKey: 'tenant-alpha',
      workspaceId: 'ws_alpha',
      attribution: { sourceProduct: 'opengame', jobId: deterministicAttributionUuid('alpha-job') },
      headers: { 'X-OpenDesign-User-Id': 'usr_alpha' },
    }),
    client.images.generate({
      model: 'nano-banana-3-lite',
      prompt: 'beta-prompt',
      scopeKey: 'tenant-beta',
      workspaceId: 'ws_beta',
      attribution: { sourceProduct: 'pilot', jobId: deterministicAttributionUuid('beta-job') },
      headers: { 'X-OpenDesign-User-Id': 'usr_beta' },
    }),
  ]);

  assert.equal(resA.taskId, 'mit_alpha_1');
  assert.equal(resB.taskId, 'mit_beta_1');

  const alphaReq = recorded.find(r => r.prompt === 'alpha-prompt');
  const betaReq = recorded.find(r => r.prompt === 'beta-prompt');
  const alphaPoll = recorded.find(r => r.path === '/api/v1/media/images/tasks/mit_alpha_1');
  const betaPoll = recorded.find(r => r.path === '/api/v1/media/images/tasks/mit_beta_1');
  assert.ok(alphaReq && betaReq && alphaPoll && betaPoll);

  assert.equal(alphaReq.headers['x-internal-token'], 'tok_tenant-alpha');
  assert.equal(alphaReq.headers['x-workspace-member-id'], 'mem_tenant-alpha');
  assert.equal(alphaReq.headers['x-vela-workspace-id'], 'ws_alpha');
  assert.equal(alphaReq.headers['x-opendesign-user-id'], 'usr_alpha');
  assert.equal(alphaReq.headers['x-source-product'], 'opengame');
  assert.equal(alphaReq.headers['x-openmotion-job-id'], deterministicAttributionUuid('alpha-job'));
  assert.equal(alphaPoll.headers['x-internal-token'], 'tok_tenant-alpha');
  assert.equal(alphaPoll.headers['x-vela-workspace-id'], 'ws_alpha');

  assert.equal(betaReq.headers['x-internal-token'], 'tok_tenant-beta');
  assert.equal(betaReq.headers['x-workspace-member-id'], 'mem_tenant-beta');
  assert.equal(betaReq.headers['x-vela-workspace-id'], 'ws_beta');
  assert.equal(betaReq.headers['x-opendesign-user-id'], 'usr_beta');
  assert.equal(betaReq.headers['x-source-product'], 'pilot');
  assert.equal(betaReq.headers['x-openmotion-job-id'], deterministicAttributionUuid('beta-job'));
  assert.equal(betaPoll.headers['x-internal-token'], 'tok_tenant-beta');
  assert.equal(betaPoll.headers['x-vela-workspace-id'], 'ws_beta');
});
