import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMediaClient,
  createMemoryStagingStore,
  deliverRemoteOutput,
  extractRemoteTaskOutput,
  isMediaSdkError,
  recoverDelivery,
  type DeliveryRecord,
  type DeliverySink,
  type MediaProgressEvent,
} from '../src/index.ts';
import { createMediaAgentTools } from '../src/agent-tools/index.ts';
import { createNodeHttpFetch, createNodeMediaClient } from '../src/node/index.ts';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1,
]);
const MP4_BYTES = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);
const MP3_BYTES = new Uint8Array([
  0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]);
const GLB_BYTES = new Uint8Array([
  0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 24, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]);

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch(err => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(String(err));
        }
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

test('Security guardrail: packages/media-sdk/package.json sets private: true and removes publishConfig', async () => {
  const pkg = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.private, true);
  assert.equal(Object.hasOwn(pkg, 'publishConfig'), false);
  const exportsMap = pkg.exports as Record<string, Record<string, string>>;
  assert.deepEqual(exportsMap['./agent-tools'], {
    types: './dist/agent-tools/index.d.ts',
    import: './dist/agent-tools.mjs',
    require: './dist/agent-tools.cjs',
    default: './dist/agent-tools.mjs',
  });
});

test('createNodeHttpFetch streams ReadableStream + Content-Length directly to req.write() with zero full-file buffering', async t => {
  // Server receives chunk 1 BEFORE the client stream even produces chunk 2 — impossible if body were buffered!
  const chunk1 = Buffer.concat([MP4_BYTES, Buffer.alloc(64 * 1024, 0xaa)]);
  const chunk2 = Buffer.alloc(64 * 1024, 0xbb);
  const totalBytes = chunk1.byteLength + chunk2.byteLength;

  let resolveServerReceivedChunk1!: () => void;
  const serverReceivedChunk1 = new Promise<void>(resolve => {
    resolveServerReceivedChunk1 = resolve;
  });

  let receivedTotal = 0;
  let receivedContentLength: string | undefined;
  const receivedChunks: Buffer[] = [];

  const storageServer = http.createServer((req, res) => {
    receivedContentLength = req.headers['content-length'];
    assert.equal(req.headers['transfer-encoding'], undefined, 'fixed Content-Length stream must not use chunked transfer-encoding');
    req.on('data', (d: Buffer) => {
      receivedChunks.push(Buffer.from(d));
      receivedTotal += d.byteLength;
      if (receivedTotal >= chunk1.byteLength) {
        resolveServerReceivedChunk1();
      }
    });
    req.on('end', () => {
      res.statusCode = 200;
      res.end();
    });
  });
  await new Promise<void>(resolve => storageServer.listen(0, '127.0.0.1', resolve));
  const storageAddr = storageServer.address() as { port: number };
  const storageUrl = `http://127.0.0.1:${storageAddr.port}`;
  t.after(() => new Promise<void>(resolve => storageServer.close(() => resolve())));

  const api = await startServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/media/uploads' && req.method === 'POST') {
      res.statusCode = 201;
      res.end(JSON.stringify({ asset_id: 'ma_node_stream', upload_url: `${storageUrl}/put`, upload_expires_in_seconds: 300 }));
      return;
    }
    if (req.url === '/api/v1/media/uploads/ma_node_stream/commit' && req.method === 'POST') {
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: 'node-stream-tok',
    allowPrivateUrls: true,
    fetcher: createNodeHttpFetch(),
  });

  let chunk2Emitted = false;
  const incrementalStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new Uint8Array(chunk1.buffer, chunk1.byteOffset, chunk1.byteLength));
      // Wait until the HTTP server ACTUALLY receives chunk1 on the wire before producing chunk2!
      await serverReceivedChunk1;
      chunk2Emitted = true;
      controller.enqueue(new Uint8Array(chunk2.buffer, chunk2.byteOffset, chunk2.byteLength));
      controller.close();
    },
  });

  const uploaded = await client.uploads.upload({
    stream: incrementalStream,
    byteLength: totalBytes,
    mimeType: 'video/mp4',
  });

  assert.equal(chunk2Emitted, true, 'chunk1 must arrive at server before chunk2 is produced (zero full-file buffering)');
  assert.equal(uploaded.assetId, 'ma_node_stream');
  assert.equal(uploaded.bytes, totalBytes);
  assert.equal(receivedContentLength, String(totalBytes));
  assert.deepEqual(Buffer.concat(receivedChunks), Buffer.concat([chunk1, chunk2]));
});

test('Durable Delivery: stages remote_succeeded before sink failure, preserves taskId/remoteOutput, recovers idempotently without re-generating, and enforces independent deliveryTimeoutMs', async t => {
  let imageSubmitCalls = 0;
  let videoSubmitCalls = 0;

  const cdn = await startServer((req, res) => {
    if (req.url === '/img-0.png') {
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from(PNG_BYTES));
      return;
    }
    if (req.url === '/clip.mp4') {
      res.setHeader('Content-Type', 'video/mp4');
      res.end(Buffer.from(MP4_BYTES));
      return;
    }
    if (req.url === '/last.png') {
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from(PNG_BYTES));
      return;
    }
    if (req.url === '/mesh.glb') {
      res.setHeader('Content-Type', 'model/gltf-binary');
      res.end(Buffer.from(GLB_BYTES));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/media/images/generations' && req.method === 'POST') {
      imageSubmitCalls += 1;
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'mit_dur_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_dur_1') {
      res.end(JSON.stringify({
        task_id: 'mit_dur_1',
        status: 'succeeded',
        model: 'gpt-image-2.6-flare',
        assets: [{ asset_id: 'ma_img_0', url: `${cdn.url}/img-0.png`, mime_type: 'image/png' }],
      }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks' && req.method === 'POST') {
      videoSubmitCalls += 1;
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'mvt_dur_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_dur_1') {
      res.end(JSON.stringify({
        task_id: 'mvt_dur_1',
        status: 'succeeded',
        model: 'wan-3.0',
        return_last_frame: true,
      }));
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_dur_1/content') {
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/clip.mp4`);
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/mvt_dur_1/last-frame') {
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/last.png`);
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/3d/tasks/m3d_dur_1') {
      res.end(JSON.stringify({
        task_id: 'm3d_dur_1',
        status: 'succeeded',
        model: 'tripo-3.0',
        artifacts: [{ name: 'mesh.glb', format: 'GLB', mime_type: 'model/gltf-binary' }],
      }));
      return;
    }
    if (req.url === '/api/v1/media/3d/tasks/m3d_dur_1/content?artifact=mesh.glb') {
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/mesh.glb`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'dur-tok',
    allowPrivateUrls: true,
    pollIntervalMs: 20,
  });

  // 1. Generate image once, extract output, fail sink on attempt 1, recover on attempt 2, idempotent cache on attempt 3
  const imgResult = await client.images.generate({ model: 'gpt-image-2.6-flare', prompt: 'Sword icon' });
  assert.equal(imageSubmitCalls, 1);

  const remoteOutput = extractRemoteTaskOutput(imgResult, { mediaApiBase: client.config.mediaApiBase });
  assert.equal(remoteOutput.taskId, 'mit_dur_1');
  assert.equal(remoteOutput.modality, 'image');
  assert.equal(remoteOutput.artifacts.length, 1);

  const stagingStore = createMemoryStagingStore<{ readonly key: string; readonly bytes: number }>();
  const observedStatesDuringDeliver: Array<DeliveryRecord<unknown>['state'] | undefined> = [];
  const phases: MediaProgressEvent['phase'][] = [];
  let sinkCalls = 0;

  const flakySink: DeliverySink<{ readonly key: string; readonly bytes: number }> = {
    async deliver(ctx) {
      sinkCalls += 1;
      // Verify stagingStore ALREADY recorded `remote_succeeded` BEFORE sink runs!
      observedStatesDuringDeliver.push(stagingStore.get(ctx.remoteOutput.taskId)?.state);
      if (sinkCalls === 1) {
        throw new Error('Shelf temporarily unavailable (502)');
      }
      const media = await ctx.downloadBytes();
      return { key: `shelf/${ctx.artifact.name}`, bytes: media.bytes.byteLength };
    },
  };

  let caughtDeliveryErr: unknown;
  try {
    await deliverRemoteOutput(client, remoteOutput, {
      sink: flakySink,
      stagingStore,
      onProgress: ev => {
        phases.push(ev.phase);
      },
    });
  } catch (err) {
    caughtDeliveryErr = err;
  }

  assert.ok(isMediaSdkError(caughtDeliveryErr), 'delivery failure must throw MediaSdkError');
  assert.equal(caughtDeliveryErr.source, 'delivery');
  assert.equal(caughtDeliveryErr.category, 'delivery_failed');
  assert.equal(caughtDeliveryErr.taskId, 'mit_dur_1');
  assert.equal(caughtDeliveryErr.remoteTerminal, true);
  assert.equal(caughtDeliveryErr.remoteOutput?.taskId, 'mit_dur_1');
  assert.equal(caughtDeliveryErr.deliveryRecord?.state, 'delivery_failed');
  assert.deepEqual(observedStatesDuringDeliver, ['remote_succeeded']);
  assert.ok(phases.includes('delivering'));
  assert.equal(stagingStore.get('mit_dur_1')?.state, 'delivery_failed');

  // Recover via taskId in stagingStore — NEVER calls POST /images/generations again!
  const recovered = await recoverDelivery(client, 'mit_dur_1', { sink: flakySink, stagingStore });
  assert.equal(recovered.status, 'delivered');
  assert.equal(recovered.taskId, 'mit_dur_1');
  assert.deepEqual(recovered.receipts, [{ key: 'shelf/ma_img_0', bytes: PNG_BYTES.byteLength }]);
  assert.equal(imageSubmitCalls, 1, 'recoverDelivery MUST NEVER re-submit paid remote generation');
  assert.equal(sinkCalls, 2);
  assert.equal(stagingStore.get('mit_dur_1')?.state, 'delivered');

  // Second recoverDelivery returns idempotently from stagingStore without calling sink again!
  const idempotent = await recoverDelivery(client, 'mit_dur_1', { sink: flakySink, stagingStore });
  assert.equal(idempotent.status, 'delivered');
  assert.equal(idempotent.fromCache, true);
  assert.deepEqual(idempotent.receipts, recovered.receipts);
  assert.equal(sinkCalls, 2, 'idempotent second recoverDelivery must not re-run sink');

  // 2. Cold recovery from remote state via `{ taskId, modality }` when NOT in stagingStore (video with /content + /last-frame AND 3D artifact)
  const coldStore = createMemoryStagingStore<{ readonly name: string; readonly bytes: number }>();
  const videoSink: DeliverySink<{ readonly name: string; readonly bytes: number }> = {
    async deliver(ctx) {
      const media = await ctx.downloadBytes();
      return { name: ctx.artifact.name, bytes: media.bytes.byteLength };
    },
  };
  const recoveredVideo = await recoverDelivery(
    client,
    { taskId: 'mvt_dur_1', modality: 'video', includeLastFrame: true },
    { sink: videoSink, stagingStore: coldStore },
  );
  assert.equal(videoSubmitCalls, 0, 'cold remote recovery must NEVER submit generation');
  assert.equal(recoveredVideo.receipts.length, 2);
  assert.deepEqual(recoveredVideo.receipts, [
    { name: 'video', bytes: MP4_BYTES.byteLength },
    { name: 'last-frame', bytes: PNG_BYTES.byteLength },
  ]);

  const recovered3d = await recoverDelivery(
    client,
    { taskId: 'm3d_dur_1', modality: '3d' },
    { sink: videoSink, stagingStore: coldStore },
  );
  assert.deepEqual(recovered3d.receipts, [{ name: 'mesh.glb', bytes: GLB_BYTES.byteLength }]);

  // 3. Independent deliveryTimeoutMs aborts a hung sink cleanly while preserving remoteTerminal & taskId
  const timeoutStore = createMemoryStagingStore<string>();
  const slowSink: DeliverySink<string> = {
    async deliver() {
      await new Promise(r => setTimeout(r, 400));
      return 'too-late';
    },
  };
  const t0 = Date.now();
  await assert.rejects(
    () =>
      deliverRemoteOutput(client, remoteOutput, {
        sink: slowSink,
        stagingStore: timeoutStore,
        deliveryTimeoutMs: 60,
      }),
    err =>
      isMediaSdkError(err)
      && err.code === 'delivery_timeout'
      && err.source === 'delivery'
      && err.category === 'delivery_failed'
      && err.remoteTerminal === true
      && err.taskId === 'mit_dur_1'
      && err.deliveryRecord?.state === 'delivery_failed',
  );
  assert.ok(Date.now() - t0 < 300, 'independent deliveryTimeoutMs must reject promptly');
  assert.equal(timeoutStore.get('mit_dur_1')?.state, 'delivery_failed');
});

test('/agent-tools: listModels distinguishes ok / filter_empty / no_entitlement, and generate + delivery_failed -> recoverDelivery never double-bills', async t => {
  let modelsMode: 'full' | 'empty' | 'forbidden' = 'full';
  let imageSubmits = 0;
  let audioSubmits = 0;

  const cdn = await startServer((req, res) => {
    if (req.url === '/hero.png') {
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from(PNG_BYTES));
      return;
    }
    if (req.url === '/voice.mp3') {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.end(Buffer.from(MP3_BYTES));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/media/models?include_audio=true') {
      if (modelsMode === 'forbidden') {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: 'tier_not_entitled', message: 'Upgrade plan for media access' }));
        return;
      }
      if (modelsMode === 'empty') {
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      res.end(JSON.stringify({
        models: [
          {
            model: 'gpt-image-2.6-flare',
            kind: 'image',
            description: 'High quality game art image generator',
            recommended_capabilities: ['transparent_background', 'text_rendering'],
            capabilities: {
              edits: true,
              max_input_images: 4,
              sizes: ['1024x1024'],
              parameters: {
                background: { type: 'enum', values: ['auto', 'transparent', 'opaque'], default: 'auto' },
              },
            },
          },
          {
            model: 'byteplus-tts-2',
            kind: 'audio_speech',
            description: 'Natural speech synthesis',
            capabilities: {},
          },
        ],
      }));
      return;
    }
    if (req.url === '/api/v1/media/images/generations' && req.method === 'POST') {
      imageSubmits += 1;
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'mit_agent_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/images/tasks/mit_agent_1') {
      res.end(JSON.stringify({
        task_id: 'mit_agent_1',
        status: 'succeeded',
        model: 'gpt-image-2.6-flare',
        assets: [{ asset_id: 'ma_ag_1', url: `${cdn.url}/hero.png`, mime_type: 'image/png' }],
      }));
      return;
    }
    if (req.url === '/api/v1/media/audio/speech' && req.method === 'POST') {
      audioSubmits += 1;
      res.statusCode = 202;
      res.end(JSON.stringify({ task_id: 'mat_agent_1', status: 'queued' }));
      return;
    }
    if (req.url === '/api/v1/media/audio/tasks/mat_agent_1') {
      res.end(JSON.stringify({
        task_id: 'mat_agent_1',
        status: 'succeeded',
        model: 'byteplus-tts-2',
        assets: [{ asset_id: 'ma_sp_1', url: `${cdn.url}/voice.mp3`, mime_type: 'audio/mpeg' }],
        result: { words: [{ word: 'Ready', start: 0, end: 0.3 }] },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createMediaClient({
    baseUrl: api.url,
    auth: 'agent-tok',
    allowPrivateUrls: true,
    pollIntervalMs: 20,
  });

  const stagingStore = createMemoryStagingStore<{ readonly savedAs: string; readonly bytes: number }>();
  const tools = createMediaAgentTools(client, { stagingStore });

  // 1. listModels -> 'ok' with filters & compact parameter summary
  const okList = await tools.listModels({
    modality: 'image',
    supportsReferenceImages: true,
    supportsTransparentBackground: true,
  });
  assert.equal(okList.status, 'ok');
  assert.equal(okList.models.length, 1);
  assert.equal(okList.models[0].model, 'gpt-image-2.6-flare');
  assert.equal(okList.models[0].modality, 'image');
  assert.ok(okList.models[0].operations.includes('edits'));
  assert.ok(okList.models[0].parameters && okList.models[0].parameters.fields.length > 0);
  assert.equal(okList.totalEntitledCount, 2);

  // 2. listModels -> 'filter_empty' when entitled models exist but filter matches 0
  const filterEmpty = await tools.listModels({ modality: '3d', operation: 'rig' });
  assert.equal(filterEmpty.status, 'filter_empty');
  assert.equal(filterEmpty.totalEntitledCount, 2);
  assert.deepEqual(filterEmpty.availableModalities, ['audio', 'image']);
  assert.deepEqual(filterEmpty.appliedFilters, { modality: '3d', operation: 'rig' });
  assert.ok(filterEmpty.hint.includes('2 entitled model'));

  // 3. listModels -> 'no_entitlement' when catalog has 0 models
  modelsMode = 'empty';
  const noEntEmpty = await tools.listModels();
  assert.equal(noEntEmpty.status, 'no_entitlement');
  assert.equal(noEntEmpty.errorCategory, 'auth_or_billing');
  assert.equal(noEntEmpty.errorCode, 'no_entitled_models');

  // 4. listModels -> 'no_entitlement' when API returns 403 tier_not_entitled
  modelsMode = 'forbidden';
  const noEntForbidden = await tools.listModels({ modality: 'image' });
  assert.equal(noEntForbidden.status, 'no_entitlement');
  assert.equal(noEntForbidden.errorCategory, 'auth_or_billing');
  assert.equal(noEntForbidden.errorCode, 'tier_not_entitled');
  assert.equal(noEntForbidden.httpStatus, 403);

  // 5. generate WITHOUT sink -> returns remote_succeeded + stages record
  const audioGen = await tools.generate({
    modality: 'audio',
    operation: 'speech',
    model: 'byteplus-tts-2',
    voice: 'en_female_1',
    text: 'Ready',
  });
  assert.equal(audioGen.status, 'remote_succeeded');
  assert.equal(audioGen.taskId, 'mat_agent_1');
  assert.deepEqual(audioGen.remoteOutput.metadata, { words: [{ word: 'Ready', start: 0, end: 0.3 }] });
  assert.equal(audioSubmits, 1);

  // 6. generate WITH flaky sink -> returns structured delivery_failed (recoverable: true, taskId preserved) -> recoverDelivery succeeds with ZERO re-generation!
  let agentSinkCalls = 0;
  const agentSink: DeliverySink<{ readonly savedAs: string; readonly bytes: number }> = {
    async deliver(ctx) {
      agentSinkCalls += 1;
      if (agentSinkCalls === 1) {
        throw new Error('Disk write failed ENOSPC');
      }
      const media = await ctx.downloadBytes();
      return { savedAs: `assets/${ctx.artifact.name}.png`, bytes: media.bytes.byteLength };
    },
  };

  const genAttempt = await tools.generate({
    modality: 'image',
    model: 'gpt-image-2.6-flare',
    prompt: 'Shield emblem',
    sink: agentSink,
  });
  assert.equal(genAttempt.status, 'delivery_failed');
  assert.equal(genAttempt.recoverable, true);
  assert.equal(genAttempt.taskId, 'mit_agent_1');
  assert.equal(genAttempt.remoteOutput?.taskId, 'mit_agent_1');
  assert.equal(genAttempt.deliveryRecord?.state, 'delivery_failed');
  assert.equal(genAttempt.error.category, 'delivery_failed');
  assert.equal(imageSubmits, 1);

  const recovered = await tools.recoverDelivery({ taskId: genAttempt.taskId, sink: agentSink });
  assert.equal(recovered.status, 'delivered');
  assert.equal(recovered.taskId, 'mit_agent_1');
  assert.deepEqual(recovered.receipts, [{ savedAs: 'assets/ma_ag_1.png', bytes: PNG_BYTES.byteLength }]);
  assert.equal(imageSubmits, 1, 'recoverDelivery MUST NEVER re-submit generation');
  assert.equal(agentSinkCalls, 2);

  // Idempotent repeat recoverDelivery returns cached receipt without invoking sink again
  const recoveredAgain = await tools.recoverDelivery({ taskId: genAttempt.taskId, sink: agentSink });
  assert.equal(recoveredAgain.status, 'delivered');
  assert.equal(recoveredAgain.fromCache, true);
  assert.equal(agentSinkCalls, 2);
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('Round-2 P1-1 & P2: 3D content_path avoids duplicate /api/v1/media, expired signed URLs refresh on recovery, retryable:false & toJSON redaction & staging errors preserved', async () => {
  const seenUrls: string[] = [];
  let imageTaskPollCalls = 0;

  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seenUrls.push(url);

    if (url === 'https://amr-api.open-design.ai/api/v1/media/3d/tasks/m3d_real_1/content?artifact=mesh.glb') {
      return new Response(new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]), {
        status: 200,
        headers: { 'content-type': 'model/gltf-binary' },
      });
    }
    if (url === 'https://amr-api.open-design.ai/api/v1/media/images/tasks/mit_refresh_1') {
      imageTaskPollCalls += 1;
      return jsonResponse({
        task_id: 'mit_refresh_1',
        status: 'succeeded',
        assets: [
          {
            asset_id: 'ma_fresh_1',
            url: 'https://cdn.open-design.ai/fresh.png?X-Amz-Signature=supersecret999',
            mime_type: 'image/png',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      });
    }
    if (url === 'https://cdn.open-design.ai/fresh.png?X-Amz-Signature=supersecret999') {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url === 'https://cdn.open-design.ai/forbidden.png?X-Amz-Signature=secret403') {
      return jsonResponse({ error: 'forbidden' }, 403);
    }
    if (url.endsWith('/api/v1/media/images/generations') && init?.method === 'POST') {
      return jsonResponse({ task_id: 'mit_stage_fail_1', status: 'queued' }, 202);
    }
    if (url.endsWith('/api/v1/media/images/tasks/mit_stage_fail_1')) {
      return jsonResponse({
        task_id: 'mit_stage_fail_1',
        status: 'succeeded',
        assets: [{ asset_id: 'ma_sf_1', url: 'https://cdn.open-design.ai/fresh.png?X-Amz-Signature=supersecret999', mime_type: 'image/png' }],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const client = createMediaClient({ auth: 'test-key', fetcher, pollIntervalMs: 5 });

  // 1. P1-1: Real AMR 3D `content_path` starting with `/api/v1/media/...` MUST NOT duplicate `/api/v1/media`
  const extracted3d = extractRemoteTaskOutput(
    {
      taskId: 'm3d_real_1',
      domain: '3d',
      model: 'tripo-3.0',
      status: 'succeeded',
      artifacts: [
        {
          name: 'mesh.glb',
          format: 'glb',
          mime_type: 'model/gltf-binary',
          content_path: '/api/v1/media/3d/tasks/m3d_real_1/content?artifact=mesh.glb',
        },
      ],
      raw: {},
      downloadArtifact: async () => {
        throw new Error('not called');
      },
    },
    { mediaApiBase: client.config.mediaApiBase },
  );
  assert.equal(
    extracted3d.artifacts[0]?.url,
    'https://amr-api.open-design.ai/api/v1/media/3d/tasks/m3d_real_1/content?artifact=mesh.glb',
  );
  const delivered3d = await deliverRemoteOutput(client, extracted3d, {
    sink: {
      async deliver(ctx) {
        const downloaded = await ctx.downloadBytes();
        return { bytes: downloaded.bytes.byteLength };
      },
    },
  });
  assert.equal(delivered3d.status, 'delivered');
  assert.deepEqual(delivered3d.receipts, [{ bytes: 8 }]);
  assert.ok(!seenUrls.some(u => u.includes('/api/v1/media/api/v1/media')));

  // 2. P2-1: recoverDelivery refreshes expired signed URLs from remote getTask
  const store = createMemoryStagingStore<{ readonly bytes: number }>();
  await store.set({
    state: 'delivery_failed',
    taskId: 'mit_refresh_1',
    modality: 'image',
    model: 'nano-banana-3-lite',
    remoteOutput: {
      taskId: 'mit_refresh_1',
      modality: 'image',
      model: 'nano-banana-3-lite',
      status: 'succeeded',
      artifacts: [
        {
          name: 'ma_old_1',
          kind: 'image',
          url: 'https://cdn.open-design.ai/expired.png?X-Amz-Signature=old',
          authenticated: false,
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
      capturedAt: Date.now() - 120_000,
    },
    attempts: 1,
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now() - 60_000,
  });
  const refreshed = await recoverDelivery(
    client,
    { taskId: 'mit_refresh_1', modality: 'image', model: 'nano-banana-3-lite' },
    {
      stagingStore: store,
      sink: {
        async deliver(ctx) {
          const media = await ctx.downloadBytes();
          return { bytes: media.bytes.byteLength };
        },
      },
    },
  );
  assert.equal(imageTaskPollCalls, 1);
  assert.equal(refreshed.status, 'delivered');
  assert.deepEqual(refreshed.receipts, [{ bytes: PNG_BYTES.byteLength }]);

  // 3. P2-2 & P2-4: non-retryable 403 preserves retryable:false AND toJSON() redacts signed query strings
  let caught403: unknown;
  try {
    await deliverRemoteOutput(
      client,
      {
        taskId: 'mit_403_1',
        modality: 'image',
        status: 'succeeded',
        artifacts: [
          {
            name: 'a0',
            kind: 'image',
            url: 'https://cdn.open-design.ai/forbidden.png?X-Amz-Signature=secret403',
            authenticated: false,
          },
        ],
        capturedAt: Date.now(),
      },
      {
        sink: {
          async deliver(ctx) {
            await ctx.downloadBytes();
            return 'unreachable';
          },
        },
      },
    );
  } catch (err) {
    caught403 = err;
  }
  assert.ok(isMediaSdkError(caught403));
  assert.equal(caught403.retryable, false, 'HTTP 403 download failure must remain retryable: false');
  assert.equal(caught403.remoteOutput?.artifacts[0]?.url, 'https://cdn.open-design.ai/forbidden.png?X-Amz-Signature=secret403');
  const serialized = JSON.stringify(caught403.toJSON());
  assert.ok(!serialized.includes('secret403'), 'toJSON() must redact signed query strings');
  assert.ok(serialized.includes('?[REDACTED]'));

  // 4. P2-3: agent-tools.generate without sink wraps stagingStore.set() error preserving paid taskId & remoteOutput
  const brokenTools = createMediaAgentTools(client, {
    stagingStore: {
      async get() {
        return undefined;
      },
      async set() {
        throw new Error('Redis connection lost');
      },
    },
  });
  let stagingErr: unknown;
  try {
    await brokenTools.generate({ modality: 'image', model: 'nano-banana-3-lite', prompt: 'cube' });
  } catch (err) {
    stagingErr = err;
  }
  assert.ok(isMediaSdkError(stagingErr));
  assert.equal(stagingErr.code, 'staging_failed');
  assert.equal(stagingErr.remoteTerminal, true);
  assert.equal(stagingErr.taskId, 'mit_stage_fail_1');
  assert.equal(stagingErr.remoteOutput?.taskId, 'mit_stage_fail_1');
});

test('Round-2 P1-2: single-use stream + scheduler NEVER requeues on storage PUT 429 or /commit 429 and fails fast on stream reuse', async () => {
  let presignCalls = 0;
  let putCalls = 0;
  let commitCalls = 0;
  let mode: 'put-429' | 'commit-429' = 'put-429';

  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/v1/media/uploads') && init?.method === 'POST') {
      presignCalls += 1;
      return jsonResponse({
        asset_id: `ma_stream_${presignCalls}`,
        upload_url: `https://storage.open-design.ai/put-${presignCalls}`,
      }, 201);
    }
    if (url.startsWith('https://storage.open-design.ai/put-')) {
      putCalls += 1;
      if (init?.body && typeof (init.body as ReadableStream<Uint8Array>).getReader === 'function') {
        const r = (init.body as ReadableStream<Uint8Array>).getReader();
        while (!(await r.read()).done) {
          // drain
        }
      }
      if (mode === 'put-429') {
        return jsonResponse({ error: 'rate_limited' }, 429);
      }
      return new Response(null, { status: 200 });
    }
    if (url.endsWith('/commit') && init?.method === 'POST') {
      commitCalls += 1;
      if (mode === 'commit-429') {
        return jsonResponse({ error: 'rate_limited' }, 429);
      }
      return jsonResponse({ status: 'ready' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const client = createMediaClient({
    auth: 'test-key',
    fetcher,
    concurrency: { maxConcurrent: 1, maxBusyRequeues: 3, baseCooldownMs: 10 },
  });

  const makeSingleUseStream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES);
        controller.close();
      },
    });

  // Case A: storage PUT returns 429 -> MUST NOT requeue or allocate orphan asset_id!
  const streamA = makeSingleUseStream();
  await assert.rejects(
    () =>
      client.images.edit({
        model: 'gpt-image-2.6-flare',
        prompt: 'cutout',
        images: [{ stream: streamA, byteLength: PNG_BYTES.byteLength, mimeType: 'image/png' }],
      }),
    err => isMediaSdkError(err) && err.status === 429 && err.source === 'storage' && err.nonRequeueable === true,
  );
  assert.equal(presignCalls, 1, 'MUST NOT re-run POST /uploads on single-use stream storage 429');
  assert.equal(putCalls, 1);

  // Re-passing already-consumed streamA fails fast locally BEFORE POST /uploads!
  await assert.rejects(
    () => client.uploads.upload({ stream: streamA, byteLength: PNG_BYTES.byteLength, mimeType: 'image/png' }),
    err => isMediaSdkError(err) && err.code === 'invalid_request' && err.source === 'local',
  );
  assert.equal(presignCalls, 1, 'Reused consumed stream MUST fail fast before POST /uploads');

  // Case B: /commit returns 429 after single-use stream PUT succeeded -> MUST NOT requeue!
  mode = 'commit-429';
  const streamB = makeSingleUseStream();
  await assert.rejects(
    () =>
      client.images.edit({
        model: 'gpt-image-2.6-flare',
        prompt: 'cutout',
        images: [{ stream: streamB, byteLength: PNG_BYTES.byteLength, mimeType: 'image/png' }],
      }),
    err => isMediaSdkError(err) && err.status === 429 && err.nonRequeueable === true,
  );
  assert.equal(presignCalls, 2, 'Exactly one POST /uploads for streamB (zero orphan requeues)');
  assert.equal(putCalls, 2);
  assert.equal(commitCalls, 1);
});

test('Durable Delivery multi-step recovery chain: deliveryTimeoutMs timeout -> expired signed URL 403 refresh via getTask -> sink success with strictly 1 paid submit', async () => {
  let submitCalls = 0;
  let getTaskCalls = 0;
  let downloadCalls = 0;
  let sinkMode: 'timeout' | 'write' = 'timeout';

  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/v1/media/images/generations') && init?.method === 'POST') {
      submitCalls += 1;
      return jsonResponse({ task_id: 'mit_chain_1', status: 'queued' }, 202);
    }
    if (url.endsWith('/api/v1/media/images/tasks/mit_chain_1')) {
      getTaskCalls += 1;
      const assetUrl =
        getTaskCalls === 1
          ? 'https://cdn.open-design.ai/img/expired-v1.png?sig=old_secret'
          : 'https://cdn.open-design.ai/img/fresh-v2.png?sig=fresh_secret';
      return jsonResponse({
        task_id: 'mit_chain_1',
        status: 'succeeded',
        assets: [{ asset_id: 'ma_chain_0', url: assetUrl, mime_type: 'image/png' }],
      });
    }
    if (url.startsWith('https://cdn.open-design.ai/img/expired-v1.png')) {
      downloadCalls += 1;
      return jsonResponse({ error: 'Signature expired' }, 403);
    }
    if (url.startsWith('https://cdn.open-design.ai/img/fresh-v2.png')) {
      downloadCalls += 1;
      return new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const client = createMediaClient({ auth: 'secret-token', fetcher, pollIntervalMs: 10 });
  const stagingStore = createMemoryStagingStore<{ readonly size: number }>();

  const deliveredFiles: Uint8Array[] = [];
  const sink: DeliverySink<{ readonly size: number }> = {
    async deliver(ctx) {
      if (sinkMode === 'timeout') {
        await new Promise<void>((_, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('sink aborted by deliveryTimeoutMs')), { once: true });
        });
      }
      const res = await ctx.downloadBytes();
      deliveredFiles.push(res.bytes);
      return { size: res.bytes.byteLength };
    },
  };

  // Step 1: Paid generation succeeds, staged, then sink exceeds deliveryTimeoutMs -> delivery_failed with preserved taskId
  const task = await client.images.generate({ model: 'nano-banana-3-lite', prompt: 'durable chain' });
  const remoteOutput = extractRemoteTaskOutput(task, { mediaApiBase: client.config.mediaApiBase });
  await assert.rejects(
    () => deliverRemoteOutput(client, remoteOutput, { stagingStore, sink, deliveryTimeoutMs: 25 }),
    err => isMediaSdkError(err) && err.category === 'delivery_failed' && err.taskId === 'mit_chain_1',
  );
  assert.equal(submitCalls, 1);
  assert.equal(getTaskCalls, 1);

  // Step 2: Recovery runs with normal sink; old signed URL returns 403 -> recoverDelivery refreshes URL via getTask & completes!
  sinkMode = 'write';
  const recovered = await recoverDelivery(client, 'mit_chain_1', {
    stagingStore,
    sink,
    deliveryTimeoutMs: 5_000,
  });
  assert.equal(recovered.status, 'delivered');
  assert.deepEqual(recovered.receipts, [{ size: PNG_BYTES.byteLength }]);
  assert.equal(submitCalls, 1, 'MUST NEVER re-submit paid generation during recovery chain');
  assert.equal(getTaskCalls, 2, 'recoverDelivery refreshes expired URL via a second getTask call');
  assert.ok(downloadCalls >= 2, 'attempted stale URL then downloaded refreshed URL');
  assert.equal(deliveredFiles.length, 1);
  assert.deepEqual(deliveredFiles[0], PNG_BYTES);
});

test('/agent-tools generate error taxonomy: classifies policy_blocked, auth_or_billing, tenant_concurrency, and provider_capacity cleanly with zero secret leakage', async () => {
  const cases: Array<{
    name: string;
    status: number;
    body: Record<string, unknown>;
    expectedCategory: string;
  }> = [
    {
      name: 'policy_blocked',
      status: 422,
      body: { error: { code: 'content_policy_violation', message: 'Blocked by safety policy for Bearer top-secret-token' } },
      expectedCategory: 'policy_blocked',
    },
    {
      name: 'auth_or_billing',
      status: 402,
      body: { error: { code: 'insufficient_credits', message: 'Not enough credits' } },
      expectedCategory: 'auth_or_billing',
    },
    {
      name: 'tenant_concurrency',
      status: 429,
      body: { error: { code: 'concurrency_limit_exceeded', message: 'Too many active jobs for tenant' } },
      expectedCategory: 'tenant_concurrency',
    },
    {
      name: 'provider_capacity',
      status: 503,
      body: { error: { code: 'upstream_overloaded', message: 'Provider queue full' } },
      expectedCategory: 'provider_capacity',
    },
  ];

  for (const tc of cases) {
    const client = createMediaClient({
      auth: 'top-secret-token',
      fetcher: async () => jsonResponse(tc.body, tc.status),
    });
    const tools = createMediaAgentTools(client);
    let caught: unknown;
    try {
      await tools.generate({
        modality: 'image',
        model: 'nano-banana-3-lite',
        prompt: `trigger ${tc.name}`,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(isMediaSdkError(caught), `expected MediaSdkError for ${tc.name}`);
    assert.equal(caught.category, tc.expectedCategory, `wrong category for ${tc.name}`);
    assert.ok(!JSON.stringify(caught.toJSON()).includes('top-secret-token'), `secret leaked in toJSON for ${tc.name}`);
  }
});
