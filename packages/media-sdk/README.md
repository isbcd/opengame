# `@opendesignai/media-sdk`

Unified, zero-dependency multimodal Media SDK for **OpenDesign / AMR** (`https://amr-api.open-design.ai`) covering **Image, Video, Audio (Speech / Music / SFX), 3D, and World** across **Cloud / Edge**, **OpenGame Local (Desktop / CLI / MCP)**, and **future OpenDesign products**.

## Architecture

| Subpath | Runtime | Contents |
| --- | --- | --- |
| `@opendesignai/media-sdk` | Neutral (Cloud, Edge/Workers, Browser, Deno, Bun, Node 20+) | Full client (`images`, `videos`, `audio`, `threeD`, `worlds`, `uploads`, `models`, `pricing`, `assets`), streaming uploads, 7-category error taxonomy, Durable Delivery primitives (`StagingStore`, `DeliverySink`, `deliverRemoteOutput`, `recoverDelivery`), and unified capability/schema engine. Zero `node:*` imports. |
| `@opendesignai/media-sdk/agent-tools` | Neutral (zero `node:*`) | Light Agent / Pilot / Super Agent toolset (`createMediaAgentTools`): structured `listModels` (`ok` / `filter_empty` / `no_entitlement`), unified 5-modality `generate` with optional Durable Delivery, and idempotent `recoverDelivery`. |
| `@opendesignai/media-sdk/server` | Neutral (Node 20+, Edge/Workers, Next.js, Hono) | Paired Web Fetch BFF handler (`createMediaServerHandler`): exposes `/models`, `/voices`, `/estimate`, streaming `/uploads`, validated idempotent `/tasks`, `GET`/`DELETE /tasks/:modality/:taskId`, `POST /tasks/:modality/:taskId/recover`, optional `backgroundDelivery` server watcher with single-flight delivery deduplication, and Range-safe `/content` streaming proxy with tenant-scoped TTL cache & expired-URL auto-refresh. Zero `node:*` imports. |
| `@opendesignai/media-sdk/browser` | Browser / Neutral (zero `node:*`, zero React) | Framework-agnostic frontend SDK (`createMediaFrontendClient`, `createMediaFormController`, `createMediaTaskController`): automatic cross-field parameter linkage (`aspect_ratio` ↔ `resolution`, video duration/roles, music seconds/ms, 3D ops), concurrent multi-task queue (`tasks[]`), anti-double-click deduplication, file upload orchestration, polling, multi-task page-refresh recovery, remote cancel & delivery recovery, and unified `uiAction` error taxonomy (`concurrency_limit` distinct from `wait_and_retry`). |
| `@opendesignai/media-sdk/react` | React 18 / 19 (optional peer `react`, zero `node:*`) | Idiomatic React hooks (`useMediaGenerator`, `useMediaCatalog`, `useMediaForm`, `useMediaTask`, `useMediaVoices`, `useMediaEstimate`, `useMediaFrontendClient`) built on `useSyncExternalStore` for zero-hardcode frontend pages. |
| `@opendesignai/media-sdk/capabilities` | Neutral (zero `node:*`) | Standalone AMR capability normalizer, UI & Agent/MCP parameter discovery, baked-in synced AMR snapshot (all 24 models), live `/api/v1/public/media/catalog` client with TTL cache & offline fallback, and opt-in `prepareModelParameters` / `validateModelParameters`. |
| `@opendesignai/media-sdk/registry` | Neutral (zero `node:*`) | Pure-data, deeply frozen AMR fallback registry (`createMediaRegistry`, `loadRemoteMediaRegistry`) with strict `server-wins` semantics. |
| `@opendesignai/media-sdk/node` | Node.js 20+ | `createNodeHttpFetch`, `createNodeMediaClient`, `toNodeMediaHandler` (bridges `./server` onto `node:http` / Express / Fastify), `uploadFile`, atomic resumable `downloadToFile` (HTTP `206 Range` resume + structured targets & same-origin auto-auth). |
| `@opendesignai/media-sdk/types` | Types-only | Pure TypeScript contracts. |

## Core Capabilities

- **All 5 Modalities & Endpoints**:
  - **Images**: `generate`, `edit` (with automatic `images`, `mask`, `markup` upload), `submit`, `submitEdit`, `getTask`, `cancel` (`DELETE`), `wait`, `resume`, `downloadAll`, arbitrary native parameter passthrough.
  - **Videos**: `generate`, `submit`, `getTask`, `wait`, `resume`, `downloadContent`, `downloadLastFrame`, multi-image roles (`first_frame` | `last_frame` | `reference`), video/audio references, `omniReferenceTaskType`, `watermark`, `outputFormat`, `returnLastFrame`.
  - **Audio**: `speech` (preserves word/character alignment timestamps in `result`), `music` (`durationSeconds -> music_length_ms`), `soundEffects`, `getTask`, `wait`, `resume`.
  - **3D & Worlds**: `/3d/tasks` & `/worlds/tasks`, `~` task IDs, shared `createDeadline()`, multi-artifact `downloadArtifact` / `downloadAllArtifacts`.
  - **Uploads, Assets & Pricing**: 3-step presigned upload with magic-byte MIME sniffing, zero-buffer **streaming uploads** (`ReadableStream`, `AsyncIterable`, and replayable `createStream` factories with `duplex: 'half'` and Node `drain` backpressure), HTTP 413 `prepareUpload` recovery, SSRF-safe downloads stripping `Authorization` on cross-origin 302 redirects, explicit `assets.delete(assetId)` cleanup, `maxResponseBytes` response caps, and server-authoritative `pricing.estimate()`.
- **Error Attribution Taxonomy & Forward-Compatible Task Polling**:
  - Every `MediaSdkError` exposes `category: MediaErrorCategory` (`tenant_concurrency` | `provider_capacity` | `user_input` | `policy_blocked` | `auth_or_billing` | `delivery_failed` | `infra_error`) via `classifyMediaErrorCategory()`, serialized in `toJSON()` and surfaced on `MediaTelemetryEvent.errorCategory`.
  - Unknown intermediate AMR task statuses gracefully emit `{ phase: 'generating', status, unknownStatus: true }` and continue polling until terminal or deadline instead of failing prematurely.
  - `model_not_found` / `model_unavailable` failures automatically invalidate the origin's cached public catalog so subsequent lookups refresh.
- **Durable Delivery (`StagingStore`, `DeliverySink`, `deliverRemoteOutput`, `recoverDelivery`)**:
  - Stages `remote_succeeded` + `taskId` + `RemoteTaskOutput` BEFORE invoking downstream delivery under an independent `deliveryTimeoutMs` (default 120s).
  - Delivery failures preserve `taskId`, `remoteOutput`, and `deliveryRecord` (`remoteTerminal: true`, `category: 'delivery_failed'`) so `recoverDelivery()` idempotently completes delivery without ever re-submitting paid remote generation.
- **Light Agent Adapter (`@opendesignai/media-sdk/agent-tools`)**:
  - Runtime-neutral `createMediaAgentTools(client, defaults?)` for Pilot / Super Agent with `listModels` (distinguishing `ok`, `filter_empty`, and `no_entitlement`), unified 5-modality `generate`, and idempotent `recoverDelivery`.
- **Multi-Tenant Auth, Workspace Routing & Attribution**:
  - Flexible `auth` providers: bearer string, async callback `() => string`, `{ kind: 'bearer', token }`, `{ kind: 'internal', internalToken, headers }`, `{ kind: 'none' }`, and context-aware `(ctx: { scopeKey?, headers?, url, method }) => ...` plus per-request `auth` overrides.
  - `workspaceId` forwards `X-Vela-Workspace-Id` on AMR API calls (and never leaks to third-party storage/CDN hosts).
  - `attribution: { sourceProduct, jobId? }` with `deterministicAttributionUuid(seed)` attaches reproducible product/job attribution metadata across retries.
- **Submit Retry Policy & Concurrency Queue (`submitRetryPolicy`, `submitRetry`, `concurrency`)**:
  - `submitRetryPolicy`: `'conservative'` (default) or `'aggressive'`, with fine-grained `submitRetry: { maxBusyRetries, ... }` controls. `client.config` exposes resolved `origin`, `baseUrl`, `mediaApiBase`, and `submitRetryPolicy`.
  - Built-in FIFO + priority queue with per-tenant `scopeKey` isolation (Free user bursts never starve Pro users), dynamic billing limit override (`limit` > `plan` tier table `free=3 / go=10 / plus=20 / pro=30 / max=30`), per-modality & per-model caps, `AbortSignal` queue cancellation, and AIMD 429 cooldown + pre-`taskId` requeue (never requeues after a remote `taskId` exists).
  - Single-process apps work out of the box in memory; multi-instance Cloud backends can plug in a 2-method Redis/DB `leaseAdapter` (`tryAcquire` / `release`).
- **Unified Capability & Schema Engine (Never Calls Deprecated `expand=schema`)**:
  - Combines live authenticated `GET /api/v1/media/models?include_audio=true` (ADR 0005), live/cached public `GET /api/v1/public/media/catalog`, a deterministically synced frozen snapshot (`npm run sync:amr`), and the extensible fallback registry under strict **`server-wins`** precedence.
  - Normalizes ALL 5 modalities into ONE strongly typed `NormalizedMediaModel` (`inputs`, `limits`, `pricing`, `fields`, `image`, `video`, `audio`, `spatial`).
  - Handles AMR quirks automatically: asymmetric image `profiles` (`generations` vs `edits`), operation-scoped image params (`mask_asset_id`, `markup_asset_id`, `task`), `happywan` dirty `-1` duration scrubbing, `wan-2.7`/`magi-2` always-on native audio, `wan-2.7`/`seedance` first-frame adaptive ratio, nested `audio_params` / `voice_settings`, and 3D per-operation schemas (`hy-3d-3.6` 10 ops / 27 params, `tripo-3.0` 14 ops, `worldlabs-atlas` 6 ops).
  - Decouples discovery & opt-in preflight (`prepareModelParameters`, `validateModelParameters`, `assertValidModelParameters`) from transport `submit()` / `resume()`, so legacy tasks and brand-new AMR server parameters are never falsely rejected.

## Quick Start

### 1. Cloud / Edge / Serverless

```ts
import {
  createMediaClient,
  deterministicAttributionUuid,
  getModelFields,
  validateModelParameters,
} from '@opendesignai/media-sdk';

const client = createMediaClient({
  auth: process.env.OPENDESIGN_API_KEY!,
  workspaceId: 'ws_123', // forwarded as X-Vela-Workspace-Id
  attribution: {
    sourceProduct: 'opengame',
    jobId: deterministicAttributionUuid('build:level-1:hero-shop'),
  },
  submitRetryPolicy: 'conservative', // default ('conservative' | 'aggressive')
  submitRetry: { maxBusyRetries: 2 },
  maxResponseBytes: 64 * 1024 * 1024,
});

// Inspect normalized config (`origin`, `baseUrl`, `mediaApiBase`, `submitRetryPolicy`)
console.log(client.config.mediaApiBase, client.config.submitRetryPolicy);

// Live authenticated models + unified schemas, pricing, limits & fields
const models = await client.models.listNormalized({ livePublicCatalog: true });
const flare = models.find(m => m.model === 'gpt-image-2.6-flare')!;
const editFields = getModelFields(flare, { mode: 'edit' });

// Opt-in preflight validation before queueing
const check = validateModelParameters(flare, { aspect_ratio: '16:9', resolution: '2K', output_format: 'png' });
if (!check.ok) throw new Error(check.issues.map(i => i.message).join('; '));

const result = await client.images.generate({
  model: 'gpt-image-2.6-flare',
  prompt: 'Isometric cozy game shop, crisp daylight',
  aspectRatio: '16:9',
  resolution: '2K',
  parameters: { output_format: 'png' },
});
const stream = await client.openDownloadStream(result.assets[0].url);
```

### 2. Multi-Tenant Auth, Workspace, Attribution & Asset Cleanup

`auth` supports single-tenant tokens, internal service credentials, unauthenticated mode, dynamic context callbacks, and per-request overrides:

```ts
import { createMediaClient, deterministicAttributionUuid } from '@opendesignai/media-sdk';

// 1. Bearer token forms
createMediaClient({ auth: 'sk_live_...' });
createMediaClient({ auth: async () => getAccessToken() });
createMediaClient({ auth: { kind: 'bearer', token: 'sk_live_...' } });

// 2. Internal service-to-service / gateway auth
const internalClient = createMediaClient({
  baseUrl: process.env.AMR_INTERNAL_URL,
  auth: {
    kind: 'internal',
    internalToken: process.env.AMR_INTERNAL_TOKEN!,
    headers: { 'X-Caller-Service': 'opengame-cloud' },
  },
  workspaceId: 'ws_default',
  attribution: { sourceProduct: 'opengame-cloud' },
  submitRetryPolicy: 'aggressive',
  submitRetry: { maxBusyRetries: 6 },
  maxResponseBytes: 128 * 1024 * 1024,
});

// 3. Unauthenticated mode (e.g. public endpoints or injecting proxy)
createMediaClient({ auth: { kind: 'none' } });

// 4. Context-aware multi-tenant callback + per-request `auth` override
const multiTenantClient = createMediaClient({
  auth: async ({ scopeKey, headers, url, method }) => {
    const token = await lookupTenantToken(scopeKey, { headers, url, method });
    return { kind: 'bearer', token };
  },
});

const asset = await multiTenantClient.uploads.upload(pngBytes, {
  auth: { kind: 'bearer', token: tenantToken }, // per-request auth override
});

await multiTenantClient.images.edit({
  model: 'gpt-image-2.6-flare',
  prompt: 'Add warm evening lanterns',
  images: [{ assetId: asset.assetId }],
  scopeKey: 'user_42',
  workspaceId: 'ws_user_42',
  attribution: {
    sourceProduct: 'opengame',
    jobId: deterministicAttributionUuid('user_42:edit:1'),
  },
});

// Delete temporary uploaded/generated AMR assets when finished
await multiTenantClient.assets.delete(asset.assetId);
```

### 3. OpenGame Local / Desktop / CLI / MCP

```ts
import { createNodeMediaClient, downloadToFile, uploadFile } from '@opendesignai/media-sdk/node';
import { getModelFields, prepareModelParameters } from '@opendesignai/media-sdk/capabilities';

const client = createNodeMediaClient({
  auth: async () => getAccessToken(),
  onTaskSubmitted: cp => saveCheckpoint(cp),
});

// Restrict 3D discovery & clamp mesh polygons for Three.js browser consumers
const hy = await client.models.describe('hy-3d-3.6', { allowSnapshotFallback: true });
const threeJsFields = getModelFields(hy!, { operation: 'text_to_model', allowedSpatialFormats: ['GLB'] });
const prepared = prepareModelParameters(hy!, { face_count: 500_000 }, {
  operation: 'text_to_model',
  maxMeshFaces: 30_000,
});

const ref = await uploadFile(client, './concept.png');
const task = await client.threeD.generate({
  model: 'tripo-3.0',
  operation: 'image_to_model',
  images: [{ assetId: ref.assetId }],
  parameters: { pbr: true },
});

// Recommended: structured targets (`video`, `video-last-frame`, `3d`, `world`, `asset`)
// automatically resolve the AMR endpoint, attach auth on the API origin, strip auth on 302 CDN hops,
// and support atomic `.part` writes with HTTP 206 Range resume.
await downloadToFile(client, { kind: '3d', taskId: task.taskId }, './model.glb');
await downloadToFile(client, { kind: 'video', taskId: 'vid_task_123' }, './clip.mp4');
await downloadToFile(client, { kind: 'world', taskId: 'world_task_123', artifact: 'scene.spz' }, './scene.spz');
await downloadToFile(client, { kind: 'asset', assetId: ref.assetId }, './ref.png');

// Explicit URLs are also supported:
// - URLs under the exact `client.config.mediaApiBase` origin + path auto-authenticate by default.
// - Pass `{ authenticated: true }` (or `false`) to set authentication explicitly.
// - Third-party / CDN URLs never auto-authenticate and never receive `Authorization` across redirects.
await downloadToFile(
  client,
  `${client.config.mediaApiBase}/3d/tasks/${task.taskId}/content`,
  './model-by-url.glb',
  { authenticated: true },
);
```

### 4. Streaming Uploads, Error Categories, Durable Delivery & Agent Tools

```ts
import {
  classifyMediaErrorCategory,
  createMediaClient,
  createMemoryStagingStore,
  deliverRemoteOutput,
  extractRemoteTaskOutput,
  isMediaSdkError,
  recoverDelivery,
  type DeliverySink,
} from '@opendesignai/media-sdk';
import { createMediaAgentTools } from '@opendesignai/media-sdk/agent-tools';

const client = createMediaClient({ auth: process.env.OPENDESIGN_API_KEY! });

// 1. Zero-buffer streaming upload with replayable factory (safe PUT retries on transient 5xx/429)
const uploaded = await client.uploads.upload({
  createStream: () => openVideoChunkAsyncIterable(),
  byteLength: 42_000_000,
  mimeType: 'video/mp4',
  filename: 'gameplay.mp4',
});

// 2. Durable Delivery: stage remote_succeeded BEFORE sink delivery under an independent deliveryTimeoutMs
const stagingStore = createMemoryStagingStore<{ readonly shelfUrl: string }>();
const shelfSink: DeliverySink<{ readonly shelfUrl: string }> = {
  async deliver(ctx) {
    const stream = await ctx.openStream();
    try {
      const shelfUrl = await putStreamToShelf(stream.body!, { name: ctx.artifact.name, signal: ctx.signal });
      return { shelfUrl };
    } finally {
      stream.cleanup();
    }
  },
};

const result = await client.images.generate({ model: 'gpt-image-2.6-flare', prompt: 'Cozy tavern icon' });
const remoteOutput = extractRemoteTaskOutput(result, { mediaApiBase: client.config.mediaApiBase });
try {
  await deliverRemoteOutput(client, remoteOutput, {
    sink: shelfSink,
    stagingStore,
    deliveryTimeoutMs: 120_000,
  });
} catch (err) {
  if (isMediaSdkError(err) && err.category === 'delivery_failed' && err.remoteTerminal) {
    // Paid generation already succeeded — recover delivery idempotently without re-generating!
    await recoverDelivery(client, err.taskId!, { sink: shelfSink, stagingStore });
  }
}

// 3. Light neutral Agent / Pilot toolset (`@opendesignai/media-sdk/agent-tools`)
const tools = createMediaAgentTools(client, { sink: shelfSink, stagingStore });
const catalog = await tools.listModels({ modality: 'image', supportsTransparentBackground: true });
if (catalog.status === 'filter_empty') {
  console.log(catalog.hint, catalog.availableModalities);
} else if (catalog.status === 'no_entitlement') {
  console.log(catalog.errorCategory, catalog.reason);
}

const gen = await tools.generate({ modality: 'image', model: 'gpt-image-2.6-flare', prompt: 'Potion bottle' });
if (gen.status === 'delivery_failed' && gen.recoverable && gen.taskId) {
  await tools.recoverDelivery(gen.taskId);
}
```

### 5. Full-Stack Paired Integration (`./server` + `./browser` + `./react`)

Mount ONE backend handler and drop ONE React hook (or framework-agnostic browser controller) into any web product (Banana, HappyWan, OpenGame, new studio sites) — frontend developers never hardcode per-model schemas, parameter linkages, polling loops, or error-code switches.

> **URL Option Naming Note**: `createMediaClient({ baseUrl })` points at the upstream AMR origin; `createMediaServerHandler({ basePath })` sets the site BFF mount prefix (default `'/api/media'`); `createMediaFrontendClient({ endpoint })` / `useMediaGenerator({ endpoint })` points the browser at that BFF prefix.

```ts
// Backend (Node.js / Express / Next.js / Cloudflare Workers)
import http from 'node:http';
import { createNodeMediaClient, toNodeMediaHandler } from '@opendesignai/media-sdk/node';
import { createMediaServerHandler } from '@opendesignai/media-sdk/server';

const amr = createNodeMediaClient({ baseUrl: process.env.AMR_BASE_URL, auth: process.env.OPENDESIGN_API_KEY! });
const mediaHandler = createMediaServerHandler({
  client: amr,
  basePath: '/api/media',
  backgroundDelivery: true, // Keep saving paid outputs even if the user closes the browser tab
  resolveRequestContext: async req => ({ userId: getSessionUserId(req) }),
  assertTaskAccess: async (ctx, { taskId }) => verifyTaskOwner(ctx.userId, taskId),
  // 4th arg `helpers` exposes server-only `sources` & `openOutputStream(0)` (zero extra getTask RTT)
  onTaskSucceeded: async (ctx, snap, _req, helpers) => saveToAssetLibrary(ctx.userId, snap, helpers),
});

http.createServer(toNodeMediaHandler(mediaHandler)).listen(3000);
```

```tsx
// Frontend (React 18 / 19 — zero hardcoded model rules)
import { useMediaGenerator } from '@opendesignai/media-sdk/react';

export function ImageStudioPage() {
  const gen = useMediaGenerator({ endpoint: '/api/media', modality: 'image' });

  return (
    <div>
      {/* Models, fields, and cross-field linkages (e.g. 16:9 auto-resetting 2K -> 1K) stay live */}
      <button disabled={!gen.canSubmit || gen.isBusy} onClick={() => void gen.submit()}>
        {gen.phase === 'idle' ? 'Generate' : gen.phase}
      </button>
      {gen.uiAction === 'topup' && <TopUpBanner />}
      {gen.uiAction === 'upgrade' && <UpgradePlanBanner />}
      {gen.outputs[0] && <img src={gen.outputs[0].contentUrl} alt="Generated" />}
    </div>
  );
}
```

### 6. Syncing AMR Snapshot (`sync:amr`)

Keep the baked-in snapshot synced with live AMR production (and optional local `amr` repo for upcoming models) with one command:

```bash
npm run media-sdk:sync           # Refresh src/capabilities/snapshot.generated.ts
npm run media-sdk:sync:check     # CI drift check (exits non-zero if AMR drifted)
```
