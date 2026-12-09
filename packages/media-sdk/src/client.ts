/**
 * Main runtime-agnostic client factory (`createMediaClient`).
 */

import { isMediaSdkError } from './errors.ts';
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
  MediaProgressEvent,
  MediaTaskCheckpoint,
  MediaTelemetryEvent,
  MediaTelemetryFailurePhase,
  RequestControlOptions,
} from './types.ts';
import { createUploadsNamespace } from './uploads.ts';

function extractAssetCount(result: unknown): number {
  if (!result || typeof result !== 'object') return 0;
  const r = result as { assets?: unknown[]; artifacts?: unknown[]; status?: string };
  if (Array.isArray(r.assets)) return r.assets.length;
  if (Array.isArray(r.artifacts)) return r.artifacts.length;
  return r.status === 'succeeded' ? 1 : 0;
}

function extractRequestId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as { requestId?: unknown };
  return typeof r.requestId === 'string' && r.requestId ? r.requestId : undefined;
}

function classifyFailurePhase(
  lastPhase: MediaProgressEvent['phase'] | undefined,
  hasRemoteTaskId: boolean,
  error: unknown,
): MediaTelemetryFailurePhase {
  if (isMediaSdkError(error)) {
    if (error.code === 'queue_full') return 'queue';
    if (error.source === 'storage') return 'upload';
    if (error.source === 'download') return 'download';
  }
  if (lastPhase === 'queued_locally') return 'queue';
  if (lastPhase === 'uploading') return 'upload';
  if (lastPhase === 'submitting') return 'submit';
  if (lastPhase === 'downloading') return 'download';
  if (hasRemoteTaskId || lastPhase === 'queued' || lastPhase === 'running' || lastPhase === 'reconnecting') {
    return 'poll';
  }
  return 'submit';
}

function emitTelemetrySafe(
  listeners: ReadonlyArray<MediaClientOptions['onTelemetry']>,
  event: MediaTelemetryEvent,
): void {
  for (const listener of listeners) {
    if (!listener) continue;
    try {
      const maybePromise = listener(event);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        (maybePromise as Promise<void>).catch(() => {});
      }
    } catch {
      // Never allow host telemetry failures to abort or lose a paid media generation.
    }
  }
}

function wrapManagedLifecycle<TReq extends RequestControlOptions & { readonly model: string }, TRes>(
  scheduler: MediaConcurrencyScheduler | undefined,
  modality: MediaModality,
  operation: string,
  clientOnProgress: MediaClientOptions['onProgress'],
  clientOnTelemetry: MediaClientOptions['onTelemetry'],
  fn: (req: TReq) => Promise<TRes>,
): (req: TReq) => Promise<TRes> {
  return async (req: TReq) => {
    const telemetryListeners = [clientOnTelemetry, req.onTelemetry];
    const hasTelemetry = telemetryListeners.some(Boolean);
    if (!scheduler && !hasTelemetry) return fn(req);

    const startedAt = Date.now();
    let slotAcquiredAt = startedAt;
    let uploadStartedAt: number | undefined;
    let uploadEndedAt: number | undefined;
    let submitStartedAt: number | undefined;
    let submittedAt: number | undefined;
    let taskId: string | undefined;
    let lastPhase: MediaProgressEvent['phase'] | undefined;
    let reconnectedCount = 0;

    const origProgress = req.onProgress;
    const origSubmitted = req.onTaskSubmitted;

    const trackedProgress = async (ev: MediaProgressEvent) => {
      const now = Date.now();
      lastPhase = ev.phase;
      if (ev.phase === 'uploading' && uploadStartedAt === undefined) {
        uploadStartedAt = now;
      } else if (ev.phase === 'submitting') {
        if (uploadStartedAt !== undefined && uploadEndedAt === undefined) uploadEndedAt = now;
        if (submitStartedAt === undefined) submitStartedAt = now;
      } else if (ev.phase === 'reconnecting') {
        reconnectedCount++;
      }
      if (ev.taskId && !taskId) taskId = ev.taskId;
      await origProgress?.(ev);
      if (!origProgress) await clientOnProgress?.(ev);
    };

    const trackedSubmitted = async (cp: MediaTaskCheckpoint) => {
      submittedAt = Date.now();
      taskId = cp.taskId;
      if (uploadStartedAt !== undefined && uploadEndedAt === undefined) uploadEndedAt = submittedAt;
      await origSubmitted?.(cp);
      if (hasTelemetry) {
        emitTelemetrySafe(telemetryListeners, {
          event: 'task_submitted',
          modality,
          model: req.model,
          operation: cp.operation ?? operation,
          ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
          ...(req.plan ? { plan: req.plan } : {}),
          taskId: cp.taskId,
          hasRemoteTaskId: true,
          remoteTerminal: false,
          queueWaitMs: Math.max(0, slotAcquiredAt - startedAt),
          uploadMs: uploadStartedAt !== undefined && uploadEndedAt !== undefined ? Math.max(0, uploadEndedAt - uploadStartedAt) : 0,
          submitMs: submitStartedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
          remoteMs: 0,
          endToEndMs: Math.max(0, submittedAt - startedAt),
          reconnectedCount,
          assetCount: 0,
        });
      }
    };

    const wrappedReq: TReq = {
      ...req,
      onProgress: trackedProgress,
      onTaskSubmitted: trackedSubmitted,
    };

    const execute = async (): Promise<TRes> => {
      slotAcquiredAt = Date.now();
      return fn(wrappedReq);
    };

    try {
      const result = scheduler
        ? await scheduler.run(
            {
              scopeKey: req.scopeKey,
              plan: req.plan,
              modality,
              model: req.model,
              priority: req.priority,
              signal: req.signal,
              deadlineAt: req.deadlineAt,
              onProgress: trackedProgress,
              hasSubmittedTask: () => Boolean(taskId),
            },
            execute,
          )
        : await execute();

      if (hasTelemetry) {
        const finishedAt = Date.now();
        const requestId = extractRequestId(result);
        emitTelemetrySafe(telemetryListeners, {
          event: 'task_finished',
          modality,
          model: req.model,
          operation,
          outcome: 'succeeded',
          ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
          ...(req.plan ? { plan: req.plan } : {}),
          ...(taskId ? { taskId } : {}),
          ...(requestId ? { requestId } : {}),
          hasRemoteTaskId: Boolean(taskId),
          remoteTerminal: true,
          queueWaitMs: Math.max(0, slotAcquiredAt - startedAt),
          uploadMs: uploadStartedAt !== undefined && uploadEndedAt !== undefined ? Math.max(0, uploadEndedAt - uploadStartedAt) : 0,
          submitMs: submitStartedAt !== undefined && submittedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
          remoteMs: submittedAt !== undefined ? Math.max(0, finishedAt - submittedAt) : 0,
          endToEndMs: Math.max(0, finishedAt - startedAt),
          reconnectedCount,
          assetCount: extractAssetCount(result),
        });
      }
      return result;
    } catch (error) {
      if (hasTelemetry) {
        const finishedAt = Date.now();
        const sdkErr = isMediaSdkError(error) ? error : undefined;
        const effectiveTaskId = taskId ?? sdkErr?.taskId;
        const cancelled =
          req.signal?.aborted ||
          sdkErr?.code === 'aborted' ||
          sdkErr?.code === 'cancelled';
        emitTelemetrySafe(telemetryListeners, {
          event: 'task_finished',
          modality,
          model: req.model,
          operation,
          outcome: cancelled ? 'cancelled' : 'failed',
          ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
          ...(req.plan ? { plan: req.plan } : {}),
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          ...(sdkErr?.requestId ? { requestId: sdkErr.requestId } : {}),
          hasRemoteTaskId: Boolean(effectiveTaskId),
          remoteTerminal: sdkErr?.remoteTerminal ?? false,
          queueWaitMs: Math.max(0, slotAcquiredAt - startedAt),
          uploadMs: uploadStartedAt !== undefined && uploadEndedAt !== undefined ? Math.max(0, uploadEndedAt - uploadStartedAt) : 0,
          submitMs: submitStartedAt !== undefined && submittedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
          remoteMs: submittedAt !== undefined ? Math.max(0, finishedAt - submittedAt) : 0,
          endToEndMs: Math.max(0, finishedAt - startedAt),
          reconnectedCount,
          assetCount: 0,
          ...(!cancelled ? { failurePhase: classifyFailurePhase(lastPhase, Boolean(effectiveTaskId), error) } : {}),
          ...(sdkErr?.code ? { errorCode: sdkErr.code } : {}),
          ...(sdkErr?.source ? { errorSource: sdkErr.source } : {}),
          ...(sdkErr?.status !== undefined ? { httpStatus: sdkErr.status } : {}),
          ...(sdkErr?.invalidParam ? { invalidParam: sdkErr.invalidParam } : {}),
          ...(sdkErr?.invalidReason ? { invalidReason: sdkErr.invalidReason } : {}),
          ...(sdkErr?.retryable !== undefined ? { retryable: sdkErr.retryable } : {}),
        });
      }
      throw error;
    }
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

  // Schedule and instrument full task lifecycles while keeping `getTask`/`wait`/`resume`/`cancel` unblocked.
  const images = {
    ...rawImages,
    generate: wrapManagedLifecycle(scheduler, 'image', 'generations', options.onProgress, options.onTelemetry, rawImages.generate),
    edit: wrapManagedLifecycle(scheduler, 'image', 'edits', options.onProgress, options.onTelemetry, rawImages.edit),
  };
  const videos = {
    ...rawVideos,
    generate: wrapManagedLifecycle(scheduler, 'video', 'generations', options.onProgress, options.onTelemetry, rawVideos.generate),
  };
  const audio = {
    ...rawAudio,
    speech: wrapManagedLifecycle(scheduler, 'audio', 'speech', options.onProgress, options.onTelemetry, rawAudio.speech),
    music: wrapManagedLifecycle(scheduler, 'audio', 'music', options.onProgress, options.onTelemetry, rawAudio.music),
    soundEffects: wrapManagedLifecycle(scheduler, 'audio', 'sound_effects', options.onProgress, options.onTelemetry, rawAudio.soundEffects),
  };
  const threeD = {
    ...rawThreeD,
    generate: wrapManagedLifecycle(scheduler, '3d', 'spatial', options.onProgress, options.onTelemetry, rawThreeD.generate),
  };
  const worlds = {
    ...rawWorlds,
    generate: wrapManagedLifecycle(scheduler, 'world', 'spatial', options.onProgress, options.onTelemetry, rawWorlds.generate),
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
