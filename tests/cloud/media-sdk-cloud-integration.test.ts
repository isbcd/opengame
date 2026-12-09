import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/infra/config.ts';
import { assetLibraryTool } from '../../shared/cloud-asset-tools.ts';
import { validateInput } from '../../shared/phase1-tools.ts';
import { GatewayError, normalizeGatewayErrorMessage } from '../../src/services/model-gateway.ts';
import { OpenDesignModelGateway, type ModelCatalogCache } from '../../src/services/opendesign-adapter.ts';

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

describe('Cloud OpenDesignModelGateway (@opendesignai/media-sdk integration)', () => {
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

    // Now model_not_found invalidates BOTH Redis cache and local last-good cache.
    catalogFails503 = false;
    await gateway.listMediaModels(ctx, { refresh: true });
    await assert.rejects(
      () =>
        gateway.submitTask(ctx, {
          jobId: randomUUID(),
          modality: 'image',
          mode: 'text-to-image',
          modelId: 'retired-model',
          prompt: 'hello',
          parameters: {},
          inputs: [],
        }),
      (err: unknown) => err instanceof GatewayError && err.code === 'model_not_found',
    );
    assert.ok(cache.deleted.length >= 1);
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
});
