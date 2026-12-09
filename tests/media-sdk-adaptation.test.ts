import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaSdkError } from '../packages/media-sdk/src/index.ts';
import { OpenDesignAccount } from '../gateway/account.ts';
import { capabilityRun } from '../gateway/capability-center.ts';
import { toOpenGameProviderError } from '../gateway/media-sdk-bridge.ts';
import { ProviderError, type Fetcher } from '../gateway/network.ts';
import { clearOpenDesign3dDiscoveryCache, runOpenDesign3dScript } from '../gateway/opendesign-3d.ts';
import {
  fetchOpenDesignMediaModels,
  mediaSubmitHeaders,
  productionApi,
  uploadInputs,
} from '../gateway/opendesign.ts';
import { providerAdapters } from '../gateway/providers.ts';
import { gatewayFor } from '../gateway/service.ts';
import { distributionFiles } from '../scripts/distribution.ts';
import { SOURCE_BUILD_INPUTS } from '../scripts/source-build-state.mjs';
import { stageDesktopApp } from '../desktop/scripts/stage-app.mjs';
import type { GenerationJob, Model } from '../shared/gateway.ts';
import type { AccountSummary } from '../shared/provider-directory.ts';
import { fixture } from './fixtures.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const CANONICAL_LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=',
  'base64',
);

function makeTinyGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' } }));
  const pad = (4 - (json.length % 4)) % 4;
  const paddedJson = pad ? Buffer.concat([json, Buffer.alloc(pad, 0x20)]) : json;
  const total = 12 + 8 + paddedJson.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(paddedJson.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4);
  return Buffer.concat([header, chunkHeader, paddedJson]);
}

function makeConnectTimeoutError(): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('Connect Timeout Error (10000ms)'), {
      name: 'ConnectTimeoutError',
      code: 'UND_ERR_CONNECT_TIMEOUT',
    }),
  });
}

test('mediaSubmitHeaders preserves valid UUID verbatim, derives deterministic UUID for non-UUID job IDs, and respects official origin', async () => {
  const existingUuid = 'a8dafdad-86ed-47e1-ac9a-8392cc71a52e';

  // 1) Already-valid UUID is preserved verbatim on official AMR (including trailing slash / media path)
  for (const origin of [productionApi, `${productionApi}/`, `${productionApi}/api/v1/media`]) {
    const h = mediaSubmitHeaders(origin, existingUuid, 'idem-key-1');
    assert.equal(h['Idempotency-Key'], 'idem-key-1');
    assert.equal(h['X-Source-Product'], 'openmotion');
    assert.equal(h['X-OpenMotion-Job-Id'], existingUuid);
  }

  // 2) Non-UUID job.id derives a deterministic canonical lowercase RFC-4122 UUID
  const nonUuidA1 = mediaSubmitHeaders(productionApi, 'live-case-7-job', 'idem-case-7');
  const nonUuidA2 = mediaSubmitHeaders(`${productionApi}/`, 'live-case-7-job', 'idem-case-7');
  const nonUuidB = mediaSubmitHeaders(productionApi, 'live-case-7-other');
  assert.equal(nonUuidA1['Idempotency-Key'], 'idem-case-7');
  assert.equal(nonUuidA1['X-Source-Product'], 'openmotion');
  assert.match(nonUuidA1['X-OpenMotion-Job-Id'] ?? '', CANONICAL_LOWERCASE_UUID);
  assert.equal(nonUuidA1['X-OpenMotion-Job-Id'], nonUuidA2['X-OpenMotion-Job-Id']);
  assert.notEqual(nonUuidA1['X-OpenMotion-Job-Id'], nonUuidB['X-OpenMotion-Job-Id']);

  // 3) Custom or lookalike origins never receive OpenMotion attribution headers
  for (const foreign of ['https://cloud.example', 'https://amr-api.open-design.ai.evil.example', '']) {
    const h = mediaSubmitHeaders(foreign, 'live-case-7-job');
    assert.deepEqual(h, { 'Idempotency-Key': 'live-case-7-job' });
  }

  // 4) End-to-end opendesign adapter submission with non-UUID job.id sends valid UUID X-OpenMotion-Job-Id
  const seenHeaders: Array<{ sourceProduct: string | null; jobId: string | null; idempotencyKey: string | null }> = [];
  const model: Model = {
    id: 'opendesign:seedream-5.0-flash',
    provider: 'opendesign',
    modelId: 'seedream-5.0-flash',
    label: 'Seedream',
    modality: 'image',
    mode: 'text-to-image',
    source: 'live',
  };
  await providerAdapters.opendesign.generate(
    { id: 'non-uuid-job-id-7', model, modality: 'image', prompt: 'sunrise over harbor', parameters: {} } as GenerationJob,
    {
      key: 'od-key',
      baseUrl: productionApi,
      signal: new AbortController().signal,
      pollMs: 0,
      progress: async () => {},
      fetcher: (async (_url, init = {}) => {
        if ((init.method ?? 'GET').toUpperCase() === 'POST') {
          const headers = new Headers(init.headers);
          seenHeaders.push({
            sourceProduct: headers.get('X-Source-Product'),
            jobId: headers.get('X-OpenMotion-Job-Id'),
            idempotencyKey: headers.get('Idempotency-Key'),
          });
          return Response.json({ task_id: 'img_task_case7' }, { status: 202 });
        }
        return Response.json({ status: 'succeeded', assets: [{ url: 'https://cdn.example/case7.png' }] });
      }) as Fetcher,
    },
  );
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0].sourceProduct, 'openmotion');
  assert.equal(seenHeaders[0].idempotencyKey, 'non-uuid-job-id-7');
  assert.match(seenHeaders[0].jobId ?? '', CANONICAL_LOWERCASE_UUID);
});

test('uploadInputs orphan guard never re-runs POST /uploads after upload creation succeeds when PUT or /commit fails with pre-connect error', () =>
  fixture(async store => {
    const refPath = path.join(store.directory, 'orphan-guard.png');
    await writeFile(refPath, png1x1);
    const controller = new AbortController();

    // Case 1: Official productionApi — POST /uploads succeeds, PUT succeeds, /commit fails every attempt with UND_ERR_CONNECT_TIMEOUT.
    // Must NEVER re-run POST /uploads and allocate orphan S3 objects.
    let prodCreateCalls = 0;
    let prodPutCalls = 0;
    let prodCommitCalls = 0;
    await assert.rejects(
      uploadInputs(
        (async (input: string | URL) => {
          const url = String(input);
          if (url === `${productionApi}/api/v1/media/uploads`) {
            prodCreateCalls++;
            return Response.json(
              { asset_id: `asset_prod_${prodCreateCalls}`, upload_url: 'https://storage.example/put/prod' },
              { status: 201 },
            );
          }
          if (url === 'https://storage.example/put/prod') {
            prodPutCalls++;
            return new Response(null, { status: 200 });
          }
          if (url.endsWith('/commit')) {
            prodCommitCalls++;
            throw makeConnectTimeoutError();
          }
          throw new Error(`Unexpected URL: ${url}`);
        }) as typeof fetch,
        `${productionApi}/api/v1/media`,
        { Authorization: 'Bearer prod-key', 'Content-Type': 'application/json' },
        'job-orphan-prod-commit',
        {
          references: [{ file: refPath, mimeType: 'image/png', bytes: png1x1.length }],
          progress: async () => {},
          signal: controller.signal,
        },
        {},
        { baseDelayMs: 5 },
      ),
      /fetch failed|Connect Timeout|network/i,
    );
    assert.equal(prodCreateCalls, 1, 'POST /uploads must never re-run after /commit fails with pre-connect error');
    assert.equal(prodPutCalls, 1, 'PUT must not re-run when only /commit fails');
    assert.ok(prodCommitCalls >= 1);

    // Case 2: Custom origin — POST /uploads succeeds, PUT succeeds, /commit fails with ECONNREFUSED.
    let customCreateCalls = 0;
    let customCommitCalls = 0;
    await assert.rejects(
      uploadInputs(
        (async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith('/uploads')) {
            customCreateCalls++;
            return Response.json(
              { asset_id: `asset_custom_${customCreateCalls}`, upload_url: 'https://storage.example/put/custom' },
              { status: 201 },
            );
          }
          if (url === 'https://storage.example/put/custom') return new Response(null, { status: 200 });
          if (url.endsWith('/commit')) {
            customCommitCalls++;
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }) as typeof fetch,
        'https://custom-gateway.example/api/v1/media',
        { Authorization: 'Bearer custom-key', 'Content-Type': 'application/json' },
        'job-orphan-custom-commit',
        {
          references: [{ file: refPath, mimeType: 'image/png', bytes: png1x1.length }],
          progress: async () => {},
          signal: controller.signal,
        },
        {},
        { baseDelayMs: 5 },
      ),
    );
    assert.equal(customCreateCalls, 1, 'Custom origin must never re-run POST /uploads after /commit pre-connect error');
    assert.equal(customCommitCalls, 1);

    // Case 3: POST /uploads succeeds, PUT fails with pre-connect error -> never re-runs POST /uploads
    let putFailCreateCalls = 0;
    await assert.rejects(
      uploadInputs(
        (async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith('/uploads')) {
            putFailCreateCalls++;
            return Response.json(
              { asset_id: `asset_putfail_${putFailCreateCalls}`, upload_url: 'https://storage.example/put/fail' },
              { status: 201 },
            );
          }
          if (url === 'https://storage.example/put/fail') {
            throw makeConnectTimeoutError();
          }
          throw new Error(`Unexpected URL: ${url}`);
        }) as typeof fetch,
        'https://custom-gateway.example/api/v1/media',
        { Authorization: 'Bearer custom-key', 'Content-Type': 'application/json' },
        'job-orphan-put-fail',
        {
          references: [{ file: refPath, mimeType: 'image/png', bytes: png1x1.length }],
          progress: async () => {},
          signal: controller.signal,
        },
        {},
        { baseDelayMs: 5 },
      ),
    );
    assert.equal(putFailCreateCalls, 1, 'POST /uploads must never re-run after storage PUT fails');
  }));

test('opendesign.ts and opendesign-3d.ts emit submitting progress exactly once per clean submission', () =>
  fixture(async store => {
    // 1) 2D OpenDesign adapter
    const phases2d: string[] = [];
    const model: Model = {
      id: 'opendesign:seedream-5.0-flash',
      provider: 'opendesign',
      modelId: 'seedream-5.0-flash',
      label: 'Seedream',
      modality: 'image',
      mode: 'text-to-image',
      source: 'live',
    };
    await providerAdapters.opendesign.generate(
      { id: '11111111-1111-4111-8111-111111111111', model, modality: 'image', prompt: 'pixel tree', parameters: {} } as GenerationJob,
      {
        key: 'od-key',
        baseUrl: productionApi,
        signal: new AbortController().signal,
        pollMs: 0,
        progress: async phase => { phases2d.push(phase); },
        fetcher: (async (_url, init = {}) => {
          if ((init.method ?? 'GET').toUpperCase() === 'POST') {
            return Response.json({ task_id: 'single_submit_2d' }, { status: 202 });
          }
          return Response.json({ status: 'succeeded', assets: [{ url: 'https://cdn.example/tree.png' }] });
        }) as Fetcher,
      },
    );
    assert.equal(
      phases2d.filter(phase => phase === 'submitting').length,
      1,
      `Expected single submitting emission for 2D adapter, got: ${phases2d.join(' -> ')}`,
    );

    // 2) 3D spatial pipeline via capabilityRun + telemetry tracker
    clearOpenDesign3dDiscoveryCache();
    const gateway = gatewayFor(store);
    gateway.options.detect = async () => [];
    gateway.options.pollMs = 5;
    const glbBytes = makeTinyGlb();
    gateway.options.fetcher = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/media/models')) {
        return Response.json({ models: [{ model: 'tripo-3.0', kind: '3d_generations', enabled: true }] });
      }
      if (url.endsWith('/api/v1/media/3d/tasks') && init?.method === 'POST') {
        return Response.json({ task_id: 'single_submit_3d', status: 'queued' }, { status: 202 });
      }
      if (url.endsWith('/api/v1/media/3d/tasks/single_submit_3d')) {
        return Response.json({
          task_id: 'single_submit_3d',
          status: 'succeeded',
          artifacts: [{ name: 'model', format: 'glb', content_path: '/api/v1/media/3d/content/tree.glb' }],
        });
      }
      if (url.endsWith('/api/v1/media/3d/content/tree.glb')) {
        return new Response(glbBytes, { status: 200, headers: { 'Content-Type': 'model/gltf-binary' } });
      }
      return new Response(`unexpected ${url}`, { status: 404 });
    }) as typeof fetch;

    await gateway.configureProvider('opendesign', { apiKey: 'od-3d-single', baseUrl: productionApi, enabled: true });
    const stages3d: string[] = [];
    let output3d: { cleanup?: () => Promise<void> } | undefined;
    try {
      output3d = await runOpenDesign3dScript({
        store,
        capability: { id: '3d-asset' } as any,
        requestId: 'single-submitting-3d-req',
        prompt: 'stone lantern',
        options: {},
        parameters: { slim: false },
        references: [],
        reportStage: stage => { stages3d.push(stage); },
      });
      assert.equal(
        stages3d.filter(stage => stage === 'submitting').length,
        1,
        `Expected single submitting emission for 3D script, got: ${stages3d.join(' -> ')}`,
      );
    } finally {
      await output3d?.cleanup?.();
      clearOpenDesign3dDiscoveryCache();
      await gateway.close();
    }
  }));

test('3D polling respects per-request timeout, aborts in-flight poll on deadline expiry, and never retries after GENERATION_TIMED_OUT', () =>
  fixture(async store => {
    clearOpenDesign3dDiscoveryCache();
    const gateway = gatewayFor(store);
    gateway.options.detect = async () => [];
    gateway.options.pollMs = 15;
    gateway.options.modalityTimeoutsMs = { '3d': 180 };

    // Case 1: Hung poll request receives an AbortSignal that aborts promptly at deadline -> GENERATION_TIMED_OUT
    let hungPollCalls = 0;
    let sawSignalAborted = false;
    gateway.options.fetcher = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/media/models')) {
        return Response.json({ models: [{ model: 'tripo-3.0', kind: '3d_generations', enabled: true }] });
      }
      if (url.endsWith('/api/v1/media/3d/tasks') && init?.method === 'POST') {
        return Response.json({ task_id: 'tripo_hung_poll', status: 'queued' }, { status: 202 });
      }
      if (url.endsWith('/api/v1/media/3d/tasks/tripo_hung_poll')) {
        hungPollCalls++;
        const signal = init?.signal;
        assert.ok(signal, '3D poll fetch must receive an AbortSignal');
        return new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) {
            sawSignalAborted = true;
            reject(signal.reason ?? new Error('Aborted'));
            return;
          }
          signal.addEventListener('abort', () => {
            sawSignalAborted = true;
            reject(signal.reason ?? new Error('Aborted'));
          }, { once: true });
        });
      }
      return new Response(`unexpected ${url}`, { status: 404 });
    }) as typeof fetch;

    await gateway.configureProvider('opendesign', { apiKey: 'od-3d-timeout', baseUrl: productionApi, enabled: true });
    try {
      const started = Date.now();
      await assert.rejects(
        capabilityRun(store, {
          action: 'run',
          capabilityId: '3d-asset',
          requestId: 'tripo-poll-hung-timeout',
          prompt: 'crystal spire',
          parameters: { slim: false },
        }),
        (err: any) => err?.code === 'GENERATION_TIMED_OUT' && err?.retrySafe === true,
      );
      const elapsedMs = Date.now() - started;
      assert.equal(sawSignalAborted, true, 'in-flight 3D poll AbortSignal must fire when deadline expires');
      assert.equal(hungPollCalls, 1, 'retryRead must never retry an aborted 3D poll after GENERATION_TIMED_OUT');
      assert.ok(elapsedMs < 3_000, `3D poll timeout should abort promptly, took ${elapsedMs}ms`);

      // Case 2: Transient 503 during retryRead backoff when deadline expires must NOT retry after deadline
      let busyPollCalls = 0;
      gateway.options.pollMs = 250; // retryBaseDelayMs = undefined -> 2000ms backoff in retryRead, well past 150ms deadline
      gateway.options.modalityTimeoutsMs = { '3d': 150 };
      gateway.options.fetcher = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/v1/media/models')) {
          return Response.json({ models: [{ model: 'tripo-3.0', kind: '3d_generations', enabled: true }] });
        }
        if (url.endsWith('/api/v1/media/3d/tasks') && init?.method === 'POST') {
          return Response.json({ task_id: 'tripo_backoff_timeout', status: 'queued' }, { status: 202 });
        }
        if (url.endsWith('/api/v1/media/3d/tasks/tripo_backoff_timeout')) {
          busyPollCalls++;
          return new Response(JSON.stringify({ error: { code: 'server_busy' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(`unexpected ${url}`, { status: 404 });
      }) as typeof fetch;

      const startedBackoff = Date.now();
      await assert.rejects(
        capabilityRun(store, {
          action: 'run',
          capabilityId: '3d-asset',
          requestId: 'tripo-poll-backoff-timeout',
          prompt: 'iron gate',
          parameters: { slim: false },
        }),
        (err: any) => err?.code === 'GENERATION_TIMED_OUT',
      );
      const elapsedBackoff = Date.now() - startedBackoff;
      assert.equal(busyPollCalls, 1, 'retryRead backoff must abort at deadline instead of sending retries after timeout');
      assert.ok(elapsedBackoff < 1_500, `retryRead backoff should wake immediately on deadline abort, took ${elapsedBackoff}ms`);
    } finally {
      clearOpenDesign3dDiscoveryCache();
      await gateway.close();
    }
  }));

test('fetchOpenDesignMediaModels enforces maxBytes on oversized JSON catalog responses', async () => {
  const bigModels = Array.from({ length: 40 }, (_, i) => ({
    model: `model-${i}`,
    kind: 'image',
    description: 'x'.repeat(120),
    capabilities: {},
  }));
  const payload = JSON.stringify({ models: bigModels });
  assert.ok(payload.length > 512);

  // Oversized response rejected when maxBytes is smaller than payload
  await assert.rejects(
    fetchOpenDesignMediaModels(
      'https://amr.example',
      'test-key',
      (async () =>
        new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
        })) as Fetcher,
      { maxBytes: 256 },
    ),
    (err: any) => !(err instanceof ProviderError) && /maxResponseBytes|exceeds|too large/i.test(String(err?.message)),
  );

  // Same response succeeds when maxBytes accommodates it
  const ok = await fetchOpenDesignMediaModels(
    'https://amr.example',
    'test-key',
    (async () =>
      new Response(payload, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as Fetcher,
    { maxBytes: Buffer.byteLength(payload) + 1024 },
  );
  assert.equal(ok.models.length, 40);
});

test('OpenDesignAccount reuses cached SDK client across poll ticks, invalidates on key rotation, and clears on cancel/logout/close', () =>
  fixture(async store => {
    const seenClients: unknown[] = [];
    let pollCount = 0;
    let account!: OpenDesignAccount;

    const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/videos/tasks')) {
        return Response.json({ task_id: 'acc_vid_cache_1', status: 'queued' }, { status: 202 });
      }
      if (method === 'GET' && url.endsWith('/videos/tasks/acc_vid_cache_1')) {
        pollCount++;
        seenClients.push((account as any).cachedMediaSdk?.client);
        const status = pollCount < 3 ? 'running' : 'succeeded';
        return Response.json({ task_id: 'acc_vid_cache_1', status, model: 'wan-2.7' });
      }
      if (method === 'GET' && url.endsWith('/videos/tasks/acc_vid_cache_1/content')) {
        return new Response(Buffer.from('fake-mp4-bytes'), { status: 200 });
      }
      throw new Error(`Unexpected account fetch: ${method} ${url}`);
    }) as Fetcher;

    account = new OpenDesignAccount(store.directory, {
      pollMs: 1,
      fetcher,
      run: async () => JSON.stringify({ ok: true }),
    });
    account.identity = async () => 'session-cache-1';
    account.summary = async () => ({ state: 'signed-in' } as AccountSummary);
    await mkdir(account.home, { recursive: true });
    const writeProfileKey = async (controlKey: string) => {
      await writeFile(
        path.join(account.home, 'config.json'),
        JSON.stringify({
          profiles: {
            prod: {
              apiUrl: productionApi,
              user: { id: 'user-cache-1' },
              controlKey,
              controlKeyId: `id-${controlKey}`,
              runtimeKey: 'runtime-1',
            },
          },
        }),
      );
    };
    await writeProfileKey('control-key-v1');

    const model: Model = {
      id: 'account:wan-2.7',
      provider: 'account',
      modelId: 'wan-2.7',
      label: 'Wan',
      modality: 'video',
      mode: 'text-to-video',
      source: 'live',
    };
    const job = {
      id: '22222222-2222-4222-8222-222222222222',
      model,
      modality: 'video',
      prompt: 'waves on shore',
      providerOrigin: 'session-cache-1',
      parameters: {},
    } as GenerationJob;

    try {
      await account.generate(job, store.directory, new AbortController().signal, async () => {});
      assert.equal(pollCount, 3);
      assert.equal(seenClients.length, 3);
      assert.ok(seenClients[0], 'expected cached SDK client on first poll tick');
      assert.equal(seenClients[1], seenClients[0], 'second poll tick must reuse cached SDK client');
      assert.equal(seenClients[2], seenClients[0], 'third poll tick must reuse cached SDK client');

      // Rotating control key produces a fresh cached SDK client
      await writeProfileKey('control-key-v2');
      pollCount = 2; // succeed on first poll
      await account.generate(
        { ...job, id: '33333333-3333-4333-8333-333333333333', remoteId: 'acc_vid_cache_1' },
        store.directory,
        new AbortController().signal,
        async () => {},
      );
      const rotatedClient = (account as any).cachedMediaSdk?.client;
      assert.ok(rotatedClient);
      assert.notEqual(rotatedClient, seenClients[0], 'key rotation must replace cached SDK client');

      // cancel() clears cached SDK client
      await account.cancel();
      assert.equal((account as any).cachedMediaSdk, undefined, 'cancel() must clear cached SDK client');

      // Repopulate then verify logout() clears cached SDK client
      pollCount = 2;
      await account.generate(
        { ...job, id: '44444444-4444-4444-8444-444444444444', remoteId: 'acc_vid_cache_1' },
        store.directory,
        new AbortController().signal,
        async () => {},
      );
      assert.ok((account as any).cachedMediaSdk?.client);
      await account.logout();
      assert.equal((account as any).cachedMediaSdk, undefined, 'logout() must clear cached SDK client');
    } finally {
      account.close();
      assert.equal((account as any).cachedMediaSdk, undefined, 'close() must clear cached SDK client');
    }
  }));

test('toOpenGameProviderError enforces Provider HTTP <status> hygiene without leaking raw upstream text', () => {
  const err400 = toOpenGameProviderError(
    new MediaSdkError('OpenDesign Media API HTTP 400 (invalid_request): secret user prompt leaked', {
      code: 'invalid_request',
      source: 'api',
      status: 400,
    }),
  );
  assert.ok(err400 instanceof ProviderError);
  assert.equal(err400.message, 'Provider HTTP 400');
  assert.equal(err400.status, 400);
  assert.equal(err400.upstreamCode, 'invalid_request');
  assert.doesNotMatch(err400.message, /secret user prompt|OpenDesign Media API/);

  const err401 = toOpenGameProviderError(
    new MediaSdkError('OpenDesign Media API HTTP 401 (unauthorized): invalid sk-secret', {
      code: 'unauthorized',
      source: 'api',
      status: 401,
    }),
  );
  assert.ok(err401 instanceof ProviderError);
  assert.equal(err401.message, 'Provider HTTP 401: credentials or permissions rejected');

  const err502 = toOpenGameProviderError(
    new MediaSdkError('OpenDesign Media API HTTP 502 (http_502)', {
      code: 'http_502',
      source: 'api',
      status: 502,
    }),
  );
  assert.ok(err502 instanceof ProviderError);
  assert.equal(err502.message, 'Provider HTTP 502');
  assert.equal(err502.upstreamCode, undefined);

  const err3d = toOpenGameProviderError(
    new MediaSdkError('OpenDesign Media API HTTP 503 (server_busy): raw vendor error', {
      code: 'server_busy',
      source: 'api',
      status: 503,
    }),
    { label: '3D gateway' },
  );
  assert.ok(err3d instanceof ProviderError);
  assert.equal(err3d.message, '3D gateway HTTP 503');
  assert.doesNotMatch(err3d.message, /raw vendor error/);

  const err200TooLarge = toOpenGameProviderError(
    new MediaSdkError('OpenDesign Media API JSON response exceeded maxResponseBytes (256 bytes)', {
      code: 'response_too_large',
      source: 'api',
      status: 200,
    }),
  );
  assert.equal(err200TooLarge instanceof ProviderError, false);
  assert.match(err200TooLarge.message, /maxResponseBytes/);
});

test('packaging scripts include packages/media-sdk/dist alongside src and package.json without broken export targets', async () => {
  const mediaSdkPkg = JSON.parse(await readFile(path.join(repoRoot, 'packages/media-sdk/package.json'), 'utf8')) as {
    main?: string;
    module?: string;
    types?: string;
    exports?: Record<string, string | Record<string, string>>;
  };
  const declaredDistTargets = new Set<string>();
  const addTarget = (rel: unknown) => {
    if (typeof rel !== 'string') return;
    const clean = rel.replace(/^\.\//, '');
    if (clean.startsWith('dist/')) declaredDistTargets.add(`packages/media-sdk/${clean}`);
  };
  addTarget(mediaSdkPkg.main);
  addTarget(mediaSdkPkg.module);
  addTarget(mediaSdkPkg.types);
  for (const target of Object.values(mediaSdkPkg.exports ?? {})) {
    if (typeof target === 'string') addTarget(target);
    else if (target && typeof target === 'object') {
      for (const nested of Object.values(target)) addTarget(nested);
    }
  }
  assert.ok(declaredDistTargets.size > 0);

  // 1) distributionFiles ships package.json, src, and every declared dist export target
  const shipped = new Set(await distributionFiles('phase1', file => file.startsWith('packages/media-sdk/')));
  assert.ok(shipped.has('packages/media-sdk/package.json'));
  assert.ok(shipped.has('packages/media-sdk/src/index.ts'));
  for (const target of declaredDistTargets) {
    assert.ok(shipped.has(target), `distributionFiles missing declared media-sdk export target: ${target}`);
  }

  // 2) SOURCE_BUILD_INPUTS tracks package.json, src, and dist
  assert.ok(SOURCE_BUILD_INPUTS.includes('packages/media-sdk/package.json'));
  assert.ok(SOURCE_BUILD_INPUTS.includes('packages/media-sdk/src'));
  assert.ok(SOURCE_BUILD_INPUTS.includes('packages/media-sdk/dist'));

  // 3) stageDesktopApp copies packages/media-sdk/dist and rejects missing built exports when package.json is present
  const tmpStage = path.join(os.tmpdir(), `om-media-sdk-stage-${Date.now()}`);
  const fakeRepo = path.join(tmpStage, 'repo');
  const targetDir = path.join(tmpStage, 'out', 'resources', 'app-server');
  try {
    mkdirSync(path.join(fakeRepo, 'packages', 'design-system', 'brand'), { recursive: true });
    mkdirSync(path.join(fakeRepo, 'packages', 'media-sdk', 'src'), { recursive: true });
    mkdirSync(path.join(fakeRepo, 'studio', 'build'), { recursive: true });
    writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'openmotion' }));
    writeFileSync(path.join(fakeRepo, 'studio', 'build', 'index.html'), '<html></html>');
    writeFileSync(
      path.join(fakeRepo, 'packages', 'media-sdk', 'package.json'),
      JSON.stringify({
        name: '@opendesignai/media-sdk',
        main: './dist/index.cjs',
        exports: { '.': { import: './dist/index.mjs', require: './dist/index.cjs' } },
      }),
    );
    writeFileSync(path.join(fakeRepo, 'packages', 'media-sdk', 'src', 'index.ts'), 'export const ok = true;\n');
    const sourceIcon = path.join(repoRoot, 'packages', 'design-system', 'brand', 'apple-touch-icon.png');
    writeFileSync(path.join(fakeRepo, 'packages', 'design-system', 'brand', 'apple-touch-icon.png'), await readFile(sourceIcon));

    // Missing dist throws clearly
    assert.throws(
      () => stageDesktopApp({ repoRoot: fakeRepo, targetDir, copyNodeModules: false }),
      /missing built export artifacts/i,
    );

    // Populated dist stages cleanly
    mkdirSync(path.join(fakeRepo, 'packages', 'media-sdk', 'dist'), { recursive: true });
    writeFileSync(path.join(fakeRepo, 'packages', 'media-sdk', 'dist', 'index.mjs'), 'export const ok = true;\n');
    writeFileSync(path.join(fakeRepo, 'packages', 'media-sdk', 'dist', 'index.cjs'), 'module.exports = { ok: true };\n');
    const staged = stageDesktopApp({ repoRoot: fakeRepo, targetDir, copyNodeModules: false });
    assert.ok(existsSync(path.join(staged.targetDir, 'packages', 'media-sdk', 'package.json')));
    assert.ok(existsSync(path.join(staged.targetDir, 'packages', 'media-sdk', 'src', 'index.ts')));
    assert.ok(existsSync(path.join(staged.targetDir, 'packages', 'media-sdk', 'dist', 'index.mjs')));
    assert.ok(existsSync(path.join(staged.targetDir, 'packages', 'media-sdk', 'dist', 'index.cjs')));
  } finally {
    rmSync(tmpStage, { recursive: true, force: true });
  }
});
