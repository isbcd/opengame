import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import {
  createMediaFormController,
  createMediaFrontendClient,
  createMediaTaskController,
  isMediaFrontendClientError,
  type MediaTaskStorage,
} from '../src/browser/index.ts';
import {
  describeKnownModel,
  normalizeMediaModel,
  prepareModelParameters,
} from '../src/capabilities/index.ts';
import { createMediaClient } from '../src/client.ts';
import { MediaSdkError, isMediaSdkError } from '../src/errors.ts';
import { toNodeMediaHandler } from '../src/node/index.ts';
import { classifyMediaUiAction, serializeMediaFrontendError } from '../src/protocol/index.ts';
import { useMediaGenerator, type UseMediaGeneratorResult } from '../src/react/index.ts';
import { createMediaServerHandler } from '../src/server/index.ts';

function makeMemoryStorage(): MediaTaskStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: key => {
      map.delete(key);
    },
  };
}

function makeFakePng(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

async function startNodeServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

// ── 1. Plane Gap Closures (OPEND-6169 & OPEND-6612) ──────────────────────────

test('OPEND-6169: Atlas seconds-based music schema preserves integer duration while ElevenLabs maps to music_length_ms', async () => {
  const atlasMusicModel = normalizeMediaModel(
    {
      model: 'elevenlabs/music-v2.5/text-to-music',
      kind: 'audio_music',
      enabled: true,
      display_name: 'Atlas Music 2.5',
      capabilities: {
        duration: { minimum: 5, maximum: 240 },
      },
    },
    { registry: false },
  );
  assert.equal(atlasMusicModel.audio?.durationBounds?.unit, 'seconds');
  assert.equal(atlasMusicModel.audio?.durationBounds?.minSeconds, 5);
  assert.equal(atlasMusicModel.audio?.durationBounds?.maxSeconds, 240);

  const preparedAtlas = prepareModelParameters(
    atlasMusicModel,
    { duration: 30 },
    { convertMusicDurationToMs: true, registry: false },
  );
  assert.equal(preparedAtlas.parameters.duration, 30);
  assert.equal(preparedAtlas.parameters.music_length_ms, undefined);

  // Verify client.audio.submitMusic wires `duration` when durationWireKey === 'duration'
  // and keeps `music_length_ms` by default.
  const sentPayloads: Record<string, unknown>[] = [];
  const client = createMediaClient({
    origin: 'https://amr-test.example',
    auth: 'tok_music',
    fetcher: async (_url, init) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ task_id: 'mat_1', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await client.audio.submitMusic({
    model: 'elevenlabs/music-v2.5/text-to-music',
    prompt: 'calm piano',
    durationSeconds: 30,
    durationWireKey: 'duration',
  });
  await client.audio.submitMusic({
    model: 'elevenlabs-music-v2',
    prompt: 'calm piano',
    durationSeconds: 30,
  });

  assert.deepEqual((sentPayloads[0] as { parameters: Record<string, unknown> }).parameters, {
    prompt: 'calm piano',
    duration: 30,
  });
  assert.deepEqual((sentPayloads[1] as { parameters: Record<string, unknown> }).parameters, {
    prompt: 'calm piano',
    music_length_ms: 30000,
  });
});

test('OPEND-6612: videos.submit rejects mixing first_frame/last_frame with reference or untagged images before upload or API call', async () => {
  let fetchCalls = 0;
  const client = createMediaClient({
    origin: 'https://amr-test.example',
    auth: 'tok_vid',
    fetcher: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ task_id: 'vid_ok', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  // Mixed first_frame + untagged legacy image -> rejected locally
  await assert.rejects(
    () =>
      client.videos.submit({
        model: 'doubao-seedance-2-5-260628',
        prompt: 'pan across scene',
        images: [
          { input: { assetId: 'ma_1' }, role: 'first_frame' },
          { input: { assetId: 'ma_2' } },
        ],
      }),
    (err: unknown) =>
      isMediaSdkError(err) &&
      err.code === 'invalid_request' &&
      err.category === 'user_input' &&
      err.invalidParam === 'images' &&
      err.invalidReason === 'conflicting_image_roles',
  );

  // Mixed first_frame + explicit reference -> rejected locally
  await assert.rejects(
    () =>
      client.videos.submit({
        model: 'doubao-seedance-2-5-260628',
        prompt: 'pan across scene',
        images: [
          { input: { assetId: 'ma_1' }, role: 'first_frame' },
          { input: { assetId: 'ma_2' }, role: 'reference' },
        ],
      }),
    (err: unknown) => isMediaSdkError(err) && err.invalidReason === 'conflicting_image_roles',
  );

  // Duplicate first_frame -> rejected locally
  await assert.rejects(
    () =>
      client.videos.submit({
        model: 'doubao-seedance-2-5-260628',
        prompt: 'pan across scene',
        images: [
          { input: { assetId: 'ma_1' }, role: 'first_frame' },
          { input: { assetId: 'ma_2' }, role: 'first_frame' },
        ],
      }),
    (err: unknown) => isMediaSdkError(err) && err.invalidReason === 'duplicate_frame_role',
  );
  assert.equal(fetchCalls, 0, 'invalid role combinations must never hit upload or AMR API');

  // Legal first_frame + last_frame pair -> succeeds
  const pairReceipt = await client.videos.submit({
    model: 'doubao-seedance-2-5-260628',
    prompt: 'morph smoothly',
    images: [
      { input: { assetId: 'ma_1' }, role: 'first_frame' },
      { input: { assetId: 'ma_2' }, role: 'last_frame' },
    ],
  });
  assert.equal(pairReceipt.taskId, 'vid_ok');

  // Legal pure multi-reference -> succeeds
  const refReceipt = await client.videos.submit({
    model: 'doubao-seedance-2-5-260628',
    prompt: 'keep subject consistent',
    images: [
      { input: { assetId: 'ma_1' }, role: 'reference' },
      { input: { assetId: 'ma_2' }, role: 'reference' },
    ],
  });
  assert.equal(refReceipt.taskId, 'vid_ok');
  assert.equal(fetchCalls, 2);
});

// ── 2. Full-Stack Server BFF + Node Bridge + Browser Client ──────────────────

test('Full-stack BFF + Browser client: catalog, streaming upload, validated submit, tenant access, delivery hook & HTTP Range proxy', async t => {
  const pngBytes = makeFakePng();
  const videoBytes = new Uint8Array(1024);
  for (let i = 0; i < videoBytes.length; i += 1) videoBytes[i] = i % 251;

  const amrCalls: Array<{ method: string; path: string; auth?: string | null; body?: unknown }> = [];
  let pollCount = 0;
  let deliverShouldFail = false;

  const amrClient = createMediaClient({
    origin: 'https://amr-mock.example',
    auth: 'secret_amr_internal_key',
    allowPrivateUrls: true,
    fetcher: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      amrCalls.push({
        method,
        path: url.pathname + url.search,
        auth: headers.get('authorization'),
      });

      if (url.pathname === '/api/v1/media/models') {
        return new Response(
          JSON.stringify({
            models: [
              {
                model: 'nano-banana-2-lite',
                kind: 'image',
                enabled: true,
                display_name: 'Nano Banana 2 Lite',
                capabilities: {
                  profiles: {
                    generations: {
                      default: { aspect_ratio: '1:1', resolution: '1K' },
                      profiles: [
                        { aspect_ratio: '1:1', resolution: '1K' },
                        { aspect_ratio: '1:1', resolution: '2K' },
                        { aspect_ratio: '16:9', resolution: '1K' },
                      ],
                    },
                  },
                },
              },
              {
                model: 'doubao-seedance-2-5-260628',
                kind: 'video',
                enabled: true,
                display_name: 'Seedance 2.5',
                capabilities: {
                  durations: [4, 5, 8],
                  resolutions: ['720p', '1080p'],
                  ratios: ['16:9', '9:16'],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname === '/api/v1/media/uploads' && method === 'POST') {
        return new Response(
          JSON.stringify({
            asset_id: 'ma_uploaded_1',
            upload_url: 'https://storage-cdn.example/put/ma_uploaded_1',
            upload_headers: { 'content-type': 'image/png' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.origin === 'https://storage-cdn.example' && method === 'PUT') {
        assert.equal(headers.get('authorization'), null, 'Storage PUT must never carry AMR auth');
        return new Response(null, { status: 200 });
      }

      if (url.pathname === '/api/v1/media/uploads/ma_uploaded_1/commit' && method === 'POST') {
        return new Response(
          JSON.stringify({ asset_id: 'ma_uploaded_1', status: 'ready', size_bytes: pngBytes.byteLength }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname === '/api/v1/media/videos/tasks' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        amrCalls[amrCalls.length - 1]!.body = body;
        return new Response(JSON.stringify({ task_id: 'vid_task_77', status: 'queued' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.pathname === '/api/v1/media/videos/tasks/vid_task_77' && method === 'GET') {
        pollCount += 1;
        const status = pollCount === 1 ? 'running' : 'succeeded';
        return new Response(
          JSON.stringify({
            task_id: 'vid_task_77',
            model: 'doubao-seedance-2-5-260628',
            status,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname === '/api/v1/media/videos/tasks/vid_task_77/content' && method === 'GET') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn-media.example/clips/vid_task_77.mp4' },
        });
      }

      if (url.origin === 'https://cdn-media.example' && method === 'GET') {
        assert.equal(headers.get('authorization'), null, '302 CDN download must strip AMR authorization');
        const range = headers.get('range');
        if (range === 'bytes=0-127') {
          return new Response(videoBytes.subarray(0, 128), {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-length': '128',
              'content-range': `bytes 0-127/${videoBytes.byteLength}`,
              'accept-ranges': 'bytes',
            },
          });
        }
        return new Response(videoBytes, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(videoBytes.byteLength) },
        });
      }

      return new Response(JSON.stringify({ error: { code: 'not_found', message: url.pathname } }), { status: 404 });
    },
  });

  const taskOwners = new Map<string, string>();
  const serverHandler = createMediaServerHandler({
    client: amrClient,
    basePath: '/api/media',
    livePublicCatalog: false,
    resolveRequestContext: req => {
      const userId = req.headers.get('x-demo-user') || '';
      if (!userId) {
        throw new MediaSdkError('Sign in required', { code: 'unauthorized', status: 401, source: 'local' });
      }
      return { userId, scopeKey: userId };
    },
    assertTaskAccess: (ctx, target) => {
      const owner = taskOwners.get(target.taskId);
      if (owner && owner !== ctx.userId) {
        throw new MediaSdkError('Forbidden task access', { code: 'forbidden', status: 403, source: 'local' });
      }
    },
    onTaskSubmitted: (ctx, snap) => {
      if (ctx.userId) taskOwners.set(snap.taskId, ctx.userId);
    },
    onTaskSucceeded: (_ctx, snap) => {
      if (deliverShouldFail) {
        throw new Error('ENOSPC: disk full while writing Asset Library');
      }
      return { libraryAssetId: `lib_${snap.taskId}` };
    },
  });

  const srv = await startNodeServer(toNodeMediaHandler(serverHandler));
  t.after(() => srv.close());

  // 1. Unauthenticated request -> 401 with uiAction: 'sign_in'
  const anonClient = createMediaFrontendClient({ endpoint: `${srv.url}/api/media` });
  await assert.rejects(
    () => anonClient.listModels(),
    (err: unknown) => isMediaFrontendClientError(err) && err.status === 401 && err.uiAction === 'sign_in',
  );

  // 2. Authenticated catalog discovery + filter_empty detection
  const userAClient = createMediaFrontendClient({
    endpoint: `${srv.url}/api/media`,
    headers: { 'x-demo-user': 'user_alice' },
  });
  const imgCatalog = await userAClient.listModels({ modality: 'image' });
  assert.equal(imgCatalog.status, 'ok');
  assert.equal(imgCatalog.models.length, 1);
  assert.equal(imgCatalog.models[0]!.model, 'nano-banana-2-lite');

  const audioCatalog = await userAClient.listModels({ modality: 'audio' });
  assert.equal(audioCatalog.status, 'filter_empty');
  assert.equal(audioCatalog.models.length, 0);

  // 3. Invalid parameter caught at BFF BEFORE hitting AMR (400 + uiAction: 'edit_input')
  await assert.rejects(
    () =>
      userAClient.submitTask({
        modality: 'image',
        model: 'nano-banana-2-lite',
        prompt: 'a cat',
        parameters: { aspect_ratio: '16:9', resolution: '2K' }, // illegal pair on nano-banana-2-lite!
      }),
    (err: unknown) =>
      isMediaFrontendClientError(err) &&
      err.status === 400 &&
      err.category === 'user_input' &&
      err.uiAction === 'edit_input',
  );

  // 4. Streaming binary upload from browser client -> BFF -> AMR
  const uploaded = await userAClient.uploadFile(pngBytes, { filename: 'frame.png', mimeType: 'image/png' });
  assert.equal(uploaded.assetId, 'ma_uploaded_1');
  assert.equal(uploaded.bytes, pngBytes.byteLength);

  // 5. Submit video task & verify owner isolation (user_bob gets 403)
  const submitted = await userAClient.submitTask({
    modality: 'video',
    model: 'doubao-seedance-2-5-260628',
    prompt: 'ocean waves',
    parameters: { duration: 5, resolution: '720p', ratio: '16:9' },
    references: [{ assetId: uploaded.assetId, kind: 'image', role: 'first_frame' }],
    idempotencyKey: 'vid_stable_key_1',
  });
  assert.equal(submitted.taskId, 'vid_task_77');
  assert.equal(submitted.status, 'queued');

  const userBClient = createMediaFrontendClient({
    endpoint: `${srv.url}/api/media`,
    headers: { 'x-demo-user': 'user_bob' },
  });
  await assert.rejects(
    () => userBClient.getTask('video', 'vid_task_77'),
    (err: unknown) => isMediaFrontendClientError(err) && err.status === 403,
  );

  // 6. Poll running -> delivery_failed recovery preserves taskId + outputs -> retry succeeds with Asset Library metadata
  const runningSnap = await userAClient.getTask('video', 'vid_task_77');
  assert.equal(runningSnap.status, 'running');

  deliverShouldFail = true;
  const deliveryErrSnap = await userAClient.getTask('video', 'vid_task_77');
  assert.equal(deliveryErrSnap.status, 'succeeded');
  assert.equal(deliveryErrSnap.taskId, 'vid_task_77');
  assert.equal(deliveryErrSnap.outputs.length, 1);
  assert.equal(deliveryErrSnap.error?.category, 'delivery_failed');
  assert.equal(deliveryErrSnap.error?.uiAction, 'recover_delivery');

  deliverShouldFail = false;
  const doneSnap = await userAClient.getTask('video', 'vid_task_77');
  assert.equal(doneSnap.status, 'succeeded');
  assert.deepEqual(doneSnap.delivered, { libraryAssetId: 'lib_vid_task_77' });

  // 7. Stream proxied video content with HTTP Range (206 Partial Content), verifying zero credential leakage
  const rangeRes = await fetch(userAClient.resolveContentUrl(doneSnap.outputs[0]!.contentUrl), {
    headers: { 'x-demo-user': 'user_alice', range: 'bytes=0-127' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-127/1024');
  assert.equal(rangeRes.headers.get('authorization'), null);
  const partialBytes = new Uint8Array(await rangeRes.arrayBuffer());
  assert.equal(partialBytes.byteLength, 128);
  assert.equal(partialBytes[0], 0);
  assert.equal(partialBytes[127], 127);
});

test('Unified uiAction classification covers all billing, auth, rate-limit, policy, input, and delivery codes', () => {
  assert.equal(classifyMediaUiAction({ status: 401, code: 'untrusted_caller' }), 'sign_in');
  assert.equal(classifyMediaUiAction({ status: 402, code: 'insufficient_credits' }), 'topup');
  assert.equal(classifyMediaUiAction({ code: 'quota_exceeded' }), 'topup');
  assert.equal(classifyMediaUiAction({ code: 'balance_low' }), 'topup');
  assert.equal(classifyMediaUiAction({ code: 'subscription_past_due' }), 'topup');
  assert.equal(classifyMediaUiAction({ code: 'payment_method_required' }), 'topup');
  assert.equal(classifyMediaUiAction({ status: 403, code: 'tier_model_not_entitled' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ code: 'account_not_entitled' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ code: 'plan_not_entitled' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ code: 'model_access_denied' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ code: 'upgrade_required' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ code: 'media_not_included' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ code: 'plus_required' }), 'upgrade');
  assert.equal(classifyMediaUiAction({ category: 'policy_blocked', code: 'content_policy_violation' }), 'edit_input');
  assert.equal(classifyMediaUiAction({ category: 'user_input', code: 'invalid_request' }), 'edit_input');
  assert.equal(classifyMediaUiAction({ category: 'tenant_concurrency', status: 429 }), 'concurrency_limit');
  assert.equal(classifyMediaUiAction({ code: 'concurrency_limit' }), 'concurrency_limit');
  assert.equal(classifyMediaUiAction({ category: 'provider_capacity', status: 503 }), 'wait_and_retry');
  assert.equal(classifyMediaUiAction({ category: 'delivery_failed', code: 'delivery_failed' }), 'recover_delivery');
  assert.equal(classifyMediaUiAction({ category: 'infra_error', retryable: true }), 'retry');
});

// ── 3. Browser Form Controller (Dynamic Linkage & Zero-Hardcode Rules) ───────

test('Browser form controller (OPEND-5748): switching aspect_ratio 1:1/2K -> 16:9 auto-resets resolution to 1K and emits paired output', () => {
  const nb2Lite = normalizeMediaModel(
    {
      model: 'nano-banana-2-lite',
      kind: 'image',
      enabled: true,
      display_name: 'Nano Banana 2 Lite',
      capabilities: {
        profiles: {
          generations: {
            default: { aspect_ratio: '1:1', resolution: '1K' },
            profiles: [
              { aspect_ratio: '1:1', resolution: '1K' },
              { aspect_ratio: '1:1', resolution: '2K' },
              { aspect_ratio: '16:9', resolution: '1K' },
            ],
          },
        },
      },
    },
    { registry: false },
  );

  const form = createMediaFormController({
    modality: 'image',
    models: [nb2Lite],
    initialPrompt: 'green airplane on white background',
  });

  form.setField('aspect_ratio', '1:1');
  form.setField('resolution', '2K');
  assert.equal(form.getState().values.aspect_ratio, '1:1');
  assert.equal(form.getState().values.resolution, '2K');
  assert.equal(form.getState().canSubmit, true);

  // Switch aspect_ratio to 16:9 -> 2K is incompatible, MUST auto-reset to 1K!
  form.setField('aspect_ratio', '16:9');
  const st = form.getState();
  assert.equal(st.values.aspect_ratio, '16:9');
  assert.equal(st.values.resolution, '1K');
  assert.ok(
    st.autoAdjustments.some(a => a.field === 'resolution' && a.from === '2K' && a.to === '1K'),
    'must record auto-adjustment for resolution reset',
  );
  const resField = st.fields.find(f => f.key === 'resolution');
  assert.deepEqual(
    resField?.choices?.map(c => c.value),
    ['1K'],
    'resolution choices must narrow to only compatible values for 16:9',
  );

  const req = form.buildSubmitRequest();
  assert.deepEqual(req.parameters?.output, { aspect_ratio: '16:9', resolution: '1K' });
});

test('Browser form controller (OPEND-5725/5742/6169): music uses seconds in UI, clamps max bounds, and adapts wire format per model', () => {
  const elevenMusic = describeKnownModel('elevenlabs-music-v2');
  assert.ok(elevenMusic);
  const atlasMusic = normalizeMediaModel(
    {
      model: 'atlas-music-sec',
      kind: 'audio_music',
      enabled: true,
      capabilities: { duration: { minimum: 5, maximum: 120 } },
    },
    { registry: false },
  );

  const form = createMediaFormController({
    modality: 'audio',
    models: [elevenMusic, atlasMusic],
    initialPrompt: 'gentle rain piano',
  });

  // Out-of-range 600s clamps down to ElevenLabs max (300s) and converts to ms on wire
  form.setField('duration', 600);
  const maxS = elevenMusic.audio?.durationBounds?.maxSeconds ?? 300;
  assert.equal(form.getState().values.duration, maxS);
  const elevenReq = form.buildSubmitRequest();
  assert.equal(elevenReq.parameters?.music_length_ms, maxS * 1000);
  assert.equal(elevenReq.parameters?.duration, undefined);

  // Switching to Atlas seconds-based music clamps 300s -> 120s and emits integer `duration`
  form.setModel('atlas-music-sec');
  assert.equal(form.getState().values.duration, 120);
  const atlasReq = form.buildSubmitRequest();
  assert.equal(atlasReq.parameters?.duration, 120);
  assert.equal(atlasReq.parameters?.music_length_ms, undefined);
});

test('Browser form controller (OPEND-6612/6370/4391): video guards role conflicts, clamps durations, and auto-reselects deprecated models', () => {
  const happywan = describeKnownModel('happywan');
  const wan = describeKnownModel('wan-2.7');
  assert.ok(happywan && wan);

  const form = createMediaFormController({
    modality: 'video',
    models: [happywan, wan],
    initialModel: 'happywan',
    initialPrompt: 'rolling yellow ball',
  });

  // Adding first_frame + untagged reference triggers live validation error before submit
  const r1 = form.addReference({ kind: 'image', role: 'first_frame', assetId: 'ma_1' });
  const r2 = form.addReference({ kind: 'image', assetId: 'ma_2' });
  assert.equal(form.getState().canSubmit, false);
  assert.ok(form.getState().validation.issues.some(i => i.key === 'references'));

  // Tagging r2 as last_frame resolves conflict immediately
  form.setReferenceRole(r2.id, 'last_frame');
  assert.equal(form.getState().canSubmit, true);

  // Removing r1 leaves only last_frame (still valid) and deprecating happywan auto-reselects Wan 2.7
  form.removeReference(r1.id);
  form.setModels([wan]);
  assert.equal(form.getState().selectedModelId, 'wan-2.7');
  assert.ok(form.getState().autoAdjustments.some(a => a.field === 'model' && a.to === 'wan-2.7'));
});

// ── 4. Browser Task Controller (Anti-Double-Click & Page-Refresh Recovery) ───

test('Browser task controller deduplicates rapid double-clicks and restores in-flight task across simulated page refresh', async () => {
  let uploadCalls = 0;
  let submitCalls = 0;
  let pollCalls = 0;
  let releaseSubmit: (() => void) | null = null;
  const storage = makeMemoryStorage();

  const mockClient = createMediaFrontendClient({
    endpoint: 'https://bff.example/api/media',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/media/uploads') {
        uploadCalls += 1;
        return new Response(JSON.stringify({ assetId: 'ma_ref_1', mimeType: 'image/png', bytes: 12 }), { status: 201 });
      }
      if (url.pathname === '/api/media/tasks' && init?.method === 'POST') {
        submitCalls += 1;
        await new Promise<void>(resolve => {
          releaseSubmit = resolve;
        });
        return new Response(
          JSON.stringify({
            taskId: 'mit_refresh_42',
            modality: 'image',
            model: 'seedream-5.5',
            status: 'queued',
            outputs: [],
          }),
          { status: 202 },
        );
      }
      if (url.pathname === '/api/media/tasks/image/mit_refresh_42') {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
              taskId: 'mit_refresh_42',
              modality: 'image',
              model: 'seedream-5.5',
              status: 'running',
              outputs: [],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            taskId: 'mit_refresh_42',
            modality: 'image',
            model: 'seedream-5.5',
            status: 'succeeded',
            outputs: [
              {
                index: 0,
                kind: 'image',
                mimeType: 'image/png',
                contentUrl: '/api/media/tasks/image/mit_refresh_42/content?index=0',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const controllerA = createMediaTaskController({
    client: mockClient,
    pollIntervalMs: 50,
    storage,
    storageKey: 'test.active.image',
  });

  const file = new Blob([makeFakePng()], { type: 'image/png' });
  const submitInput = {
    request: { modality: 'image' as const, model: 'seedream-5.5', prompt: 'sunset' },
    references: [{ id: 'r1', kind: 'image' as const, file, name: 'ref.png', mimeType: 'image/png' }],
  };

  // Rapid double-click while uploading/submitting must coalesce into ONE upload + ONE submit
  const p1 = controllerA.submit(submitInput);
  const p2 = controllerA.submit(submitInput);
  assert.strictEqual(p1, p2, 'second rapid submit must return exact same in-flight promise');

  // Wait until POST /tasks is in-flight, release it, then let first poll run
  while (!releaseSubmit) {
    await new Promise(r => setTimeout(r, 10));
  }
  releaseSubmit();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(uploadCalls, 1);
  assert.equal(submitCalls, 1);
  assert.ok(storage.getItem('test.active.image')?.includes('mit_refresh_42'));

  // Simulate browser refresh: unmount/cancel controllerA WITHOUT calling reset()
  controllerA.cancel();
  await p1;

  // Fresh controllerB mounts after refresh and restores persisted task without re-submitting
  const controllerB = createMediaTaskController({
    client: mockClient,
    pollIntervalMs: 50,
    storage,
    storageKey: 'test.active.image',
  });
  const restored = await controllerB.restore();
  assert.equal(submitCalls, 1, 'restore must NEVER re-submit POST /tasks');
  assert.equal(restored?.status, 'succeeded');
  assert.equal(restored?.outputs[0]?.contentUrl, 'https://bff.example/api/media/tasks/image/mit_refresh_42/content?index=0');
  assert.equal(storage.getItem('test.active.image'), null, 'persisted entry clears on terminal success');
});

// ── 5. Real React 19 Integration Test (`useMediaGenerator` over live HTTP) ───

test('React 19 useMediaGenerator end-to-end: live DOM mount -> catalog -> 16:9 auto-reset -> submit -> poll -> rendered output URL', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  t.after(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    dom.window.close();
  });

  const amrClient = createMediaClient({
    origin: 'https://amr-react-test.example',
    auth: 'tok_react',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/models') {
        return new Response(
          JSON.stringify({
            models: [
              {
                model: 'nano-banana-2-lite',
                kind: 'image',
                enabled: true,
                display_name: 'Nano Banana 2 Lite',
                capabilities: {
                  profiles: {
                    generations: {
                      default: { aspect_ratio: '1:1', resolution: '1K' },
                      profiles: [
                        { aspect_ratio: '1:1', resolution: '1K' },
                        { aspect_ratio: '1:1', resolution: '2K' },
                        { aspect_ratio: '16:9', resolution: '1K' },
                      ],
                    },
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/images/generations' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}'));
        assert.deepEqual(body.output, { aspect_ratio: '16:9', resolution: '1K' });
        return new Response(JSON.stringify({ task_id: 'mit_react_1', status: 'queued' }), { status: 202 });
      }
      if (url.pathname === '/api/v1/media/images/tasks/mit_react_1') {
        return new Response(
          JSON.stringify({
            task_id: 'mit_react_1',
            model: 'nano-banana-2-lite',
            status: 'succeeded',
            assets: [
              {
                asset_id: 'ma_out_1',
                url: 'https://cdn-react.example/outputs/mit_react_1.png',
                mime_type: 'image/png',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const srv = await startNodeServer(
    toNodeMediaHandler(
      createMediaServerHandler({
        client: amrClient,
        basePath: '/api/media',
        livePublicCatalog: false,
      }),
    ),
  );
  t.after(() => srv.close());

  let latest: UseMediaGeneratorResult | null = null;
  const storage = makeMemoryStorage();

  function DemoImagePage() {
    const gen = useMediaGenerator({
      endpoint: `${srv.url}/api/media`,
      modality: 'image',
      pollIntervalMs: 50,
      storage,
      autoRestore: false,
    });
    latest = gen;
    return React.createElement(
      'div',
      { 'data-phase': gen.phase, 'data-model': gen.selectedModelId ?? '' },
      gen.outputs[0]?.contentUrl ?? 'empty',
    );
  }

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(React.createElement(DemoImagePage));
    });

    // Wait for catalog fetch
    for (let i = 0; i < 30 && (!latest || latest.catalogLoading); i += 1) {
      await React.act(async () => {
        await new Promise(r => setTimeout(r, 20));
      });
    }
    assert.ok(latest);
    assert.equal(latest.selectedModelId, 'nano-banana-2-lite');

    // Drive interactive parameter linkage inside React state
    await React.act(async () => {
      latest!.setPrompt('minimalist green airplane');
      latest!.setField('aspect_ratio', '1:1');
      latest!.setField('resolution', '2K');
    });
    assert.equal(latest.values.resolution, '2K');

    await React.act(async () => {
      latest!.setField('aspect_ratio', '16:9');
    });
    assert.equal(latest.values.resolution, '1K', 'React hook auto-resets incompatible 2K -> 1K');
    assert.equal(latest.canSubmit, true);

    // Submit and poll to completion through real local Node HTTP BFF
    await React.act(async () => {
      await latest!.submit();
    });

    assert.equal(latest.phase, 'succeeded');
    assert.equal(latest.outputs.length, 1);
    assert.match(latest.outputs[0]!.contentUrl, /\/api\/media\/tasks\/image\/mit_react_1\/content\?index=0$/);
    assert.equal(container.textContent, latest.outputs[0]!.contentUrl);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
  }
});

test('Browser form controller (OPEND-6408): 3D operation switching dynamically updates fields and top-level requirements', () => {
  const tripo = describeKnownModel('tripo-3.0');
  assert.ok(tripo);
  const form = createMediaFormController({
    modality: '3d',
    models: [tripo],
    initialOperation: 'text_to_model',
  });
  assert.equal(form.getState().operation, 'text_to_model');
  assert.equal(form.getState().canSubmit, false, 'text_to_model requires a prompt');

  form.setPrompt('low-poly treasure chest');
  assert.equal(form.getState().canSubmit, true);

  form.setOperation('image_to_model');
  assert.equal(form.getState().operation, 'image_to_model');
  assert.equal(form.getState().canSubmit, false, 'image_to_model requires at least one reference image');

  form.addReference({ kind: 'image', assetId: 'ma_chest_ref' });
  assert.equal(form.getState().canSubmit, true);
  const req = form.buildSubmitRequest();
  assert.equal(req.modality, '3d');
  assert.equal(req.operation, 'image_to_model');
  assert.equal(req.references?.[0]?.assetId, 'ma_chest_ref');
});

test('Server BFF multipart/form-data upload and React 19 uiAction surface on 402 insufficient_credits', async t => {
  const amrClient = createMediaClient({
    origin: 'https://amr-billing-test.example',
    auth: 'tok_bill',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/models') {
        return new Response(
          JSON.stringify({
            models: [{ model: 'seedream-5.5', kind: 'image', enabled: true, display_name: 'Seedream 5.5' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/uploads' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            asset_id: 'ma_mp_1',
            upload_url: 'https://storage-mp.example/put/ma_mp_1',
            upload_headers: { 'content-type': 'image/png' },
          }),
          { status: 201 },
        );
      }
      if (url.origin === 'https://storage-mp.example') {
        return new Response(null, { status: 200 });
      }
      if (url.pathname === '/api/v1/media/uploads/ma_mp_1/commit') {
        return new Response(JSON.stringify({ asset_id: 'ma_mp_1', status: 'ready', size_bytes: 12 }), { status: 200 });
      }
      if (url.pathname === '/api/v1/media/images/generations') {
        return new Response(
          JSON.stringify({ error: { code: 'insufficient_credits', message: 'Not enough credits' } }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const handler = createMediaServerHandler({
    client: amrClient,
    basePath: '/api/media',
    livePublicCatalog: false,
  });
  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => srv.close());

  // 1. Multipart form-data upload directly to BFF
  const fd = new FormData();
  fd.append('file', new Blob([makeFakePng()], { type: 'image/png' }), 'hero.png');
  const upRes = await fetch(`${srv.url}/api/media/uploads`, { method: 'POST', body: fd });
  assert.equal(upRes.status, 201);
  const upJson = (await upRes.json()) as { assetId: string; filename?: string };
  assert.equal(upJson.assetId, 'ma_mp_1');
  assert.equal(upJson.filename, 'hero.png');

  // 2. React hook surfaces 402 as uiAction === 'topup' and category === 'auth_or_billing'
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    dom.window.close();
  });

  let latest: UseMediaGeneratorResult | null = null;
  function BillingPage() {
    latest = useMediaGenerator({
      endpoint: `${srv.url}/api/media`,
      modality: 'image',
      storage: false,
      autoRestore: false,
    });
    return React.createElement('div', null, latest.uiAction);
  }

  const root = createRoot(dom.window.document.getElementById('root')!);

  try {
    await React.act(async () => {
      root.render(React.createElement(BillingPage));
    });
    for (let i = 0; i < 30 && (!latest || latest.catalogLoading); i += 1) {
      await React.act(async () => {
        await new Promise(r => setTimeout(r, 20));
      });
    }
    await React.act(async () => {
      latest!.setPrompt('gold coin');
    });
    await React.act(async () => {
      await latest!.submit();
    });

    assert.equal(latest!.phase, 'failed');
    assert.equal(latest!.error?.status, 402);
    assert.equal(latest!.error?.category, 'auth_or_billing');
    assert.equal(latest!.uiAction, 'topup');
    assert.equal(dom.window.document.getElementById('root')!.textContent, 'topup');
  } finally {
    await React.act(async () => {
      root.unmount();
    });
  }
});

test('Dogfooding regressions: plain HTTP Error 403 preserves status/uiAction, local-file image edit builds edit mode, and buildEstimateRequest maps quality/duration/chars', async t => {
  // 1. Plain host Error with status: 403 in assertTaskAccess returns HTTP 403 (not 502)
  const err403 = Object.assign(new Error('Forbidden task access'), { status: 403, code: 'forbidden' });
  const serialized = serializeMediaFrontendError(err403);
  assert.equal(serialized.status, 403);
  assert.equal(serialized.body.error.code, 'forbidden');
  assert.equal(serialized.body.error.category, 'auth_or_billing');
  assert.equal(serialized.body.error.uiAction, 'upgrade');
  assert.equal(serialized.body.error.retryable, false);

  const amrClient = createMediaClient({
    baseUrl: 'https://amr.example.test',
    auth: { kind: 'bearer', token: 'tok' },
    fetcher: async () => new Response('{}', { status: 200 }),
  });
  const handler = createMediaServerHandler({
    client: amrClient,
    assertTaskAccess: () => {
      throw err403;
    },
  });
  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => srv.close());
  const forbiddenRes = await fetch(`${srv.url}/api/media/tasks/image/mit_secret_1`);
  assert.equal(forbiddenRes.status, 403);
  const forbiddenJson = (await forbiddenRes.json()) as { error: { code: string; uiAction: string } };
  assert.equal(forbiddenJson.error.code, 'forbidden');
  assert.equal(forbiddenJson.error.uiAction, 'upgrade');

  // 2. buildSubmitRequest([]) preserves edit mode when pending File references exist + buildEstimateRequest maps quality/ratio/resolution
  const model = normalizeMediaModel({
    model: 'gpt-image-2',
    kind: 'image',
    enabled: true,
    capabilities: {
      edits: true,
      max_input_images: 5,
      quality: { values: ['low', 'medium', 'high'], default: 'medium' },
      profiles: {
        generations: {
          profiles: [{ aspect_ratio: '1:1', resolution: '1K' }],
          default: { aspect_ratio: '1:1', resolution: '1K' },
        },
        edits: {
          profiles: [
            { aspect_ratio: '1:1', resolution: '1K' },
            { aspect_ratio: '16:9', resolution: '2K' },
          ],
          default: { aspect_ratio: '16:9', resolution: '2K' },
        },
      },
    },
  });
  const form = createMediaFormController({ modality: 'image', models: [model] });
  form.setPrompt('keep subject on transparent background');
  form.addReference({ kind: 'image', file: new Uint8Array([1, 2, 3]), name: 'ref.png', mimeType: 'image/png' });
  form.setField('aspect_ratio', '16:9');
  form.setField('resolution', '2K');
  form.setField('quality', 'high');

  const submitReq = form.buildSubmitRequest([]);
  assert.deepEqual((submitReq.parameters as Record<string, unknown>)?.output, {
    aspect_ratio: '16:9',
    resolution: '2K',
  });

  const estReq = form.buildEstimateRequest();
  assert.deepEqual(estReq, {
    model: 'gpt-image-2',
    operation: 'edits',
    resolution: '2K',
    ratio: '16:9',
    inputImages: 1,
    quality: 'high',
  });
});

test('Server BFF backgroundDelivery persists paid outputs even if browser closes immediately, deduplicates concurrent polls, and supports POST /recover', async t => {
  let pollCount = 0;
  let deliverCount = 0;
  let shouldFailFirstDelivery = false;

  const amrClient = createMediaClient({
    baseUrl: 'https://amr-bg-test.example',
    auth: 'tok_bg',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/images/generations' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ task_id: 'mit_bg_1', model: 'seedream-5.5', status: 'queued' }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/images/tasks/mit_bg_1' && init?.method === 'GET') {
        pollCount += 1;
        if (pollCount < 2) {
          return new Response(
            JSON.stringify({ task_id: 'mit_bg_1', model: 'seedream-5.5', status: 'running' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            task_id: 'mit_bg_1',
            model: 'seedream-5.5',
            status: 'succeeded',
            assets: [{ asset_id: 'ma_bg_out', mime_type: 'image/png', url: 'https://cdn-bg.example/out.png' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/images/tasks/mit_recover_1' && init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            task_id: 'mit_recover_1',
            model: 'seedream-5.5',
            status: 'succeeded',
            assets: [{ asset_id: 'ma_rec_out', mime_type: 'image/png', url: 'https://cdn-bg.example/rec.png' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const handler = createMediaServerHandler({
    client: amrClient,
    livePublicCatalog: false,
    backgroundDelivery: { pollIntervalMs: 50, timeoutMs: 5000 },
    resolveRequestContext: () => ({ userId: 'u_bg', scopeKey: 'ws:bg' }),
    onTaskSucceeded: async (_ctx, snap) => {
      deliverCount += 1;
      await new Promise(r => setTimeout(r, 25));
      if (shouldFailFirstDelivery && snap.taskId === 'mit_recover_1') {
        shouldFailFirstDelivery = false;
        throw new Error('Asset DB temporarily unavailable');
      }
      return { savedTaskId: snap.taskId, saveSeq: deliverCount };
    },
  });

  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => {
    handler.close();
    srv.close();
  });

  const fe = createMediaFrontendClient({ endpoint: `${srv.url}/api/media` });

  // 1. Submit and NEVER poll from browser (simulates user closing tab right after submit)
  const submitted = await fe.submitTask({
    modality: 'image',
    model: 'seedream-5.5',
    prompt: 'background delivery verification',
  });
  assert.equal(submitted.taskId, 'mit_bg_1');

  for (let i = 0; i < 40 && deliverCount === 0; i += 1) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(deliverCount, 1, 'backgroundDelivery persisted paid output without any browser poll');

  // 2. Two concurrent browser tabs polling the completed task must NOT trigger duplicate onTaskSucceeded writes
  const [tabA, tabB] = await Promise.all([
    fe.getTask('image', 'mit_bg_1'),
    fe.getTask('image', 'mit_bg_1'),
  ]);
  assert.equal(tabA.status, 'succeeded');
  assert.equal(tabB.status, 'succeeded');
  assert.deepEqual(tabA.delivered, { savedTaskId: 'mit_bg_1', saveSeq: 1 });
  assert.deepEqual(tabB.delivered, { savedTaskId: 'mit_bg_1', saveSeq: 1 });
  assert.equal(deliverCount, 1, 'idempotent delivery cache prevented duplicate writes');

  // 3. Explicit POST /recover retries failed delivery cleanly via controller.recoverDelivery()
  shouldFailFirstDelivery = true;
  const controller = createMediaTaskController({ client: fe, pollIntervalMs: 50, storage: false });
  const firstAttempt = await controller.resume({ modality: 'image', taskId: 'mit_recover_1', model: 'seedream-5.5' });
  assert.equal(firstAttempt?.error?.category, 'delivery_failed');
  assert.equal(controller.getState().uiAction, 'recover_delivery');

  const recovered = await controller.recoverDelivery('mit_recover_1');
  assert.equal(recovered?.status, 'succeeded');
  assert.equal(recovered?.error, undefined);
  assert.deepEqual(recovered?.delivered, { savedTaskId: 'mit_recover_1', saveSeq: 3 });
  assert.equal(controller.getState().phase, 'succeeded');
});

test('Server BFF DELETE /tasks/:modality/:taskId cancels upstream image task, stops background watcher, and honors host cancel hook', async t => {
  let upstreamImageCancelled = false;
  let videoHookCalled = false;

  const amrClient = createMediaClient({
    baseUrl: 'https://amr-cancel-test.example',
    auth: 'tok_cancel',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/images/generations' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ task_id: 'mit_cancel_1', model: 'seedream-5.5', status: 'running' }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/images/tasks/mit_cancel_1' && init?.method === 'DELETE') {
        upstreamImageCancelled = true;
        return new Response(
          JSON.stringify({ task_id: 'mit_cancel_1', status: 'cancelled' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/images/tasks/mit_cancel_1' && init?.method === 'GET') {
        return new Response(
          JSON.stringify({ task_id: 'mit_cancel_1', model: 'seedream-5.5', status: 'running' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const handler = createMediaServerHandler({
    client: amrClient,
    livePublicCatalog: false,
    backgroundDelivery: { pollIntervalMs: 50, timeoutMs: 5000 },
    resolveRequestContext: () => ({ userId: 'u_cancel', scopeKey: 'ws:cancel' }),
    onTaskSucceeded: () => ({ ok: true }),
    onTaskCancelled: (_ctx, target) => {
      if (target.modality === 'video') {
        videoHookCalled = true;
        return false;
      }
    },
  });

  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => {
    handler.close();
    srv.close();
  });

  const fe = createMediaFrontendClient({ endpoint: `${srv.url}/api/media` });
  const memoryStore = new Map<string, string>();
  const storage = {
    getItem: (k: string) => memoryStore.get(k) ?? null,
    setItem: (k: string, v: string) => { memoryStore.set(k, v); },
    removeItem: (k: string) => { memoryStore.delete(k); },
  };
  const controller = createMediaTaskController({ client: fe, pollIntervalMs: 80, storage });

  const runPromise = controller.submit({
    request: { modality: 'image', model: 'seedream-5.5', prompt: 'cancel me' },
  });
  for (let i = 0; i < 30 && !controller.getState().task?.taskId; i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(controller.getState().task?.taskId, 'mit_cancel_1');

  const cancelResults = await controller.cancel({ remote: true });
  await runPromise;

  assert.equal(upstreamImageCancelled, true, 'DELETE /tasks/image/:id forwarded upstream cancel');
  assert.equal(cancelResults?.length, 1);
  assert.equal(cancelResults?.[0]?.remoteCancelled, true);
  assert.equal(controller.getState().phase, 'cancelled');
  assert.equal(memoryStore.size, 0, 'remote cancel cleared persisted task storage');

  // Non-image modality calls onTaskCancelled cleanly without error
  const videoCancel = await fe.cancelTask('video', 'vid_cancel_1');
  assert.equal(videoHookCalled, true);
  assert.equal(videoCancel.status, 'cancelled');
  assert.equal(videoCancel.remoteCancelled, false);
});

test('Browser task controller supports concurrent multi-task queue and multi-task page-refresh restore', async () => {
  let submitSeq = 0;
  const pollsByTask = new Map<string, number>();

  const mockClient: MediaFrontendClient = {
    endpoint: '/api/media',
    async listModels() { return { models: [], status: 'ok' }; },
    async listVoices() { return { voices: [] }; },
    async estimate() { return { credits: 10, exact: true, isEstimate: false }; },
    async uploadFile() { return { assetId: 'ma_1', mimeType: 'image/png', bytes: 4 }; },
    async submitTask(req) {
      submitSeq += 1;
      return {
        taskId: `mit_multi_${submitSeq}`,
        modality: req.modality,
        model: req.model,
        status: 'running',
        outputs: [],
      };
    },
    async getTask(modality, taskId) {
      const n = (pollsByTask.get(taskId) ?? 0) + 1;
      pollsByTask.set(taskId, n);
      if (n >= 2) {
        return {
          taskId,
          modality,
          model: 'seedream-5.5',
          status: 'succeeded',
          outputs: [{ index: 0, kind: 'image', contentUrl: `/api/media/tasks/image/${taskId}/content?index=0` }],
        };
      }
      return { taskId, modality, model: 'seedream-5.5', status: 'running', outputs: [] };
    },
    async cancelTask(modality, taskId) {
      return { taskId, modality, status: 'cancelled', remoteCancelled: true };
    },
    async recoverDelivery(modality, taskId) {
      return { taskId, modality, model: 'seedream-5.5', status: 'succeeded', outputs: [] };
    },
    resolveContentUrl: u => u,
  };

  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };

  // 1. Submit Task 1, then while Task 1 is still polling submit Task 2 -> BOTH complete concurrently!
  const ctrlA = createMediaTaskController({ client: mockClient, pollIntervalMs: 60, storage });
  const p1 = ctrlA.submit({ request: { modality: 'image', model: 'seedream-5.5', prompt: 'first' } });
  for (let i = 0; i < 20 && ctrlA.getState().tasks[0]?.taskId !== 'mit_multi_1'; i += 1) {
    await new Promise(r => setTimeout(r, 10));
  }
  const p2 = ctrlA.submit({ request: { modality: 'image', model: 'seedream-5.5', prompt: 'second' } });
  for (let i = 0; i < 20 && ctrlA.getState().tasks.length < 2; i += 1) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(ctrlA.getState().tasks.length, 2);
  assert.equal(ctrlA.getState().activeTaskCount, 2, 'both tasks remain active concurrently');

  // Simulate browser refresh BEFORE either completes: local unmount cancel() keeps both in storage!
  ctrlA.cancel();
  await Promise.all([p1, p2]);
  assert.ok(store.size > 0, 'local cancel preserved persisted multi-task state');

  // Restore on fresh controller -> BOTH concurrent tasks resume and succeed!
  const ctrlB = createMediaTaskController({ client: mockClient, pollIntervalMs: 50, storage });
  await ctrlB.restore();
  assert.equal(ctrlB.getState().tasks.length, 2);
  assert.equal(ctrlB.getState().tasks.every(e => e.phase === 'succeeded'), true);
  assert.equal(ctrlB.getState().activeTaskCount, 0);
  assert.equal(store.size, 0, 'storage cleared once all concurrent tasks finished');

  ctrlB.dismissTask('mit_multi_1');
  assert.equal(ctrlB.getState().tasks.length, 1);
  assert.equal(ctrlB.getState().tasks[0]?.taskId, 'mit_multi_2');
});

test('Server BFF /content caches artifact targets per tenant and auto-refreshes once on expired 403 signed URL', async t => {
  let getTaskCalls = 0;
  let signedUrlVersion = 1;

  const amrClient = createMediaClient({
    baseUrl: 'https://amr-cache-test.example',
    auth: 'tok_cache',
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/images/tasks/mit_cached_1') {
        getTaskCalls += 1;
        return new Response(
          JSON.stringify({
            task_id: 'mit_cached_1',
            model: 'seedream-5.5',
            status: 'succeeded',
            assets: [{ asset_id: 'ma_c1', mime_type: 'image/png', url: `https://cdn-cache.example/img-v${signedUrlVersion}.png` }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.href === 'https://cdn-cache.example/img-v1.png') {
        if (signedUrlVersion > 1) {
          return new Response('Expired signed URL', { status: 403 });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '4' },
        });
      }
      if (url.href === 'https://cdn-cache.example/img-v2.png') {
        return new Response(new Uint8Array([9, 8, 7, 6]), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '4' },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });

  const handler = createMediaServerHandler({
    client: amrClient,
    livePublicCatalog: false,
    artifactCacheTtlMs: 60_000,
    resolveRequestContext: req => ({
      scopeKey: req.headers.get('x-tenant') ?? 't1',
    }),
  });

  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => {
    handler.close();
    srv.close();
  });

  // First fetch populates tenant t1 cache (1 getTask call)
  const r1 = await fetch(`${srv.url}/api/media/tasks/image/mit_cached_1/content?index=0`, {
    headers: { 'x-tenant': 't1' },
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(new Uint8Array(await r1.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  assert.equal(getTaskCalls, 1);

  // Second fetch for same tenant hits cache (ZERO extra getTask calls!)
  const r2 = await fetch(`${srv.url}/api/media/tasks/image/mit_cached_1/content?index=0`, {
    headers: { 'x-tenant': 't1' },
  });
  assert.equal(r2.status, 200);
  assert.deepEqual(new Uint8Array(await r2.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  assert.equal(getTaskCalls, 1, 'cached /content avoided redundant upstream getTask()');

  // Different tenant t2 does NOT read t1 cache
  const r3 = await fetch(`${srv.url}/api/media/tasks/image/mit_cached_1/content?index=0`, {
    headers: { 'x-tenant': 't2' },
  });
  assert.equal(r3.status, 200);
  await r3.arrayBuffer();
  assert.equal(getTaskCalls, 2, 'artifact cache is strictly isolated per tenant');

  // Simulate v1 signed URL expiring (403) -> handler automatically evicts cache, re-fetches v2, and streams 200!
  signedUrlVersion = 2;
  const r4 = await fetch(`${srv.url}/api/media/tasks/image/mit_cached_1/content?index=0`, {
    headers: { 'x-tenant': 't1' },
  });
  assert.equal(r4.status, 200);
  assert.deepEqual(new Uint8Array(await r4.arrayBuffer()), new Uint8Array([9, 8, 7, 6]));
  assert.equal(getTaskCalls, 3, 'expired cached URL auto-refreshed exactly once');
});

test('Server BFF onTaskSucceeded receives server-only helpers.openOutputStream without a second getTask RTT and never leaks signed URLs to browser JSON', async t => {
  let getTaskCount = 0;
  let capturedBytes: Uint8Array | null = null;
  let capturedSourceUrl = '';

  const amrClient = createMediaClient({
    baseUrl: 'https://amr-helpers-test.example',
    auth: 'tok_helpers',
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/images/tasks/mit_helper_1') {
        getTaskCount += 1;
        return new Response(
          JSON.stringify({
            task_id: 'mit_helper_1',
            model: 'seedream-5.5',
            status: 'succeeded',
            assets: [
              {
                asset_id: 'ma_h1',
                mime_type: 'image/png',
                url: 'https://signed-cdn.example/secret-out.png?X-Amz-Signature=supersecret',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.origin === 'https://signed-cdn.example') {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '4' },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });

  const handler = createMediaServerHandler({
    client: amrClient,
    livePublicCatalog: false,
    onTaskSucceeded: async (_ctx, snap, _req, helpers) => {
      assert.equal(helpers.sources.length, 1);
      capturedSourceUrl = helpers.sources[0]!.url;
      assert.equal(helpers.sources[0]!.authenticated, false);
      const stream = await helpers.openOutputStream(0);
      try {
        capturedBytes = new Uint8Array(await new Response(stream.body).arrayBuffer());
      } finally {
        stream.cleanup();
      }
      return { saved: true, bytes: capturedBytes.byteLength, taskId: snap.taskId };
    },
  });

  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => {
    handler.close();
    srv.close();
  });

  const res = await fetch(`${srv.url}/api/media/tasks/image/mit_helper_1`);
  assert.equal(res.status, 200);
  const rawBody = await res.text();
  const body = JSON.parse(rawBody) as { status: string; delivered: { saved: boolean; bytes: number }; outputs: Array<{ contentUrl: string }> };

  assert.equal(body.status, 'succeeded');
  assert.equal(getTaskCount, 1, 'onTaskSucceeded streamed artifact bytes with strictly 1 getTask RTT');
  assert.deepEqual(capturedBytes, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  assert.match(capturedSourceUrl, /signed-cdn\.example/);
  assert.deepEqual(body.delivered, { saved: true, bytes: 4, taskId: 'mit_helper_1' });
  assert.equal(rawBody.includes('signed-cdn.example'), false, 'signed upstream URL must never leak into browser JSON');
  assert.equal(rawBody.includes('X-Amz-Signature'), false, 'signed query token must never leak into browser JSON');
  assert.equal(body.outputs[0]?.contentUrl, '/api/media/tasks/image/mit_helper_1/content?index=0');
});

test('Peer review regressions: cancelled status maps to cancelled, POST /recover respects deliveryInFlight single-flight lock, and no-arg recoverDelivery picks failed entry in multi-task queue', async t => {
  let deliverCalls = 0;
  let inflightGetTaskCount = 0;
  let releaseSlowDelivery: (() => void) | null = null;
  const slowDeliveryStarted = new Promise<void>(resolve => {
    releaseSlowDelivery = resolve;
  });
  let markRecoverFetched: (() => void) | null = null;
  const recoverFetched = new Promise<void>(resolve => {
    markRecoverFetched = resolve;
  });
  let resolveDeliveryGate!: () => void;
  const deliveryGate = new Promise<void>(resolve => {
    resolveDeliveryGate = resolve;
  });
  let recoveredTaskId = '';

  const amrClient = createMediaClient({
    baseUrl: 'https://amr-review-test.example',
    auth: 'tok_rev',
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/media/images/tasks/mit_cancelled_remote') {
        return new Response(
          JSON.stringify({ task_id: 'mit_cancelled_remote', model: 'seedream-5.5', status: 'canceled' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/media/images/tasks/mit_inflight_1') {
        inflightGetTaskCount += 1;
        if (inflightGetTaskCount === 2) {
          markRecoverFetched?.();
        }
        return new Response(
          JSON.stringify({
            task_id: 'mit_inflight_1',
            model: 'seedream-5.5',
            status: 'succeeded',
            assets: [{ asset_id: 'ma_in1', mime_type: 'image/png', url: 'https://cdn-rev.example/1.png' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const handler = createMediaServerHandler({
    client: amrClient,
    livePublicCatalog: false,
    onTaskSucceeded: async (_ctx, snap) => {
      deliverCalls += 1;
      releaseSlowDelivery?.();
      await deliveryGate;
      return { savedTaskId: snap.taskId, calls: deliverCalls };
    },
  });

  const srv = await startNodeServer(toNodeMediaHandler(handler));
  t.after(() => {
    handler.close();
    srv.close();
  });

  const fe = createMediaFrontendClient({ endpoint: `${srv.url}/api/media` });

  // 1. P1: Remote 'canceled' maps cleanly to status 'cancelled' (and task-controller phase 'cancelled' without error)
  const cancelledSnap = await fe.getTask('image', 'mit_cancelled_remote');
  assert.equal(cancelledSnap.status, 'cancelled');
  assert.equal(cancelledSnap.error, undefined);
  const cancelCtrl = createMediaTaskController({ client: fe, pollIntervalMs: 50, storage: false });
  const resumedCancelled = await cancelCtrl.resume({ modality: 'image', taskId: 'mit_cancelled_remote', model: 'seedream-5.5' });
  assert.equal(resumedCancelled?.status, 'cancelled');
  assert.equal(cancelCtrl.getState().phase, 'cancelled');
  assert.equal(cancelCtrl.getState().error, null);

  // 2. P2: Concurrent GET + POST /recover (force: true) shares in-flight single-flight lock (strictly 1 onTaskSucceeded)
  const getPromise = fe.getTask('image', 'mit_inflight_1');
  await slowDeliveryStarted;
  const forceRecoverPromise = fe.recoverDelivery('image', 'mit_inflight_1');
  await recoverFetched;
  await new Promise(r => setTimeout(r, 20)); // allow POST /recover handler to await deliveryInFlight
  resolveDeliveryGate();
  const [snapA, snapB] = await Promise.all([getPromise, forceRecoverPromise]);
  assert.equal(deliverCalls, 1, 'force: true POST /recover must NOT race with an in-flight onTaskSucceeded');
  assert.deepEqual(snapA.delivered, { savedTaskId: 'mit_inflight_1', calls: 1 });
  assert.deepEqual(snapB.delivered, { savedTaskId: 'mit_inflight_1', calls: 1 });

  // 3. P2: Multi-task no-arg recoverDelivery() picks the delivery_failed Task 1 even when Task 2 is primary
  let seq = 0;
  const multiClient: MediaFrontendClient = {
    endpoint: '/api/media',
    async listModels() { return { models: [], status: 'ok' }; },
    async listVoices() { return { voices: [] }; },
    async estimate() { return { credits: 10, exact: true, isEstimate: false }; },
    async uploadFile() { return { assetId: 'ma_1', mimeType: 'image/png', bytes: 4 }; },
    async submitTask(req) {
      seq += 1;
      return { taskId: `mit_sel_${seq}`, modality: req.modality, model: req.model, status: 'running', outputs: [] };
    },
    async getTask(modality, taskId) {
      if (taskId === 'mit_sel_1') {
        return {
          taskId,
          modality,
          model: 'seedream-5.5',
          status: 'succeeded',
          outputs: [{ index: 0, kind: 'image', contentUrl: '/api/media/tasks/image/mit_sel_1/content?index=0' }],
          error: {
            code: 'delivery_failed',
            category: 'delivery_failed',
            uiAction: 'recover_delivery',
            message: 'Asset DB temporarily down',
            retryable: true,
            taskId,
          },
        };
      }
      return { taskId, modality, model: 'seedream-5.5', status: 'running', outputs: [] };
    },
    async cancelTask(modality, taskId) {
      return { taskId, modality, status: 'cancelled', remoteCancelled: true };
    },
    async recoverDelivery(modality, taskId) {
      recoveredTaskId = taskId;
      return {
        taskId,
        modality,
        model: 'seedream-5.5',
        status: 'succeeded',
        outputs: [{ index: 0, kind: 'image', contentUrl: `/api/media/tasks/image/${taskId}/content?index=0` }],
        delivered: { recovered: true },
      };
    },
    resolveContentUrl: u => u,
  };

  const multiCtrl = createMediaTaskController({ client: multiClient, pollIntervalMs: 60, storage: false });
  t.after(() => multiCtrl.cancel());
  await multiCtrl.submit({ request: { modality: 'image', model: 'seedream-5.5', prompt: 'task 1 fails delivery' } });
  const p2 = multiCtrl.submit({ request: { modality: 'image', model: 'seedream-5.5', prompt: 'task 2 still running' } });
  for (let i = 0; i < 30 && multiCtrl.getState().task?.taskId !== 'mit_sel_2'; i += 1) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(multiCtrl.getState().task?.taskId, 'mit_sel_2', 'Task 2 is now primary');

  const recovered = await multiCtrl.recoverDelivery();
  assert.equal(recoveredTaskId, 'mit_sel_1', 'no-arg recoverDelivery() must select the delivery_failed Task 1, not running primary Task 2');
  assert.equal(recovered?.status, 'succeeded');
  assert.equal(multiCtrl.getState().tasks.find(e => e.taskId === 'mit_sel_1')?.phase, 'succeeded');

  multiCtrl.cancel();
  await p2;
});

test('Form controller preserves custom voice IDs, syncs setField("voice"), locks video ratio on first_frame, and forwards full estimate fields via /server', async () => {
  // 1. G1 & G2: Custom voice ID preserved when allowCustom is true + setField('voice', v) <-> setVoice(v) synced
  const eleven = describeKnownModel('elevenlabs-v3')!;
  const speechCtrl = createMediaFormController({
    modality: 'audio',
    models: [eleven],
    initialModel: 'elevenlabs-v3',
    initialPrompt: 'Hello world',
  });
  speechCtrl.setVoice('custom_cloned_voice_99');
  assert.equal(speechCtrl.getState().voice, 'custom_cloned_voice_99');
  assert.equal(speechCtrl.getState().values.voice, 'custom_cloned_voice_99');
  speechCtrl.setField('voice', 'another_custom_voice_42');
  assert.equal(speechCtrl.getState().voice, 'another_custom_voice_42');
  assert.equal(speechCtrl.getState().values.voice, 'another_custom_voice_42');
  const speechReq = speechCtrl.buildSubmitRequest([]);
  assert.equal(speechReq.voice, 'another_custom_voice_42');
  assert.equal(speechReq.parameters?.voice, undefined, 'voice must stay top-level, not duplicated inside parameters');

  // 2. G3: Video model with firstFrameFollowsInputRatio hides/omits ratio when first_frame is attached
  const wan = describeKnownModel('wan-2.7')!;
  assert.equal(wan.video?.firstFrameFollowsInputRatio, true);
  const videoCtrl = createMediaFormController({
    modality: 'video',
    models: [wan],
    initialModel: 'wan-2.7',
    initialPrompt: 'A bird taking flight',
  });
  assert.equal(videoCtrl.getState().inputImageRatioLocked, false);
  assert.ok(videoCtrl.getState().fields.some(f => f.key === 'ratio'));
  videoCtrl.addReference({ kind: 'image', role: 'first_frame', assetId: 'ma_first_1' });
  assert.equal(videoCtrl.getState().inputImageRatioLocked, true);
  assert.equal(videoCtrl.getState().fields.some(f => f.key === 'ratio'), false, 'ratio field hidden while locked to first_frame');
  assert.equal(videoCtrl.getState().values.ratio, undefined);
  assert.equal(videoCtrl.getState().validation.ok, true);
  const videoReq = videoCtrl.buildSubmitRequest();
  assert.equal(videoReq.parameters?.ratio, undefined, 'ratio omitted when first_frame locks input ratio');

  // 3. G5: buildEstimateRequest preserves size/operation/taskOperation & /server handleEstimate forwards them
  const seedream = describeKnownModel('seedream-5.5')!;
  const imgCtrl = createMediaFormController({
    modality: 'image',
    models: [seedream],
    initialModel: 'seedream-5.5',
    initialPrompt: 'Edit this photo',
  });
  imgCtrl.addReference({ kind: 'image', assetId: 'ma_img_1' });
  const imgEst = imgCtrl.buildEstimateRequest();
  assert.equal(imgEst?.operation, 'edits');
  assert.equal(imgEst?.inputImages, 1);

  let capturedEstimateBody: Record<string, unknown> | undefined;
  const mockClient = createMediaClient({
    baseUrl: 'https://amr.example.test',
    auth: 'tok_est',
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/pricing/estimate')) {
        capturedEstimateBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ credits: 320, exact: true, is_estimate: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    },
  });
  const handler = createMediaServerHandler({ client: mockClient, basePath: '/api/media' });
  const estRes = await handler(
    new Request('https://site.test/api/media/estimate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'seedream-5.5',
        operation: 'edits',
        taskOperation: 'image_to_model',
        mode: 'exact',
        size: '2048x2048',
        resolution: '2K',
        ratio: '1:1',
        audio: 'on',
        webSearch: true,
        highThinking: false,
      }),
    }),
  );
  assert.equal(estRes.status, 200);
  assert.equal(capturedEstimateBody?.operation, 'edits');
  assert.equal(capturedEstimateBody?.task_operation, 'image_to_model');
  assert.equal(capturedEstimateBody?.mode, 'exact');
  assert.equal(capturedEstimateBody?.size, '2048x2048');
  assert.equal(capturedEstimateBody?.resolution, '2K');
  assert.equal(capturedEstimateBody?.audio, 'on');
  assert.equal(capturedEstimateBody?.web_search, true);
  assert.equal(capturedEstimateBody?.high_thinking, false);

  // 4. Audio estimate guard: avoid firing unpriceable AMR 500 requests before speech text or music duration is set
  const speechEstCtrl = createMediaFormController({
    modality: 'audio',
    models: [describeKnownModel('byteplus-tts-2')!],
    initialModel: 'byteplus-tts-2',
    initialPrompt: '',
  });
  assert.equal(speechEstCtrl.buildEstimateRequest(), null, 'empty speech prompt skips estimate');
  speechEstCtrl.setPrompt('你好世界');
  assert.deepEqual(speechEstCtrl.buildEstimateRequest(), { model: 'byteplus-tts-2', inputCharacters: 4 });

  const musicEstCtrl = createMediaFormController({
    modality: 'audio',
    models: [describeKnownModel('elevenlabs-music-v2')!],
    initialModel: 'elevenlabs-music-v2',
    initialPrompt: 'upbeat synthwave',
  });
  musicEstCtrl.setField('duration', undefined);
  assert.equal(musicEstCtrl.buildEstimateRequest(), null, 'music without duration skips estimate');
  musicEstCtrl.setField('music_length_ms', 15000);
  assert.deepEqual(musicEstCtrl.buildEstimateRequest(), { model: 'elevenlabs-music-v2', audioDurationMillis: 15000 });
});
