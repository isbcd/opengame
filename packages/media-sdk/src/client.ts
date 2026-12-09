/**
 * Main runtime-agnostic client factory (`createMediaClient`).
 */

import { createClientContext, DEFAULT_TIMEOUTS, OFFICIAL_AMR_ORIGIN } from './http.ts';
import { createAudioNamespace } from './modalities/audio.ts';
import { createCatalogNamespaces } from './modalities/catalog.ts';
import { createImagesNamespace } from './modalities/image.ts';
import { createSpatialNamespace } from './modalities/spatial.ts';
import { createVideosNamespace } from './modalities/video.ts';
import {
  createConcurrencyScheduler,
  type MediaConcurrencyScheduler,
} from './scheduler.ts';
import type {
  MediaClientOptions,
  MediaModality,
  MediaTaskCheckpoint,
  RequestControlOptions,
} from './types.ts';
import { createUploadsNamespace } from './uploads.ts';

function wrapScheduled<TReq extends RequestControlOptions & { readonly model: string }, TRes>(
  scheduler: MediaConcurrencyScheduler | undefined,
  modality: MediaModality,
  clientOnProgress: MediaClientOptions['onProgress'],
  fn: (req: TReq) => Promise<TRes>,
): (req: TReq) => Promise<TRes> {
  if (!scheduler) return fn;
  return (req: TReq) => {
    let submitted = false;
    const origOnSubmitted = req.onTaskSubmitted;
    const wrappedReq: TReq = {
      ...req,
      onTaskSubmitted: async (cp: MediaTaskCheckpoint) => {
        submitted = true;
        await origOnSubmitted?.(cp);
      },
    };
    return scheduler.run(
      {
        scopeKey: req.scopeKey,
        plan: req.plan,
        modality,
        model: req.model,
        priority: req.priority,
        signal: req.signal,
        deadlineAt: req.deadlineAt,
        onProgress: req.onProgress ?? clientOnProgress,
        hasSubmittedTask: () => submitted,
      },
      () => fn(wrappedReq),
    );
  };
}

export function createMediaClient(options: MediaClientOptions) {
  const ctx = createClientContext(options);
  const scheduler: MediaConcurrencyScheduler | undefined =
    options.concurrency === true
      ? createConcurrencyScheduler()
      : options.concurrency && options.concurrency.enabled !== false
        ? createConcurrencyScheduler(options.concurrency)
        : undefined;

  const uploads = createUploadsNamespace(ctx);
  const catalog = createCatalogNamespaces(ctx);
  const rawImages = createImagesNamespace(ctx, uploads);
  const rawVideos = createVideosNamespace(ctx, uploads);
  const rawAudio = createAudioNamespace(ctx);
  const rawThreeD = createSpatialNamespace(ctx, uploads, '3d');
  const rawWorlds = createSpatialNamespace(ctx, uploads, 'world');

  // Schedule full task lifecycles (`generate`/`edit`/`speech`/`music`/`soundEffects`) through the
  // concurrency queue while leaving `getTask`/`wait`/`resume`/`cancel` unblocked to prevent deadlocks.
  const images = {
    ...rawImages,
    generate: wrapScheduled(scheduler, 'image', options.onProgress, rawImages.generate),
    edit: wrapScheduled(scheduler, 'image', options.onProgress, rawImages.edit),
  };
  const videos = {
    ...rawVideos,
    generate: wrapScheduled(scheduler, 'video', options.onProgress, rawVideos.generate),
  };
  const audio = {
    ...rawAudio,
    speech: wrapScheduled(scheduler, 'audio', options.onProgress, rawAudio.speech),
    music: wrapScheduled(scheduler, 'audio', options.onProgress, rawAudio.music),
    soundEffects: wrapScheduled(scheduler, 'audio', options.onProgress, rawAudio.soundEffects),
  };
  const threeD = {
    ...rawThreeD,
    generate: wrapScheduled(scheduler, '3d', options.onProgress, rawThreeD.generate),
  };
  const worlds = {
    ...rawWorlds,
    generate: wrapScheduled(scheduler, 'world', options.onProgress, rawWorlds.generate),
  };

  return {
    config: Object.freeze({
      originBase: ctx.originBase,
      mediaApiBase: ctx.mediaApiBase,
      isOfficialOrigin: ctx.isOfficialOrigin,
      idempotentRetries: ctx.idempotentRetries,
      allowPrivateUrls: ctx.allowPrivateUrls,
      pollIntervalMs: ctx.pollIntervalMs,
      timeouts: ctx.timeouts,
      concurrencyEnabled: Boolean(scheduler),
    }),
    /** Active concurrency & adaptive backpressure scheduler when `options.concurrency` is enabled. */
    scheduler,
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
