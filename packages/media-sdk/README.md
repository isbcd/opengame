# `@opendesignai/media-sdk`

Unified, zero-dependency multimodal Media SDK for **OpenDesign / AMR** (`https://amr-api.open-design.ai`) covering **Image, Video, Audio (Speech / Music / SFX), 3D, and World** across **Cloud / Edge**, **OpenGame Local (Desktop / CLI / MCP)**, and **future OpenDesign products**.

## Architecture

| Subpath | Runtime | Contents |
| --- | --- | --- |
| `@opendesignai/media-sdk` | Neutral (Cloud, Edge/Workers, Browser, Deno, Bun, Node 20+) | Full client (`images`, `videos`, `audio`, `threeD`, `worlds`, `uploads`, `models`, `pricing`, `assets`) + unified capability/schema engine. Zero `node:*` imports. |
| `@opendesignai/media-sdk/capabilities` | Neutral (zero `node:*`) | Standalone AMR capability normalizer, UI & Agent/MCP parameter discovery, baked-in synced AMR snapshot (all 24 models), live `/api/v1/public/media/catalog` client with TTL cache & offline fallback, and opt-in `prepareModelParameters` / `validateModelParameters`. |
| `@opendesignai/media-sdk/registry` | Neutral (zero `node:*`) | Pure-data, deeply frozen AMR fallback registry (`createMediaRegistry`, `loadRemoteMediaRegistry`) with strict `server-wins` semantics. |
| `@opendesignai/media-sdk/node` | Node.js 20+ | `createNodeHttpFetch` (native `node:http`/`node:https`, 17-min `headersTimeout` bypassing undici's 300s cliff), `createNodeMediaClient`, `uploadFile`, atomic resumable `downloadToFile` (HTTP `206 Range` resume). |
| `@opendesignai/media-sdk/types` | Types-only | Pure TypeScript contracts. |

## Core Capabilities

- **All 5 Modalities & Endpoints**:
  - **Images**: `generate`, `edit` (with automatic `images`, `mask`, `markup` upload), `submit`, `submitEdit`, `getTask`, `cancel` (`DELETE`), `wait`, `resume`, `downloadAll`, arbitrary native parameter passthrough.
  - **Videos**: `generate`, `submit`, `getTask`, `wait`, `resume`, `downloadContent`, `downloadLastFrame`, multi-image roles (`first_frame` | `last_frame` | `reference`), video/audio references, `omniReferenceTaskType`, `watermark`, `outputFormat`, `returnLastFrame`.
  - **Audio**: `speech` (preserves word/character alignment timestamps in `result`), `music` (`durationSeconds -> music_length_ms`), `soundEffects`, `getTask`, `wait`, `resume`.
  - **3D & Worlds**: `/3d/tasks` & `/worlds/tasks`, `~` task IDs, shared `createDeadline()`, multi-artifact `downloadArtifact` / `downloadAllArtifacts`.
  - **Uploads, Assets & Pricing**: 3-step presigned upload with magic-byte MIME sniffing, HTTP 413 `prepareUpload` recovery, SSRF-safe downloads stripping `Authorization` on cross-origin 302 redirects, server-authoritative `pricing.estimate()`.
- **Multi-Tier Concurrency Queue & Adaptive Backpressure (`concurrency`)**:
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
import { createMediaClient, getModelFields, validateModelParameters } from '@opendesignai/media-sdk';

const client = createMediaClient({
  auth: process.env.OPENDESIGN_API_KEY!,
});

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

### 2. OpenGame Local / Desktop / CLI / MCP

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
await downloadToFile(client, `${client.config.mediaApiBase}/3d/tasks/${task.taskId}/content`, './model.glb', {
  authenticated: true,
});
```

### 3. Syncing AMR Snapshot (`sync:amr`)

Keep the baked-in snapshot synced with live AMR production (and optional local `amr` repo for upcoming models) with one command:

```bash
npm run media-sdk:sync           # Refresh src/capabilities/snapshot.generated.ts
npm run media-sdk:sync:check     # CI drift check (exits non-zero if AMR drifted)
```
