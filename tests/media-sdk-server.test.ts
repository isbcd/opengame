import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkspaceStore } from '../workspace.ts';
import { AssetLibrary } from '../gateway/asset-library.ts';
import { createOpenGameMediaSdkClient } from '../gateway/media-sdk-bridge.ts';
import { createOpenGameMediaSdkNodeHandler } from '../gateway/media-sdk-server.ts';

// Valid 1x1 red PNG bytes (67 bytes) so sharp/asset-probe verifies real PNG dimensions.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function listen(server: http.Server): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Expected TCP port'));
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>(r => server.close(() => r())),
      });
    });
  });
}

test('OpenGame mounted /motion-api/media-sdk handler: auth 401 -> models -> voices -> estimate -> task + idempotent AssetLibrary delivery', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opengame-media-sdk-server-'));
  const store = new WorkspaceStore(dir);
  let signedIn = false;
  let imageTaskPollCount = 0;

  const amrServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/v1/media/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          {
            model: 'seedream-5.5',
            display_name: 'Seedream 5.5',
            kind: 'image',
            enabled: true,
            capabilities: {
              profiles: {
                generations: {
                  default: { aspect_ratio: '1:1', resolution: '1K' },
                  profiles: [
                    { aspect_ratio: '1:1', resolution: '1K' },
                    { aspect_ratio: '16:9', resolution: '2K' },
                  ],
                },
              },
            },
          },
          {
            model: 'byteplus-tts-2',
            display_name: 'BytePlus TTS 2.0',
            kind: 'audio_speech',
            enabled: true,
            capabilities: {},
          },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/media/audio/voices') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ voices: [{ voice_id: 'en_female_mindy', name: 'Mindy', language: 'en' }] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/media/pricing/estimate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ credits: 12, exact: true, is_estimate: false }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/media/images/generations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task_id: 'mit_sdk_server_test_001', status: 'queued' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/media/images/tasks/mit_sdk_server_test_001') {
      imageTaskPollCount += 1;
      const origin = `http://${req.headers.host}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        task_id: 'mit_sdk_server_test_001',
        model: 'seedream-5.5',
        status: 'succeeded',
        assets: [{ url: `${origin}/cdn/out.png`, mime_type: 'image/png' }],
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/cdn/out.png') {
      const bytes = Buffer.from(TINY_PNG_BASE64, 'base64');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(bytes.length) });
      res.end(bytes);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: `Unhandled ${req.method} ${url.pathname}` } }));
  });

  const amr = await listen(amrServer);
  const sdkClient = createOpenGameMediaSdkClient({
    baseUrl: amr.url,
    auth: () => 'test-key-123',
    fetcher: (input, init) => fetch(input, init),
  });

  const nodeHandler = createOpenGameMediaSdkNodeHandler(store, {
    basePath: '/motion-api/media-sdk',
    client: sdkClient,
    livePublicCatalog: false,
    resolveAccess: async () => (signedIn ? { baseUrl: amr.url, key: 'test-key-123' } : undefined),
  });

  const bffServer = http.createServer((req, res) => {
    void nodeHandler(req, res);
  });
  const bff = await listen(bffServer);

  try {
    // 1. Unauthenticated returns HTTP 401 with uiAction: 'sign_in'
    const unauth = await fetch(`${bff.url}/motion-api/media-sdk/models`);
    assert.equal(unauth.status, 401);
    const unauthBody = await unauth.json() as { error: { category: string; uiAction: string } };
    assert.equal(unauthBody.error.category, 'auth_or_billing');
    assert.equal(unauthBody.error.uiAction, 'sign_in');

    // Sign in
    signedIn = true;

    // 2. Normalized catalog
    const modelsRes = await fetch(`${bff.url}/motion-api/media-sdk/models`);
    assert.equal(modelsRes.status, 200);
    const modelsBody = await modelsRes.json() as { models: Array<{ model: string; modality: string }> };
    assert.ok(modelsBody.models.some(m => m.model === 'seedream-5.5' && m.modality === 'image'));

    // 3. Verified voices
    const voicesRes = await fetch(`${bff.url}/motion-api/media-sdk/voices?model=byteplus-tts-2`);
    assert.equal(voicesRes.status, 200);
    const voicesBody = await voicesRes.json() as { voices: Array<{ id: string }> };
    assert.ok(voicesBody.voices.length > 0);

    // 4. Credit estimate
    const estRes = await fetch(`${bff.url}/motion-api/media-sdk/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'seedream-5.5', ratio: '1:1', resolution: '1K' }),
    });
    assert.equal(estRes.status, 200);
    const estBody = await estRes.json() as { credits: number; exact: boolean };
    assert.equal(estBody.credits, 12);
    assert.equal(estBody.exact, true);

    // 5. Submit task
    const submitRes = await fetch(`${bff.url}/motion-api/media-sdk/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modality: 'image',
        model: 'seedream-5.5',
        prompt: 'A tiny red square',
        parameters: { aspect_ratio: '1:1', resolution: '1K' },
      }),
    });
    assert.equal(submitRes.status, 202);
    const submitBody = await submitRes.json() as { taskId: string; status: string };
    assert.equal(submitBody.taskId, 'mit_sdk_server_test_001');

    // 6. Poll succeeded task -> automatically delivered into OpenGame AssetLibrary
    const poll1Res = await fetch(`${bff.url}/motion-api/media-sdk/tasks/image/mit_sdk_server_test_001`);
    assert.equal(poll1Res.status, 200);
    const poll1 = await poll1Res.json() as {
      status: string;
      outputs: Array<{ contentUrl: string }>;
      delivered?: { assets: Array<{ assetId: string; versionId: string; mediaUrl: string }> };
    };
    assert.equal(poll1.status, 'succeeded');
    assert.equal(poll1.outputs[0]?.contentUrl, '/motion-api/media-sdk/tasks/image/mit_sdk_server_test_001/content?index=0');
    assert.equal(poll1.delivered?.assets.length, 1);
    const firstAssetId = poll1.delivered!.assets[0]!.assetId;
    // Delivery must reuse helpers.sources directly without making a second getTask RTT.
    assert.equal(imageTaskPollCount, 1);

    // 7. Second poll is idempotent (same assetId, no duplicate in AssetLibrary)
    const poll2Res = await fetch(`${bff.url}/motion-api/media-sdk/tasks/image/mit_sdk_server_test_001`);
    assert.equal(poll2Res.status, 200);
    const poll2 = await poll2Res.json() as {
      delivered?: { assets: Array<{ assetId: string }> };
    };
    assert.equal(poll2.delivered?.assets[0]?.assetId, firstAssetId);

    const library = new AssetLibrary(store);
    const listed = await library.list();
    assert.equal(listed.assets.length, 1);
    assert.equal(listed.assets[0]?.id, firstAssetId);
    assert.equal(listed.assets[0]?.modality, 'image');
    assert.equal(listed.assets[0]?.versions[0]?.source, 'generated');
    assert.equal(listed.assets[0]?.versions[0]?.model, 'account:seedream-5.5');
    assert.equal(listed.assets[0]?.versions[0]?.prompt, 'A tiny red square');
  } finally {
    await bff.close();
    await amr.close();
    await rm(dir, { recursive: true, force: true });
  }
});
