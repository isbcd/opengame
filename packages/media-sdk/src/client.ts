/**
 * Main runtime-agnostic client factory (`createMediaClient`).
 */

import { invalidatePublicCatalogCache } from './capabilities/index.ts';
import { isMediaSdkError } from './errors.ts';
import {
  createClientContext,
  createIdempotencyKey,
  DEFAULT_TIMEOUTS,
  OFFICIAL_AMR_ORIGIN,
  resolveDeadlineAt,
  validateIdempotencyKey,
  type ResolvedClientContext,
} from './http.ts';
import { createAudioNamespace } from './modalities/audio.ts';
import { createCatalogNamespaces } from './modalities/catalog.ts';
import { createImagesNamespace } from './modalities/image.ts';
import { createSpatialNamespace } from './modalities/spatial.ts';
import { createVideosNamespace } from './modalities/video.ts';
import {
  createConcurrencyScheduler,
  type MediaConcurrencyScheduler,
  type ScheduleRunContext,
} from './scheduler.ts';
import type { InternalExecutionContext } from './tasks.ts';
import type {
  AuthProvider,
  MediaClientOptions,
  MediaModality,
  MediaProgressEvent,
  MediaTaskCheckpoint,
  MediaTelemetryEvent,
  MediaTelemetryFailurePhase,
  RequestControlOptions,
  TaskSubmissionReceipt,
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

function extractModel(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as { model?: unknown };
  return typeof r.model === 'string' && r.model ? r.model : undefined;
}

function extractTaskId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as { taskId?: unknown };
  return typeof r.taskId === 'string' && r.taskId ? r.taskId : undefined;
}

function maybeInvalidateCatalogOnModelError(
  ctx: ResolvedClientContext,
  error: unknown,
  invalidateClientCatalog?: () => void,
): void {
  if (!isMediaSdkError(error)) return;
  if (
    error.code === 'model_not_found'
    || error.code === 'model_unavailable'
    || error.invalidReason === 'model_unavailable'
    || error.invalidReason === 'model_not_found'
  ) {
    invalidateClientCatalog?.();
    invalidatePublicCatalogCache(ctx.origin);
    if (ctx.originBase !== ctx.origin) {
      invalidatePublicCatalogCache(ctx.originBase);
    }
  }
}

function classifyFailurePhase(
  lastPhase: MediaProgressEvent['phase'] | undefined,
  hasRemoteTaskId: boolean,
  error: unknown,
): MediaTelemetryFailurePhase {
  if (isMediaSdkError(error)) {
    if (error.code === 'queue_full' || error.code === 'local_queue_full') return 'queue';
    if (error.source === 'storage') return 'upload';
    if (error.source === 'delivery') return 'delivery';
    if (error.source === 'download') return 'download';
  }
  if (lastPhase === 'queued_locally') return 'queue';
  if (lastPhase === 'uploading') return 'upload';
  if (lastPhase === 'submitting') return 'submit';
  if (lastPhase === 'delivering') return 'delivery';
  if (lastPhase === 'downloading') return 'download';
  if (
    hasRemoteTaskId
    || lastPhase === 'queued'
    || lastPhase === 'running'
    || lastPhase === 'generating'
    || lastPhase === 'reconnecting'
  ) {
    return 'poll';
  }
  return 'submit';
}

function emitTelemetrySafe(
  listeners: ReadonlyArray<MediaClientOptions['onTelemetry']>,
  event: MediaTelemetryEvent,
): void {
  const seen = new Set<NonNullable<MediaClientOptions['onTelemetry']>>();
  for (const listener of listeners) {
    if (!listener || seen.has(listener)) continue;
    seen.add(listener);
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
  ctx: ResolvedClientContext,
  scheduler: MediaConcurrencyScheduler | undefined,
  modality: MediaModality,
  keyPrefix: string,
  operationOrResolver: string | ((req: TReq) => string),
  fn: (req: TReq, execCtx?: InternalExecutionContext) => Promise<TRes>,
  invalidateClientCatalog?: () => void,
): (req: TReq) => Promise<TRes> {
  return async (req: TReq) => {
    const telemetryListeners = [ctx.options.onTelemetry, req.onTelemetry];
    const hasTelemetry = telemetryListeners.some(Boolean);
    if (!scheduler && !hasTelemetry) {
      try {
        return await fn(req);
      } catch (error) {
        maybeInvalidateCatalogOnModelError(ctx, error, invalidateClientCatalog);
        throw error;
      }
    }

    let effectiveOperation =
      typeof operationOrResolver === 'function' ? operationOrResolver(req) : operationOrResolver;

    const startedAt = Date.now();
    let totalQueueWaitMs = 0;
    let executeCount = 0;
    let requeueWaitStartedAt: number | undefined;
    let activeUploadStart: number | undefined;
    let totalUploadMs = 0;
    let submitStartedAt: number | undefined;
    let submittedAt: number | undefined;
    let taskId: string | undefined;
    let lastPhase: MediaProgressEvent['phase'] | undefined;
    let reconnectedCount = 0;

    const closeUploadSegment = (now: number) => {
      if (activeUploadStart !== undefined) {
        totalUploadMs += Math.max(0, now - activeUploadStart);
        activeUploadStart = undefined;
      }
    };

    const computeQueueWaitMs = (now: number, includePendingWait: boolean): number => {
      if (!scheduler) return 0;
      if (executeCount === 0) return Math.max(0, now - startedAt);
      if (includePendingWait && requeueWaitStartedAt !== undefined) {
        return totalQueueWaitMs + Math.max(0, now - requeueWaitStartedAt);
      }
      return totalQueueWaitMs;
    };

    const origProgress = req.onProgress;
    const origSubmitted = req.onTaskSubmitted;

    const recordProgressState = (ev: MediaProgressEvent) => {
      const now = Date.now();
      lastPhase = ev.phase;
      if (ev.phase === 'uploading') {
        if (activeUploadStart === undefined) activeUploadStart = now;
      } else if (ev.phase === 'submitting') {
        closeUploadSegment(now);
        if (submitStartedAt === undefined) submitStartedAt = now;
      } else if (ev.phase === 'reconnecting') {
        reconnectedCount++;
      } else if (ev.phase === 'queued_locally') {
        closeUploadSegment(now);
      }
      if (ev.taskId && !taskId) taskId = ev.taskId;
    };

    // Passed to modality functions (`ctx.emitProgress` already invokes `ctx.options.onProgress` once).
    const trackedProgress = async (ev: MediaProgressEvent) => {
      recordProgressState(ev);
      if (origProgress && origProgress !== ctx.options.onProgress) {
        await origProgress(ev);
      }
    };

    // Passed to `scheduler.run` (which emits `queued_locally` directly, outside `ctx.emitProgress`).
    const schedulerProgress = async (ev: MediaProgressEvent) => {
      recordProgressState(ev);
      await ctx.emitProgress(ev, origProgress);
    };

    const trackedSubmitted = async (cp: MediaTaskCheckpoint) => {
      submittedAt = Date.now();
      taskId = cp.taskId;
      if (cp.operation) effectiveOperation = cp.operation;
      closeUploadSegment(submittedAt);
      if (origSubmitted && origSubmitted !== ctx.options.onTaskSubmitted) {
        await origSubmitted(cp);
      }
      if (hasTelemetry) {
        emitTelemetrySafe(telemetryListeners, {
          event: 'task_submitted',
          modality,
          model: req.model,
          operation: effectiveOperation,
          ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
          ...(req.plan ? { plan: req.plan } : {}),
          taskId: cp.taskId,
          hasRemoteTaskId: true,
          remoteTerminal: false,
          queueWaitMs: computeQueueWaitMs(submittedAt, false),
          uploadMs: totalUploadMs,
          submitMs: submitStartedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
          remoteMs: 0,
          endToEndMs: Math.max(0, submittedAt - startedAt),
          reconnectedCount,
          assetCount: 0,
        });
      }
    };

    try {
      // Lock one idempotencyKey, one shared deadline, and one upload cache across all scheduler attempts
      // so a 429 requeue NEVER re-uploads files and ALWAYS submits the exact same key and payload.
      const lockedIdempotencyKey = req.idempotencyKey
        ? validateIdempotencyKey(req.idempotencyKey)
        : createIdempotencyKey(keyPrefix);
      const effectiveDeadline = resolveDeadlineAt(req.timeoutMs, req.deadlineAt, ctx.timeouts[modality]);
      const uploadCache = new Map<string, string>();
      const execCtx: InternalExecutionContext = {
        uploadCache,
        schedulerActive: Boolean(scheduler),
      };

      const wrappedReq: TReq = {
        ...req,
        idempotencyKey: lockedIdempotencyKey,
        timeoutMs: undefined,
        deadlineAt: effectiveDeadline,
        onProgress: trackedProgress,
        onTaskSubmitted: trackedSubmitted,
      };

      const execute = async (runCtx?: ScheduleRunContext): Promise<TRes> => {
        executeCount += 1;
        requeueWaitStartedAt = undefined;
        if (runCtx) {
          totalQueueWaitMs = Math.max(0, runCtx.totalQueueWaitMs);
          if (runCtx.attempt > 1 || runCtx.requeueCount > 0) {
            submitStartedAt = undefined;
          }
        }
        return fn(wrappedReq, execCtx);
      };

      const result = scheduler
        ? await scheduler.run(
            {
              scopeKey: req.scopeKey,
              plan: req.plan,
              modality,
              model: req.model,
              priority: req.priority,
              signal: req.signal,
              deadlineAt: effectiveDeadline,
              onProgress: schedulerProgress,
              onRequeue: () => {
                const now = Date.now();
                closeUploadSegment(now);
                submitStartedAt = undefined;
                requeueWaitStartedAt = now;
              },
              hasSubmittedTask: () => Boolean(taskId),
            },
            execute,
          )
        : await execute();

      if (hasTelemetry) {
        const finishedAt = Date.now();
        closeUploadSegment(finishedAt);
        const requestId = extractRequestId(result);
        emitTelemetrySafe(telemetryListeners, {
          event: 'task_finished',
          modality,
          model: req.model,
          operation: effectiveOperation,
          outcome: 'succeeded',
          ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
          ...(req.plan ? { plan: req.plan } : {}),
          ...(taskId ? { taskId } : {}),
          ...(requestId ? { requestId } : {}),
          hasRemoteTaskId: Boolean(taskId),
          remoteTerminal: true,
          queueWaitMs: computeQueueWaitMs(finishedAt, false),
          uploadMs: totalUploadMs,
          submitMs: submitStartedAt !== undefined && submittedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
          remoteMs: submittedAt !== undefined ? Math.max(0, finishedAt - submittedAt) : 0,
          endToEndMs: Math.max(0, finishedAt - startedAt),
          reconnectedCount,
          assetCount: extractAssetCount(result),
        });
      }
      return result;
    } catch (error) {
      maybeInvalidateCatalogOnModelError(ctx, error, invalidateClientCatalog);
      if (hasTelemetry) {
        const finishedAt = Date.now();
        closeUploadSegment(finishedAt);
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
          operation: effectiveOperation,
          outcome: cancelled ? 'cancelled' : 'failed',
          ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
          ...(req.plan ? { plan: req.plan } : {}),
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          ...(sdkErr?.requestId ? { requestId: sdkErr.requestId } : {}),
          hasRemoteTaskId: Boolean(effectiveTaskId),
          remoteTerminal: sdkErr?.remoteTerminal ?? false,
          queueWaitMs: computeQueueWaitMs(finishedAt, true),
          uploadMs: totalUploadMs,
          submitMs: submitStartedAt !== undefined && submittedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
          remoteMs: submittedAt !== undefined ? Math.max(0, finishedAt - submittedAt) : 0,
          endToEndMs: Math.max(0, finishedAt - startedAt),
          reconnectedCount,
          assetCount: 0,
          ...(!cancelled ? { failurePhase: classifyFailurePhase(lastPhase, Boolean(effectiveTaskId), error) } : {}),
          ...(sdkErr?.code ? { errorCode: sdkErr.code } : {}),
          ...(sdkErr?.source ? { errorSource: sdkErr.source } : {}),
          ...(sdkErr?.category ? { errorCategory: sdkErr.category } : {}),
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

function wrapStandaloneSubmit<
  TReq extends RequestControlOptions & { readonly model: string },
  TRes extends TaskSubmissionReceipt,
>(
  ctx: ResolvedClientContext,
  modality: MediaModality,
  operationOrResolver: string | ((req: TReq) => string),
  fn: (req: TReq) => Promise<TRes>,
  invalidateClientCatalog?: () => void,
): (req: TReq) => Promise<TRes> {
  return async (req: TReq) => {
    const telemetryListeners = [ctx.options.onTelemetry, req.onTelemetry];
    const hasTelemetry = telemetryListeners.some(Boolean);
    if (!hasTelemetry) {
      try {
        return await fn(req);
      } catch (error) {
        maybeInvalidateCatalogOnModelError(ctx, error, invalidateClientCatalog);
        throw error;
      }
    }

    let effectiveOperation =
      typeof operationOrResolver === 'function' ? operationOrResolver(req) : operationOrResolver;

    const startedAt = Date.now();
    let activeUploadStart: number | undefined;
    let totalUploadMs = 0;
    let submitStartedAt: number | undefined;
    let submittedAt: number | undefined;
    let taskId: string | undefined;
    let lastPhase: MediaProgressEvent['phase'] | undefined;
    let reconnectedCount = 0;

    const closeUploadSegment = (now: number) => {
      if (activeUploadStart !== undefined) {
        totalUploadMs += Math.max(0, now - activeUploadStart);
        activeUploadStart = undefined;
      }
    };

    const origProgress = req.onProgress;
    const origSubmitted = req.onTaskSubmitted;

    const trackedProgress = async (ev: MediaProgressEvent) => {
      const now = Date.now();
      lastPhase = ev.phase;
      if (ev.phase === 'uploading') {
        if (activeUploadStart === undefined) activeUploadStart = now;
      } else if (ev.phase === 'submitting') {
        closeUploadSegment(now);
        if (submitStartedAt === undefined) submitStartedAt = now;
      } else if (ev.phase === 'reconnecting') {
        reconnectedCount++;
      }
      if (ev.taskId && !taskId) taskId = ev.taskId;
      if (origProgress && origProgress !== ctx.options.onProgress) {
        await origProgress(ev);
      }
    };

    const trackedSubmitted = async (cp: MediaTaskCheckpoint) => {
      submittedAt = Date.now();
      taskId = cp.taskId;
      if (cp.operation) effectiveOperation = cp.operation;
      closeUploadSegment(submittedAt);
      if (origSubmitted && origSubmitted !== ctx.options.onTaskSubmitted) {
        await origSubmitted(cp);
      }
      emitTelemetrySafe(telemetryListeners, {
        event: 'task_submitted',
        modality,
        model: req.model,
        operation: effectiveOperation,
        ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
        ...(req.plan ? { plan: req.plan } : {}),
        taskId: cp.taskId,
        hasRemoteTaskId: true,
        remoteTerminal: false,
        queueWaitMs: 0,
        uploadMs: totalUploadMs,
        submitMs: submitStartedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
        remoteMs: 0,
        endToEndMs: Math.max(0, submittedAt - startedAt),
        reconnectedCount,
        assetCount: 0,
      });
    };

    const wrappedReq: TReq = {
      ...req,
      onProgress: trackedProgress,
      onTaskSubmitted: trackedSubmitted,
    };

    try {
      return await fn(wrappedReq);
    } catch (error) {
      maybeInvalidateCatalogOnModelError(ctx, error, invalidateClientCatalog);
      const finishedAt = Date.now();
      closeUploadSegment(finishedAt);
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
        operation: effectiveOperation,
        outcome: cancelled ? 'cancelled' : 'failed',
        ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
        ...(req.plan ? { plan: req.plan } : {}),
        ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
        ...(sdkErr?.requestId ? { requestId: sdkErr.requestId } : {}),
        hasRemoteTaskId: Boolean(effectiveTaskId),
        remoteTerminal: sdkErr?.remoteTerminal ?? false,
        queueWaitMs: 0,
        uploadMs: totalUploadMs,
        submitMs: submitStartedAt !== undefined && submittedAt !== undefined ? Math.max(0, submittedAt - submitStartedAt) : 0,
        remoteMs: 0,
        endToEndMs: Math.max(0, finishedAt - startedAt),
        reconnectedCount,
        assetCount: 0,
        ...(!cancelled ? { failurePhase: classifyFailurePhase(lastPhase, Boolean(effectiveTaskId), error) } : {}),
        ...(sdkErr?.code ? { errorCode: sdkErr.code } : {}),
        ...(sdkErr?.source ? { errorSource: sdkErr.source } : {}),
        ...(sdkErr?.category ? { errorCategory: sdkErr.category } : {}),
        ...(sdkErr?.status !== undefined ? { httpStatus: sdkErr.status } : {}),
        ...(sdkErr?.invalidParam ? { invalidParam: sdkErr.invalidParam } : {}),
        ...(sdkErr?.invalidReason ? { invalidReason: sdkErr.invalidReason } : {}),
        ...(sdkErr?.retryable !== undefined ? { retryable: sdkErr.retryable } : {}),
      });
      throw error;
    }
  };
}

function wrapStandaloneWait<
  TOpts extends RequestControlOptions & {
    readonly model?: string;
    readonly idempotencyKey?: string;
    readonly operation?: string;
  },
  TRes,
>(
  ctx: ResolvedClientContext,
  modality: MediaModality,
  defaultOperation: 'wait' | 'resume',
  fn: (taskId: string, options?: TOpts) => Promise<TRes>,
  invalidateClientCatalog?: () => void,
): (taskId: string, options?: TOpts) => Promise<TRes> {
  return async (taskId: string, options?: TOpts) => {
    const telemetryListeners = [ctx.options.onTelemetry, options?.onTelemetry];
    const hasTelemetry = telemetryListeners.some(Boolean);
    if (!hasTelemetry) {
      try {
        return await fn(taskId, options);
      } catch (error) {
        maybeInvalidateCatalogOnModelError(ctx, error, invalidateClientCatalog);
        throw error;
      }
    }

    const startedAt = Date.now();
    const effectiveOperation = options?.operation?.trim() || defaultOperation;
    let lastPhase: MediaProgressEvent['phase'] | undefined;
    let reconnectedCount = 0;

    const origProgress = options?.onProgress;
    const trackedProgress = async (ev: MediaProgressEvent) => {
      lastPhase = ev.phase;
      if (ev.phase === 'reconnecting') {
        reconnectedCount++;
      }
      if (origProgress && origProgress !== ctx.options.onProgress) {
        await origProgress(ev);
      }
    };

    const wrappedOpts = {
      ...(options ?? ({} as TOpts)),
      onProgress: trackedProgress,
    } as TOpts;

    try {
      const result = await fn(taskId, wrappedOpts);
      const finishedAt = Date.now();
      const resolvedTaskId = extractTaskId(result) ?? taskId.trim();
      const resolvedModel = extractModel(result) ?? options?.model ?? '';
      const requestId = extractRequestId(result);
      emitTelemetrySafe(telemetryListeners, {
        event: 'task_finished',
        modality,
        model: resolvedModel,
        operation: effectiveOperation,
        outcome: 'succeeded',
        ...(options?.scopeKey ? { scopeKey: options.scopeKey } : {}),
        ...(options?.plan ? { plan: options.plan } : {}),
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        ...(requestId ? { requestId } : {}),
        hasRemoteTaskId: Boolean(resolvedTaskId),
        remoteTerminal: true,
        queueWaitMs: 0,
        uploadMs: 0,
        submitMs: 0,
        remoteMs: Math.max(0, finishedAt - startedAt),
        endToEndMs: Math.max(0, finishedAt - startedAt),
        reconnectedCount,
        assetCount: extractAssetCount(result),
      });
      return result;
    } catch (error) {
      maybeInvalidateCatalogOnModelError(ctx, error, invalidateClientCatalog);
      const finishedAt = Date.now();
      const sdkErr = isMediaSdkError(error) ? error : undefined;
      const isInvalidTaskId = sdkErr?.code === 'invalid_request' && sdkErr?.invalidParam === 'task_id';
      const effectiveTaskId = isInvalidTaskId ? undefined : (sdkErr?.taskId ?? (taskId.trim() || undefined));
      const cancelled =
        options?.signal?.aborted ||
        sdkErr?.code === 'aborted' ||
        sdkErr?.code === 'cancelled';
      emitTelemetrySafe(telemetryListeners, {
        event: 'task_finished',
        modality,
        model: options?.model ?? '',
        operation: effectiveOperation,
        outcome: cancelled ? 'cancelled' : 'failed',
        ...(options?.scopeKey ? { scopeKey: options.scopeKey } : {}),
        ...(options?.plan ? { plan: options.plan } : {}),
        ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
        ...(sdkErr?.requestId ? { requestId: sdkErr.requestId } : {}),
        hasRemoteTaskId: Boolean(effectiveTaskId),
        remoteTerminal: sdkErr?.remoteTerminal ?? false,
        queueWaitMs: 0,
        uploadMs: 0,
        submitMs: 0,
        remoteMs: Math.max(0, finishedAt - startedAt),
        endToEndMs: Math.max(0, finishedAt - startedAt),
        reconnectedCount,
        assetCount: 0,
        ...(!cancelled
          ? {
              failurePhase: isInvalidTaskId
                ? 'unknown'
                : classifyFailurePhase(lastPhase, Boolean(effectiveTaskId), error),
            }
          : {}),
        ...(sdkErr?.code ? { errorCode: sdkErr.code } : {}),
        ...(sdkErr?.source ? { errorSource: sdkErr.source } : {}),
        ...(sdkErr?.category ? { errorCategory: sdkErr.category } : {}),
        ...(sdkErr?.status !== undefined ? { httpStatus: sdkErr.status } : {}),
        ...(sdkErr?.invalidParam ? { invalidParam: sdkErr.invalidParam } : {}),
        ...(sdkErr?.invalidReason ? { invalidReason: sdkErr.invalidReason } : {}),
        ...(sdkErr?.retryable !== undefined ? { retryable: sdkErr.retryable } : {}),
      });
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

  const invalidateClientCatalog = () => {
    catalog.models.invalidateCache();
  };

  // Schedule and instrument full task lifecycles while keeping `submit`/`getTask`/`wait`/`resume`/`cancel` unblocked.
  // Standalone two-step `submit*()` and `wait()`/`resume()` emit accurate telemetry without double-emitting
  // when invoked internally by `generate()`/`edit()`/`speech()`/`music()`/`soundEffects()`.
  const images = {
    submit: wrapStandaloneSubmit(ctx, 'image', 'generations', rawImages.submit, invalidateClientCatalog),
    submitEdit: wrapStandaloneSubmit(ctx, 'image', 'edits', rawImages.submitEdit, invalidateClientCatalog),
    generate: wrapManagedLifecycle(ctx, scheduler, 'image', 'img', 'generations', rawImages.generate, invalidateClientCatalog),
    edit: wrapManagedLifecycle(ctx, scheduler, 'image', 'img', 'edits', rawImages.edit, invalidateClientCatalog),
    getTask: rawImages.getTask,
    cancel: rawImages.cancel,
    wait: wrapStandaloneWait(ctx, 'image', 'wait', rawImages.wait, invalidateClientCatalog),
    resume: wrapStandaloneWait(ctx, 'image', 'resume', rawImages.wait, invalidateClientCatalog),
  };
  const videos = {
    submit: wrapStandaloneSubmit(ctx, 'video', 'generations', rawVideos.submit, invalidateClientCatalog),
    generate: wrapManagedLifecycle(ctx, scheduler, 'video', 'vid', 'generations', rawVideos.generate, invalidateClientCatalog),
    getTask: rawVideos.getTask,
    wait: wrapStandaloneWait(ctx, 'video', 'wait', rawVideos.wait, invalidateClientCatalog),
    resume: wrapStandaloneWait(ctx, 'video', 'resume', rawVideos.wait, invalidateClientCatalog),
    downloadContent: rawVideos.downloadContent,
    downloadLastFrame: rawVideos.downloadLastFrame,
  };
  const audio = {
    submitSpeech: wrapStandaloneSubmit(ctx, 'audio', 'speech', rawAudio.submitSpeech, invalidateClientCatalog),
    speech: wrapManagedLifecycle(ctx, scheduler, 'audio', 'aud', 'speech', rawAudio.speech, invalidateClientCatalog),
    submitMusic: wrapStandaloneSubmit(ctx, 'audio', 'music', rawAudio.submitMusic, invalidateClientCatalog),
    music: wrapManagedLifecycle(ctx, scheduler, 'audio', 'aud', 'music', rawAudio.music, invalidateClientCatalog),
    submitSoundEffects: wrapStandaloneSubmit(ctx, 'audio', 'sound_effects', rawAudio.submitSoundEffects, invalidateClientCatalog),
    soundEffects: wrapManagedLifecycle(ctx, scheduler, 'audio', 'aud', 'sound_effects', rawAudio.soundEffects, invalidateClientCatalog),
    getTask: rawAudio.getTask,
    wait: wrapStandaloneWait(ctx, 'audio', 'wait', rawAudio.wait, invalidateClientCatalog),
    resume: wrapStandaloneWait(ctx, 'audio', 'resume', rawAudio.wait, invalidateClientCatalog),
  };
  const threeD = {
    submit: wrapStandaloneSubmit(ctx, '3d', req => req.operation?.trim() || 'spatial', rawThreeD.submit, invalidateClientCatalog),
    generate: wrapManagedLifecycle(ctx, scheduler, '3d', '3d', req => req.operation?.trim() || 'spatial', rawThreeD.generate, invalidateClientCatalog),
    getTask: rawThreeD.getTask,
    wait: wrapStandaloneWait(ctx, '3d', 'wait', rawThreeD.wait, invalidateClientCatalog),
    resume: wrapStandaloneWait(ctx, '3d', 'resume', rawThreeD.wait, invalidateClientCatalog),
    downloadArtifact: rawThreeD.downloadArtifact,
    createPipelineDeadline: rawThreeD.createPipelineDeadline,
  };
  const worlds = {
    submit: wrapStandaloneSubmit(ctx, 'world', req => req.operation?.trim() || 'spatial', rawWorlds.submit, invalidateClientCatalog),
    generate: wrapManagedLifecycle(ctx, scheduler, 'world', 'wld', req => req.operation?.trim() || 'spatial', rawWorlds.generate, invalidateClientCatalog),
    getTask: rawWorlds.getTask,
    wait: wrapStandaloneWait(ctx, 'world', 'wait', rawWorlds.wait, invalidateClientCatalog),
    resume: wrapStandaloneWait(ctx, 'world', 'resume', rawWorlds.wait, invalidateClientCatalog),
    downloadArtifact: rawWorlds.downloadArtifact,
    createPipelineDeadline: rawWorlds.createPipelineDeadline,
  };

  return {
    config: Object.freeze({
      origin: ctx.origin,
      originBase: ctx.originBase,
      mediaApiBase: ctx.mediaApiBase,
      isOfficialOrigin: ctx.isOfficialOrigin,
      idempotentRetries: ctx.idempotentRetries,
      submitRetryPolicy: ctx.submitRetryPolicy,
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
        readonly deadlineAt?: number;
        readonly auth?: AuthProvider;
        readonly workspaceId?: string;
        readonly scopeKey?: string;
        readonly headers?: Record<string, string>;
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
        readonly deadlineAt?: number;
        readonly maxBytes?: number;
        readonly auth?: AuthProvider;
        readonly workspaceId?: string;
        readonly scopeKey?: string;
        readonly headers?: Record<string, string>;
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
