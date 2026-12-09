# `@opendesignai/media-sdk`

Runtime-agnostic multimodal media SDK for **OpenDesign / AMR** covering **Image, Video, Audio (Speech / Music / SFX), 3D, and World** generation.

Designed for all OpenDesign environments with **zero runtime dependencies**:
- **Cloud / Edge / Serverless / Browser** (`@opendesignai/media-sdk` — neutral bundle, zero `node:*` imports)
- **OpenGame Local Desktop, CLI & Node Backends** (`@opendesignai/media-sdk/node` — native `node:http`/`node:https` 17m transport bypassing undici's 300s `headersTimeout`, stat-verified `uploadFile`, atomic Range-resumable `downloadToFile`)
- **Optional Thin Transitional Registry** (`@opendesignai/media-sdk/registry` — deeply frozen pure-data fallbacks for speech voices & 3D/World metadata with external/remote JSON hot-override support)

---

## Subpath Exports

| Import | Runtime | Purpose |
|---|---|---|
| `@opendesignai/media-sdk` | Cloud / Edge / Browser / Node | Core client (`createMediaClient`), all 5 modalities, 3-step uploads, streaming downloads, structured `MediaSdkError`, magic-byte sniffer |
| `@opendesignai/media-sdk/node` | Node.js 20+ / Electron | `createNodeMediaClient`, `createNodeHttpFetch` (17m headers timeout), `uploadFile`, atomic Range-resumable `downloadToFile` |
| `@opendesignai/media-sdk/registry` | Cloud / Edge / Browser / Node | Optional `defaultAmrRegistry`, `createMediaRegistry({ overrides })`, `loadRemoteMediaRegistry(url)` |
| `@opendesignai/media-sdk/types` | TypeScript only | Public type definitions |

---

## Quickstart

### 1. Cloud / Edge / Serverless (Stateless)

```ts
import { createMediaClient } from '@opendesignai/media-sdk';

const media = createMediaClient({
  // Defaults to https://amr-api.open-design.ai
  // Static API key OR async dynamic bearer provider (e.g. OIDC / account token)
  auth: () => process.env.OPENDESIGN_API_KEY!,
  // Optional product attribution header for AMR telemetry
  headers: { 'X-Source-Product': 'my-product' },
});

// Discover live ADR 0005 catalog (never uses deprecated expand=schema)
const models = await media.models.list();

// Generate an image with output profile + native AMR parameters
const img = await media.images.generate({
  model: 'nano-banana-2',
  prompt: 'Isometric pixel-art alchemy workshop',
  aspectRatio: '16:9',
  resolution: '2K',
  parameters: { thinking_level: 'high', seed: 42 },
});

const file = await img.downloadAsset(); // { bytes, mimeType, extension }
```

### 2. OpenGame Local / Node Desktop & Backend (17m Transport + Disk Resume)

```ts
import {
  createNodeMediaClient,
  downloadToFile,
  uploadFile,
} from '@opendesignai/media-sdk/node';
import { defaultAmrRegistry } from '@opendesignai/media-sdk/registry';

const media = createNodeMediaClient({
  auth: async () => readAccountAccessToken(),
  registry: defaultAmrRegistry,
  verifyBeforeRetry: async () => assertSameSignedInAccount(),
  onTaskSubmitted: async checkpoint => {
    // Persist taskId immediately before polling so crashes never lose paid tasks
    await saveCheckpoint(checkpoint);
  },
});

const ref = await uploadFile(media, './concept.png');
const deadline = media.threeD.createPipelineDeadline(); // shared 15m budget

const mesh = await media.threeD.generate({
  model: 'hy-3d-3.6',
  operation: 'image_to_model',
  images: [{ assetId: ref.assetId }],
  parameters: { face_count: 25_000, enable_pbr: true, result_format: 'GLB' },
  deadlineAt: deadline,
});

// Atomic .part -> rename write with automatic HTTP Range (206) resume
await downloadToFile(
  media,
  { kind: '3d', taskId: mesh.taskId, artifact: 'mesh.glb' },
  './out/hero.glb',
);
```

### 3. Multi-Reference Video (First/Last Frame, Video & Audio Refs, Last-Frame Extract)

```ts
const video = await media.videos.generate({
  model: 'wan-3.0',
  prompt: 'Camera pushes smoothly through neon alley rain',
  images: [
    { input: firstFramePngBytes, role: 'first_frame' },
    { input: lastFramePngBytes, role: 'last_frame' },
  ],
  duration: 5,
  ratio: '16:9',
  resolution: '1080p',
  generateAudio: true,
  returnLastFrame: true,
});

const mp4 = await video.downloadContent();
const lastFrame = await video.downloadLastFrame();
```

### 4. Audio (Speech with Word Timestamps, Music, Sound Effects)

```ts
const speech = await media.audio.speech({
  model: 'byteplus-tts-2',
  voice: 'zh_female_vv_uranus_bigtts',
  text: 'Welcome to OpenGame!',
});
console.log(speech.result); // alignment timestamps returned beside audio asset

const bgm = await media.audio.music({
  model: 'elevenlabs-music-v2',
  prompt: 'Upbeat retro synthwave arcade loop',
  durationSeconds: 30,
});

const sfx = await media.audio.soundEffects({
  model: 'elevenlabs-sound-v3',
  text: 'Crisp metallic sword unsheathe',
  durationSeconds: 1.5,
  loop: false,
});
```

### 5. Durable Crash Resume (Never Double-Bill)

```ts
// Later, after process restart or disconnect:
const recovered = await media.threeD.resume(savedCheckpoint.taskId);
const glb = await recovered.downloadArtifact('mesh.glb');
```

### 6. Hot-Extending Registry Without Upgrading SDK

```ts
import { loadRemoteMediaRegistry } from '@opendesignai/media-sdk/registry';

const registry = await loadRemoteMediaRegistry('https://cdn.open-design.ai/media-registry.json');
const media = createMediaClient({ auth: token, registry });
```

---

## Key Reliability & Security Guarantees

- **Idempotency & No Double Billing**: Every submission and upload commit sends `Idempotency-Key` and safely recovers from HTTP 409 `request_in_progress`; `POST /uploads` is never auto-retried.
- **Credential & SSRF Hygiene**: Cross-origin 302 CDN redirects automatically strip `Authorization` and custom API headers; private/loopback/HTTP redirect targets are blocked by default (`allowPrivateUrls: false`); bearer tokens and signed URLs are redacted from error messages.
- **Zero Undici 300s Cliff**: `@opendesignai/media-sdk/node` uses native `node:http`/`node:https` with a 17-minute default headers timeout for 3D/video jobs and local bridge hops.
- **Structured Errors**: All failures throw `MediaSdkError` (cross-bundle safe via `isMediaSdkError()`) with `code`, `source`, `status`, `retryable`, `remoteTerminal`, `invalidParam`, `invalidReason`, `issues`, `retryAfterMs`, `taskId`, and `originalTaskId`.

## Development

```bash
npm run typecheck
npm run build
npm test
```
