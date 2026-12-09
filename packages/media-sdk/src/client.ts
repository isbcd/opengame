/**
 * Main runtime-agnostic client factory (`createMediaClient`).
 */

import { createClientContext, DEFAULT_TIMEOUTS, OFFICIAL_AMR_ORIGIN } from './http.ts';
import { createAudioNamespace } from './modalities/audio.ts';
import { createCatalogNamespaces } from './modalities/catalog.ts';
import { createImagesNamespace } from './modalities/image.ts';
import { createSpatialNamespace } from './modalities/spatial.ts';
import { createVideosNamespace } from './modalities/video.ts';
import type { MediaClientOptions, MediaModality } from './types.ts';
import { createUploadsNamespace } from './uploads.ts';

export function createMediaClient(options: MediaClientOptions) {
  const ctx = createClientContext(options);
  const uploads = createUploadsNamespace(ctx);
  const catalog = createCatalogNamespaces(ctx);
  const images = createImagesNamespace(ctx, uploads);
  const videos = createVideosNamespace(ctx, uploads);
  const audio = createAudioNamespace(ctx);
  const threeD = createSpatialNamespace(ctx, uploads, '3d');
  const worlds = createSpatialNamespace(ctx, uploads, 'world');

  return {
    config: Object.freeze({
      originBase: ctx.originBase,
      mediaApiBase: ctx.mediaApiBase,
      isOfficialOrigin: ctx.isOfficialOrigin,
      idempotentRetries: ctx.idempotentRetries,
      allowPrivateUrls: ctx.allowPrivateUrls,
      pollIntervalMs: ctx.pollIntervalMs,
      timeouts: ctx.timeouts,
    }),
    models: catalog.models,
    pricing: catalog.pricing,
    assets: catalog.assets,
    uploads,
    images,
    videos,
    audio,
    threeD,
    worlds,
    /** Open a streaming download response (zero full-file buffering; ideal for Cloud proxies & large videos/3D). */
    openDownloadStream: (
      url: string,
      dlOptions?: {
        readonly authenticated?: boolean;
        readonly range?: string;
        readonly signal?: AbortSignal;
        readonly timeoutMs?: number;
      },
    ) => ctx.openDownloadStream(url, dlOptions),
    /** Download any signed asset URL with SSRF & redirect safety (strips Authorization automatically). */
    downloadUrl: (
      url: string,
      dlOptions?: {
        readonly authenticated?: boolean;
        readonly range?: string;
        readonly signal?: AbortSignal;
        readonly timeoutMs?: number;
        readonly maxBytes?: number;
        readonly onProgress?: MediaClientOptions['onProgress'];
      },
    ) => ctx.downloadBytes(url, dlOptions),
    /** Compute a shared epoch ms deadline for multi-step pipelines across one modality timeout budget. */
    createDeadline: (modality: MediaModality, overrideMs?: number): number =>
      Date.now() + (overrideMs ?? ctx.timeouts[modality]),
  };
}

export type MediaClient = ReturnType<typeof createMediaClient>;

export { DEFAULT_TIMEOUTS, OFFICIAL_AMR_ORIGIN };
