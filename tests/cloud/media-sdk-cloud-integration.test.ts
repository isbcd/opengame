import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { parseConfig } from '../../src/infra/config.ts';
import { assetLibraryTool } from '../../shared/cloud-asset-tools.ts';
import { validateInput } from '../../shared/phase1-tools.ts';
import { GatewayError, normalizeGatewayErrorMessage } from '../../src/services/model-gateway.ts';
import { createMediaSdkRoutes } from '../../src/routes/media-sdk.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { OpenDesignModelGateway, type ModelCatalogCache } from '../../src/services/opendesign-adapter.ts';
import { classifyMediaGenerationFailure } from '../../src/workers/media-generate.ts';

function createMemoryCache(): ModelCatalogCache & { store: Map<string, string>; deleted: string[] } {
  const store = new Map<string, string>();
  const deleted: string[] = [];
  return {
    store,
    deleted,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      store.set(key, value);
    },
    async del(key: string) {
      deleted.push(key);
      store.delete(key);
    },
  };
}

describe('Cloud OpenDesignModelGateway (@powerformer-internal/media-sdk integration)', () => {
  it('P0-1 regression: resolves live multi-ratio profiles for seedream-5.5 & gpt-image-2.6-flare when submitTask omits input.model', async () => {
    const cache = createMemoryCache();
    const submittedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const multiRatioProfiles = {
      generations: {
        profiles: [
          { aspect_ratio: '1:1', resolution: '1K' },
          { aspect_ratio: '16:9', resolution: '2K' },
        ],
        default: { aspect_ratio: '1:1', resolution: '1K' },
      },
      edits: {
        profiles: [
          { aspect_ratio: '1:1', resolution: '1K' },
          { aspect_ratio: '16:9', resolution: '2K' },
        ],
        default: { aspect_ratio: '1:1', resolution: '1K' },
      },
    };

    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.includes('/api/v1/media/models')) {
        return Response.json({
          models: [
            {
              model: 'seedream-5.5',
              label: 'Seedream 5.5',
              kind: 'image',
              enabled: true,
              capabilities: { edits: true, max_input_images: 10, profiles: multiRatioProfiles },
            },
            {
              model: 'gpt-image-2.6-flare',
              label: 'GPT Image 2.6 Flare',
              kind: 'image',
              enabled: true,
              capabilities: { edits: true, max_input_images: 10, profiles: multiRatioProfiles },
            },
          ],
        });
      }
      if (url.endsWith('/api/v1/media/images/generations')) {
        submittedPayloads.push({
          url,
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return Response.json({ task_id: `mit_${submittedPayloads.length}` }, { status: 202 });
      }
      return new Response(null, { status: 404 });
    };

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr-api.open-design.ai',
      linkUrl: 'https://amr-link.open-design.ai',
      internalToken: 's2s-secret',
      fetcher,
      cache,
    });

    const ctx = { workspaceId: randomUUID(), externalWorkspaceId: 'ws-p01', appUserId: 'user-p01' };

    // Submit WITHOUT passing `input.model` (same call shape as media-generate worker on cold cache).
    const r1 = await gateway.submitTask(ctx, {
      jobId: randomUUID(),
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'seedream-5.5',
      prompt: 'anime racing character sheet',
      parameters: { aspect_ratio: '1:1', resolution: '1K' },
      inputs: [],
    });
    const r2 = await gateway.submitTask(ctx, {
      jobId: randomUUID(),
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'gpt-image-2.6-flare',
      prompt: 'isometric pixel tavern',
      parameters: { aspect_ratio: '16:9', resolution: '2K' },
      inputs: [],
    });

    assert.equal(r1.remoteTaskId, 'mit_1');
    assert.equal(r2.remoteTaskId, 'mit_2');
    assert.deepEqual(submittedPayloads[0].body.output, { aspect_ratio: '1:1', resolution: '1K' });
    assert.equal(submittedPayloads[0].body.aspect_ratio, undefined);
    assert.equal(submittedPayloads[0].body.resolution, undefined);
    assert.deepEqual(submittedPayloads[1].body.output, { aspect_ratio: '16:9', resolution: '2K' });
  });

  it('treats unknown intermediate poll status as running instead of throwing', async () => {
    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      fetcher: async () => Response.json({ task_id: 'vid_future_1', status: 'post_processing' }),
    });
    const res = await gateway.pollTask(
      { workspaceId: randomUUID() },
      { modality: 'video', remoteTaskId: 'vid_future_1' },
    );
    assert.equal(res.status, 'running');
    assert.equal(res.remoteTaskId, 'vid_future_1');
  });

  it('invalidates catalog cache on model_not_found and serves stale last-good models on transient 503', async () => {
    const cache = createMemoryCache();
    let catalogFails503 = false;
    let catalogCalls = 0;

    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/media/models')) {
        catalogCalls += 1;
        if (catalogFails503) {
          return Response.json({ error: { code: 'service_unavailable' } }, { status: 503 });
        }
        return Response.json({
          models: [{ model: 'flux-pro', kind: 'image', enabled: true }],
        });
      }
      if (url.endsWith('/api/v1/media/images/generations')) {
        return Response.json(
          { error: { code: 'model_not_found', message: 'Unknown or unavailable model' } },
          { status: 400 },
        );
      }
      return new Response(null, { status: 404 });
    };

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      retryBaseDelayMs: 1,
      fetcher,
      cache,
    });

    const ctx = { workspaceId: randomUUID(), externalWorkspaceId: 'ws-swr', appUserId: 'u-swr' };
    const initial = await gateway.listMediaModels(ctx);
    assert.equal(initial.length, 1);
    assert.equal(catalogCalls, 1);

    // Clear Redis cache and simulate transient 503 -> SWR serves last-good live catalog.
    cache.store.clear();
    catalogFails503 = true;
    const swr = await gateway.listMediaModels(ctx);
    assert.equal(swr.length, 1);
    assert.equal(swr[0].modelId, 'flux-pro');

    // Now simulate a cached model retired server-side: AMR returns 400 model_not_found,
    // which invalidates BOTH Redis cache and local last-good cache.
    catalogFails503 = false;
    await gateway.listMediaModels(ctx, { refresh: true });
    await assert.rejects(
      () =>
        gateway.submitTask(ctx, {
          jobId: randomUUID(),
          modality: 'image',
          mode: 'text-to-image',
          modelId: 'flux-pro',
          prompt: 'hello',
          parameters: {},
          inputs: [],
        }),
      (err: unknown) => err instanceof GatewayError && err.code === 'model_not_found',
    );
    assert.ok(cache.deleted.length >= 1);

    // Verify local last-good cache was also evicted (subsequent 503 surfaces 503 instead of stale flux-pro).
    catalogFails503 = true;
    await assert.rejects(
      () => gateway.listMediaModels(ctx),
      (err: unknown) => err instanceof GatewayError && err.status === 503,
    );
  });

  it('preserves structured MediaErrorCategory on GatewayError for tenant_concurrency vs provider_capacity vs policy_blocked', async () => {
    const makeGateway = (status: number, code: string) =>
      new OpenDesignModelGateway({
        apiUrl: 'https://amr.example.test',
        linkUrl: 'https://link.example.test',
        internalToken: 's2s-secret',
        fetcher: async () => Response.json({ error: { code } }, { status }),
      });

    const ctx = { workspaceId: randomUUID() };
    const baseInput = {
      jobId: randomUUID(),
      modality: 'video' as const,
      mode: 'text-to-video' as const,
      modelId: 'wan-2.7',
      prompt: 'test',
      parameters: {},
      inputs: [],
    };

    await assert.rejects(
      () => makeGateway(429, 'concurrency_limit_exceeded').submitTask(ctx, baseInput),
      (err: unknown) => err instanceof GatewayError && err.category === 'tenant_concurrency',
    );
    await assert.rejects(
      () => makeGateway(503, 'upstream_capacity_unavailable').submitTask(ctx, baseInput),
      (err: unknown) => err instanceof GatewayError && err.category === 'provider_capacity',
    );
    await assert.rejects(
      () => makeGateway(400, 'content_policy_violation').submitTask(ctx, baseInput),
      (err: unknown) => err instanceof GatewayError && err.category === 'policy_blocked',
    );
  });

  it('rejects OPENDESIGN_DEV_BEARER_TOKEN in production or oidc mode and permits it only in development + AUTH_MODE=dev', () => {
    const baseEnv = {
      WORKER_ROLE: 'api',
      APP_PRODUCT: 'opengame',
      APP_PUBLIC_ORIGIN: 'http://127.0.0.1:4180',
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
      REDIS_URL: 'redis://127.0.0.1:6379',
      MODEL_GATEWAY_MODE: 'opendesign',
      OPENDESIGN_DEV_BEARER_TOKEN: 'dev_bearer_token_for_local_testing',
    };

    assert.throws(
      () => parseConfig({ ...baseEnv, NODE_ENV: 'production', AUTH_MODE: 'dev', ALLOW_INSECURE_DEV_AUTH: 'true' }),
      /OPENDESIGN_DEV_BEARER_TOKEN/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...baseEnv,
          NODE_ENV: 'development',
          AUTH_MODE: 'oidc',
          OIDC_ISSUER: 'https://idp.example.test',
          OIDC_CLIENT_ID: 'client',
          SESSION_SECRET: '0'.repeat(32),
        }),
      /OPENDESIGN_DEV_BEARER_TOKEN/,
    );

    const devConfig = parseConfig({
      ...baseEnv,
      NODE_ENV: 'development',
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: 'true',
    });
    assert.equal(devConfig.OPENDESIGN_DEV_BEARER_TOKEN, 'dev_bearer_token_for_local_testing');
  });

  it('P0-3 & P1 regressions: cloud openmotion_assets schema accepts video reference roles and maps policy_blocked errors cleanly', async () => {
    // 1. Validate first_frame / last_frame / reference roles on cloud openmotion_assets tool schema
    assert.doesNotThrow(() =>
      validateInput(assetLibraryTool.inputSchema, {
        action: 'generate',
        requestId: randomUUID(),
        modality: 'video',
        model: 'opendesign:happywan-lite',
        prompt: 'gentle camera push-in',
        references: [
          { assetId: randomUUID(), versionId: randomUUID(), role: 'first_frame' },
          { assetId: randomUUID(), versionId: randomUUID(), role: 'last_frame' },
        ],
      }),
    );

    // 2. Policy error message uses safety-policy message via code or SDK category fallback (not generic provider_error)
    assert.match(normalizeGatewayErrorMessage('content_policy_violation'), /safety policy/i);
    assert.match(normalizeGatewayErrorMessage('novel_nsfw_vendor_code', 400, 'policy_blocked'), /safety policy/i);

    // 2b. #947 Tracking v2 parity: bare HTTP_429 / generic rate_limited MUST stay failureCategory='upstream'
    // even when SDK classifies status=429 as category='tenant_concurrency'; explicit tenant concurrency stays 'user';
    // novel unlisted codes still benefit from SDK category fallback.
    assert.deepEqual(
      classifyMediaGenerationFailure('rate_limited', 'upstream', false, {
        upstreamCode: 'http_429',
        category: 'tenant_concurrency',
      }),
      { failureStage: 'upstream', failureCode: 'rate_limited', failureCategory: 'upstream' },
    );
    assert.deepEqual(
      classifyMediaGenerationFailure('tier_limit_exceeded', 'upstream', false, {
        upstreamCode: 'tier_limit_exceeded',
        category: 'tenant_concurrency',
      }),
      { failureStage: 'upstream', failureCode: 'rate_limited', failureCategory: 'user' },
    );
    assert.deepEqual(
      classifyMediaGenerationFailure('novel_vendor_moderation_xyz', 'upstream', false, {
        category: 'policy_blocked',
      }),
      { failureStage: 'upstream', failureCode: 'policy_blocked', failureCategory: 'policy' },
    );

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      fetcher: async () =>
        Response.json({
          task_id: 'mit_policy_1',
          status: 'failed',
          error: { code: 'content_policy_violation', message: 'blocked' },
        }),
    });
    const polled = await gateway.pollTask(
      { workspaceId: randomUUID() },
      { modality: 'image', remoteTaskId: 'mit_policy_1' },
    );
    assert.equal(polled.status, 'failed');
    assert.equal(polled.error?.category, 'policy_blocked');
    assert.match(polled.error?.message ?? '', /safety policy/i);
  });

  it('S2S uploadReference sends internal + tenant headers ONLY to API hops and NEVER leaks them to presigned storage PUT', async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const toLowerHeaders = (raw: HeadersInit | undefined): Record<string, string> => {
      const out: Record<string, string> = {};
      new Headers(raw).forEach((v, k) => {
        out[k.toLowerCase()] = v;
      });
      return out;
    };

    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      seen.push({ url, method, headers: toLowerHeaders(init.headers) });

      if (url.endsWith('/api/v1/media/uploads') && method === 'POST') {
        return Response.json({
          asset_id: 'ast_s2s_iso_1',
          upload_url: 'https://r2-presigned.storage.test/bucket/ast_s2s_iso_1?X-Amz-Signature=abc',
          upload_expires_in_seconds: 300,
        });
      }
      if (url.startsWith('https://r2-presigned.storage.test/') && method === 'PUT') {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith('/api/v1/media/uploads/ast_s2s_iso_1/commit') && method === 'POST') {
        return Response.json({ asset_id: 'ast_s2s_iso_1', status: 'ready' });
      }
      return new Response(null, { status: 404 });
    };

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-top-secret-token',
      fetcher,
    });

    const res = await gateway.uploadReference(
      {
        workspaceId: randomUUID(),
        externalWorkspaceId: 'ws_tenant_42',
        externalUserId: 'usr_99',
        amrWorkspaceMemberId: 'mem_77',
        amrWorkspaceRole: 'admin',
        amrWorkspaceLifecycleState: 'active',
      },
      {
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mimeType: 'image/png',
        idempotencyKey: 'job-ref-upload-1',
      },
    );

    assert.equal(res.remoteAssetId, 'ast_s2s_iso_1');
    assert.equal(seen.length, 3);

    const [presignCall, putCall, commitCall] = seen;
    // API presign & commit MUST receive internal token, tenant 4-tuple, user header, and Idempotency-Key (never Bearer)
    for (const apiCall of [presignCall, commitCall]) {
      assert.equal(apiCall.headers['x-internal-token'], 's2s-top-secret-token');
      assert.equal(apiCall.headers['x-vela-workspace-id'], 'ws_tenant_42');
      assert.equal(apiCall.headers['x-workspace-team-id'], 'ws_tenant_42');
      assert.equal(apiCall.headers['x-workspace-member-id'], 'mem_77');
      assert.equal(apiCall.headers['x-opendesign-user-id'], 'usr_99');
      assert.equal(apiCall.headers['authorization'], undefined);
      assert.ok(apiCall.headers['idempotency-key']);
    }

    // Presigned storage PUT MUST NEVER receive ANY auth, internal token, tenant, or idempotency header
    assert.equal(putCall.headers['authorization'], undefined);
    assert.equal(putCall.headers['x-internal-token'], undefined);
    assert.equal(putCall.headers['x-vela-workspace-id'], undefined);
    assert.equal(putCall.headers['x-workspace-team-id'], undefined);
    assert.equal(putCall.headers['x-workspace-member-id'], undefined);
    assert.equal(putCall.headers['x-opendesign-user-id'], undefined);
    assert.equal(putCall.headers['idempotency-key'], undefined);
    assert.equal(putCall.headers['content-type'], 'image/png');
  });

  it('S2S downloadOutput sends auth/tenant headers on /content API hop and strips them on cross-origin 302 CDN hop', async () => {
    const apiSeen: Record<string, string>[] = [];
    const cdnSeen: Record<string, string>[] = [];
    const toLowerHeaders = (raw: HeadersInit | undefined): Record<string, string> => {
      const out: Record<string, string> = {};
      new Headers(raw).forEach((v, k) => {
        out[k.toLowerCase()] = v;
      });
      return out;
    };

    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith('https://amr.example.test/api/v1/media/videos/tasks/vid_9/content')) {
        apiSeen.push(toLowerHeaders(init.headers));
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.storage.test/videos/vid_9.mp4?sig=xyz' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const mediaStreamer = async (url: string, init: RequestInit): Promise<Response> => {
      cdnSeen.push(toLowerHeaders(init.headers));
      assert.equal(url, 'https://cdn.storage.test/videos/vid_9.mp4?sig=xyz');
      return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    };

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-dl-secret',
      fetcher,
      mediaStreamer,
    });

    const stream = await gateway.downloadOutput(
      {
        workspaceId: randomUUID(),
        externalWorkspaceId: 'ws_dl_1',
        externalUserId: 'usr_dl_1',
        amrWorkspaceMemberId: 'mem_dl_1',
      },
      { contentPath: '/api/v1/media/videos/tasks/vid_9/content' },
    );

    const bytes = Buffer.from(await new Response(stream).arrayBuffer());
    assert.deepEqual(bytes, Buffer.from([0x00, 0x00, 0x00, 0x18]));
    assert.equal(apiSeen.length, 1);
    assert.equal(cdnSeen.length, 1);

    // Same-origin /content hop gets internal + tenant headers
    assert.equal(apiSeen[0]['x-internal-token'], 's2s-dl-secret');
    assert.equal(apiSeen[0]['x-vela-workspace-id'], 'ws_dl_1');
    assert.equal(apiSeen[0]['x-opendesign-user-id'], 'usr_dl_1');

    // Cross-origin 302 CDN hop MUST receive ZERO auth / tenant headers
    assert.equal(cdnSeen[0]['authorization'], undefined);
    assert.equal(cdnSeen[0]['x-internal-token'], undefined);
    assert.equal(cdnSeen[0]['x-vela-workspace-id'], undefined);
    assert.equal(cdnSeen[0]['x-workspace-team-id'], undefined);
    assert.equal(cdnSeen[0]['x-workspace-member-id'], undefined);
    assert.equal(cdnSeen[0]['x-opendesign-user-id'], undefined);
  });

  it('submitTask preserves stable Idempotency-Key across retries and passes video first_frame / last_frame roles end-to-end', async () => {
    const requests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.endsWith('/api/v1/media/videos/tasks')) {
        const headers: Record<string, string> = {};
        new Headers(init.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        requests.push({
          headers,
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return Response.json({ task_id: 'vid_i2v_stable_1' }, { status: 202 });
      }
      return new Response(null, { status: 404 });
    };

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      fetcher,
    });

    const jobId = randomUUID();
    const ctx = { workspaceId: randomUUID(), externalWorkspaceId: 'ws_i2v' };
    const input = {
      jobId,
      modality: 'video' as const,
      mode: 'text-to-video' as const,
      modelId: 'happywan-lite',
      prompt: 'gentle camera push-in on ceramic cup',
      parameters: {},
      inputs: [
        { remoteAssetId: 'ast_first_frame_1', role: 'first_frame' as const },
        { remoteAssetId: 'ast_last_frame_2', role: 'last_frame' as const },
      ],
    };

    const first = await gateway.submitTask(ctx, input);
    const second = await gateway.submitTask(ctx, input);

    assert.equal(first.remoteTaskId, 'vid_i2v_stable_1');
    assert.equal(second.remoteTaskId, 'vid_i2v_stable_1');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].headers['idempotency-key'], jobId);
    assert.equal(requests[1].headers['idempotency-key'], jobId);
    assert.deepEqual(requests[0].body.images, [
      { asset_id: 'ast_first_frame_1', role: 'first_frame' },
      { asset_id: 'ast_last_frame_2', role: 'last_frame' },
    ]);
  });

  it('multi-pod ThrottleStateAdapter writes shared 429 cooldown into Redis cache so peer Pod B observes cooldown', async () => {
    const sharedCache = createMemoryCache();
    let podBCalls = 0;

    const catalogResponse = () =>
      Response.json({ models: [{ model: 'flux-pro', kind: 'image', enabled: true }] });

    const podAFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/media/models')) {
        return catalogResponse();
      }
      if (url.endsWith('/api/v1/media/images/generations')) {
        return Response.json(
          { error: { code: 'rate_limit_exceeded', message: 'Too many requests' } },
          { status: 429, headers: { 'retry-after': '1' } },
        );
      }
      return new Response(null, { status: 404 });
    };

    const podBFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/media/models')) {
        return catalogResponse();
      }
      if (url.endsWith('/api/v1/media/images/generations')) {
        podBCalls += 1;
        return Response.json({ task_id: 'mit_pod_b_ok' }, { status: 202 });
      }
      return new Response(null, { status: 404 });
    };

    const podA = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      fetcher: podAFetcher,
      cache: sharedCache,
    });
    const podB = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      fetcher: podBFetcher,
      cache: sharedCache,
    });

    const ctx = { workspaceId: randomUUID() };
    await assert.rejects(
      () =>
        podA.submitTask(ctx, {
          jobId: randomUUID(),
          modality: 'image',
          mode: 'text-to-image',
          modelId: 'flux-pro',
          prompt: 'rate limit trigger',
          parameters: {},
          inputs: [],
        }),
      (err: unknown) => err instanceof GatewayError && err.status === 429,
    );

    const throttleKeys = [...sharedCache.store.keys()].filter((k) => k.startsWith('om:gateway:throttle:'));
    assert.ok(throttleKeys.length >= 1, 'Pod A must persist shared throttle cooldown to Redis cache');
    const persisted = JSON.parse(sharedCache.store.get(throttleKeys[0])!) as {
      cooldownUntil: number;
      consecutive429s: number;
    };
    assert.ok(persisted.cooldownUntil > Date.now(), 'cooldownUntil must be in the future');
    assert.equal(persisted.consecutive429s, 1);

    // Pod B reads shared cooldown and succeeds after cooldown clears, clearing the shared throttle key on success.
    const startedAt = Date.now();
    const resB = await podB.submitTask(ctx, {
      jobId: randomUUID(),
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'flux-pro',
      prompt: 'peer pod call',
      parameters: {},
      inputs: [],
    });
    assert.equal(resB.remoteTaskId, 'mit_pod_b_ok');
    assert.equal(podBCalls, 1);
    assert.ok(Date.now() - startedAt >= 500, 'Pod B must honor Pod A shared 429 cooldown before dispatching');
    assert.ok(sharedCache.deleted.includes(throttleKeys[0]), 'Pod B success must clear shared throttle key');
  });

  it('SWR catalog fallback never masks 401/403 authorization failures with stale cached models', async () => {
    const cache = createMemoryCache();
    let failStatus: number | null = null;

    const fetcher: typeof fetch = async (input) => {
      if (String(input).includes('/api/v1/media/models')) {
        if (failStatus) {
          return Response.json({ error: { code: failStatus === 401 ? 'unauthorized' : 'forbidden' } }, { status: failStatus });
        }
        return Response.json({ models: [{ model: 'flux-pro', kind: 'image', enabled: true }] });
      }
      return new Response(null, { status: 404 });
    };

    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      fetcher,
      cache,
    });

    const ctx = { workspaceId: randomUUID(), externalWorkspaceId: 'ws-auth-guard', appUserId: 'u-auth-guard' };
    const seeded = await gateway.listMediaModels(ctx);
    assert.equal(seeded.length, 1);

    cache.store.clear();
    failStatus = 401;
    await assert.rejects(
      () => gateway.listMediaModels(ctx),
      (err: unknown) => err instanceof GatewayError && err.status === 401,
    );

    failStatus = 403;
    await assert.rejects(
      () => gateway.listMediaModels(ctx),
      (err: unknown) => err instanceof GatewayError && err.status === 403,
    );
  });

  it('retries wrapped transient transport drops (ECONNRESET / ETIMEDOUT) across catalog reads and task polling', async () => {
    let listAttempts = 0;
    let pollAttempts = 0;
    const gateway = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      internalToken: 's2s-secret',
      retryBaseDelayMs: 1,
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/media/models')) {
          listAttempts += 1;
          if (listAttempts === 1) {
            throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
          }
          return Response.json({
            models: [{ model: 'seedream-5.5', label: 'Seedream 5.5', kind: 'image', enabled: true }],
          });
        }
        if (url.includes('/api/v1/media/images/tasks/mit_retry_1')) {
          pollAttempts += 1;
          if (pollAttempts === 1) {
            throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
          }
          return Response.json({ task_id: 'mit_retry_1', status: 'running' });
        }
        return new Response(null, { status: 404 });
      },
    });

    const ctx = { workspaceId: 'ws-retry', externalWorkspaceId: 'ext-ws-retry' };
    const models = await gateway.listMediaModels(ctx);
    assert.equal(listAttempts, 2);
    assert.equal(models.length, 1);
    assert.equal(models[0].modelId, 'seedream-5.5');

    const polled = await gateway.pollTask(ctx, { modality: 'image', remoteTaskId: 'mit_retry_1' });
    assert.equal(pollAttempts, 2);
    assert.equal(polled.status, 'running');
  });

  it('Hono /motion-api/media-sdk BFF mount exposes only read-only query routes with assets:read scope and blocks mutation bypasses', async () => {
    const sharedCache = createMemoryCache();
    const estimateBodies: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
    let taskSubmitHits = 0;
    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      if (url.includes('/api/v1/media/models')) {
        return Response.json({
          models: [{ model: 'seedream-5.5', label: 'Seedream 5.5', kind: 'image', enabled: true }],
        });
      }
      if (url.includes('/api/v1/media/voices')) {
        return Response.json({ voices: [{ voice_id: 'v1', name: 'V1' }] });
      }
      if (url.endsWith('/api/v1/media/pricing/estimate')) {
        estimateBodies.push({
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
          headers,
        });
        return Response.json({ credits: 200, exact: true, is_estimate: false });
      }
      if (url.endsWith('/api/v1/media/images/generations')) {
        taskSubmitHits += 1;
        return Response.json({ task_id: 'mit_should_never_happen' }, { status: 202 });
      }
      return new Response(null, { status: 404 });
    };

    const makePodApp = (getAuth: () => { workspaceId: string; scopes: string[] }) => {
      const gw = new OpenDesignModelGateway({
        apiUrl: 'https://amr.example.test',
        linkUrl: 'https://link.example.test',
        internalToken: 's2s-secret',
        fetcher,
        cache: sharedCache,
      });
      const app = new Hono<AuthEnv>();
      app.use('/motion-api/media-sdk/*', async (c, next) => {
        const { workspaceId: ws, scopes } = getAuth();
        c.set('auth', {
          userId: `user-${ws}`,
          workspaceId: ws,
          externalWorkspaceId: `ext-${ws}`,
          externalUserId: `ext-u-${ws}`,
          role: 'viewer',
          scopes,
        } as unknown as AuthEnv['Variables']['auth']);
        await next();
      });
      app.route(
        '/motion-api/media-sdk',
        createMediaSdkRoutes({ gateway: gw, basePath: '/motion-api/media-sdk', livePublicCatalog: false }),
      );
      return app;
    };

    let currentAuth = { workspaceId: 'ws-tenant-a', scopes: ['assets:read'] };
    const podA = makePodApp(() => currentAuth);

    // 1. Read-only /estimate, /models, /voices succeed with assets:read and set private no-store cache headers
    const estRes = await podA.request('https://cloud.test/motion-api/media-sdk/estimate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'seedream-5.5',
        operation: 'edits',
        size: '2K',
        audio: 'on',
      }),
    });
    assert.equal(estRes.status, 200);
    assert.equal(estRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(estRes.headers.get('vary'), 'Cookie, Authorization');
    assert.deepEqual(await estRes.json(), { credits: 200, exact: true, isEstimate: false, range: false });
    assert.equal(estimateBodies[0].body.operation, 'edits');
    assert.equal(estimateBodies[0].body.size, '2K');
    assert.equal(estimateBodies[0].body.audio, 'on');
    assert.equal(estimateBodies[0].headers['x-internal-token'], 's2s-secret');
    assert.equal(estimateBodies[0].headers['x-workspace-team-id'], 'ext-ws-tenant-a');
    assert.equal(estimateBodies[0].headers['x-vela-workspace-id'], 'ext-ws-tenant-a');
    assert.equal(estimateBodies[0].headers['authorization'], undefined);

    const modelsRes = await podA.request('https://cloud.test/motion-api/media-sdk/models');
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get('cache-control'), 'private, no-store');

    const voicesRes = await podA.request('https://cloud.test/motion-api/media-sdk/voices');
    assert.equal(voicesRes.status, 200);

    // 2. Missing assets:read scope (e.g. projects:read only PAT) is rejected with 403 FORBIDDEN
    currentAuth = { workspaceId: 'ws-tenant-a', scopes: ['projects:read'] };
    const noScopeEst = await podA.request('https://cloud.test/motion-api/media-sdk/estimate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'seedream-5.5', size: '1K' }),
    });
    assert.equal(noScopeEst.status, 403);
    const noScopeModels = await podA.request('https://cloud.test/motion-api/media-sdk/models');
    assert.equal(noScopeModels.status, 403);

    // 3. Direct task / upload mutation routes are disabled (404) so paid generation cannot bypass /motion-api/models/generate
    currentAuth = { workspaceId: 'ws-tenant-a', scopes: ['assets:read', 'media:generate'] };
    const submitRes = await podA.request('https://cloud.test/motion-api/media-sdk/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modality: 'image', model: 'seedream-5.5', prompt: 'bypass attempt' }),
    });
    assert.equal(submitRes.status, 404);
    assert.equal(taskSubmitHits, 0);

    const uploadRes = await podA.request('https://cloud.test/motion-api/media-sdk/uploads', {
      method: 'POST',
      body: new FormData(),
    });
    assert.equal(uploadRes.status, 404);

    const pollRes = await podA.request('https://cloud.test/motion-api/media-sdk/tasks/image/mit_any');
    assert.equal(pollRes.status, 404);

    const cancelRes = await podA.request('https://cloud.test/motion-api/media-sdk/tasks/image/mit_any', {
      method: 'DELETE',
    });
    assert.equal(cancelRes.status, 404);

    // 4. Dev Bearer mode: must NOT inject internal workspaceId into X-Vela-Workspace-Id
    const bearerHeadersSeen: Array<Record<string, string>> = [];
    const bearerGw = new OpenDesignModelGateway({
      apiUrl: 'https://amr.example.test',
      linkUrl: 'https://link.example.test',
      bearerToken: 'dev-control-key',
      fetcher: async (_url, init) => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of new Headers(init?.headers).entries()) hdrs[k.toLowerCase()] = v;
        bearerHeadersSeen.push(hdrs);
        return new Response(
          JSON.stringify({ credits: 100, exact: true, is_estimate: false, range: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const devApp = new Hono<AuthEnv>();
    devApp.use('/cloud-api/media-sdk/*', async (c, next) => {
      c.set('auth', {
        userId: 'dev-user-1',
        workspaceId: 'local-internal-db-uuid',
        role: 'owner',
        scopes: ['assets:read'],
      } as unknown as AuthEnv['Variables']['auth']);
      await next();
    });
    devApp.route(
      '/cloud-api/media-sdk',
      createMediaSdkRoutes({ gateway: bearerGw, basePath: '/cloud-api/media-sdk', livePublicCatalog: false }),
    );
    const devEstRes = await devApp.request('https://cloud.test/cloud-api/media-sdk/estimate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'seedream-5.5', size: '1K' }),
    });
    assert.equal(devEstRes.status, 200);
    assert.equal(bearerHeadersSeen[0].authorization, 'Bearer dev-control-key');
    assert.equal(bearerHeadersSeen[0]['x-vela-workspace-id'], undefined);
  });
});
