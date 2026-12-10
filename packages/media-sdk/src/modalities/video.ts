/**
 * Video modality client (`/api/v1/media/videos/tasks`, `/content`, `/last-frame`).
 *
 * Full AMR `origin/main` support:
 *   - Multi-image roles (`first_frame`, `last_frame`, `reference`)
 *   - Reference videos (`videos`) & audios (`audios`) + `omni_reference_task_type`
 *   - Native flags (`duration` incl. `-1`, `ratio`, `resolution`, `generate_audio`, `watermark`, `output_format`, `return_last_frame`)
 *   - Safe 302 CDN download (strips `Authorization`), HTTP Range support, `/last-frame` download, HTTP 410 terminal detection
 */

import { MediaSdkError } from '../errors.ts';
import {
  createIdempotencyKey,
  deriveChildIdempotencyKey,
  resolveDeadlineAt,
  validateIdempotencyKey,
  validateTaskId,
  type ResolvedClientContext,
} from '../http.ts';
import {
  pollTaskUntilTerminal,
  resolveCachedAssetId,
  submitMediaTask,
  type InternalExecutionContext,
} from '../tasks.ts';
import type {
  AuthProvider,
  DownloadedMedia,
  RequestControlOptions,
  TaskSubmissionReceipt,
  VideoDownloadOptions,
  VideoGenerateRequest,
  VideoGenerationResult,
  VideoTaskState,
} from '../types.ts';
import type { UploadsNamespace } from '../uploads.ts';

function normalizeVideoTaskState(taskId: string, raw: Record<string, unknown>): VideoTaskState {
  const rawErr = raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
    ? (raw.error as Record<string, unknown>)
    : undefined;
  return {
    taskId: typeof raw.task_id === 'string' && raw.task_id ? raw.task_id : taskId,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ...(rawErr
      ? {
          error: {
            ...(typeof rawErr.code === 'string' ? { code: rawErr.code } : {}),
            ...(typeof rawErr.message === 'string' ? { message: rawErr.message } : {}),
            ...(typeof rawErr.retryable === 'boolean' ? { retryable: rawErr.retryable } : {}),
          },
        }
      : {}),
    raw,
  };
}

export function createVideosNamespace(ctx: ResolvedClientContext, uploads: UploadsNamespace) {
  const downloadContent = async (
    taskId: string,
    options: VideoDownloadOptions = {},
  ): Promise<DownloadedMedia> => {
    const id = validateTaskId(taskId, 'video taskId');
    await ctx.emitProgress(
      { phase: 'downloading', modality: 'video', taskId: id },
      options.onProgress,
    );
    return ctx.downloadBytes(`${ctx.mediaApiBase}/videos/tasks/${encodeURIComponent(id)}/content`, {
      authenticated: true,
      range: options.range,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? ctx.timeouts.download,
      deadlineAt: options.deadlineAt,
      maxBytes: options.maxBytes,
      auth: options.auth,
      workspaceId: options.workspaceId,
      scopeKey: options.scopeKey,
      modality: 'video',
      taskId: id,
      onProgress: options.onProgress,
    });
  };

  const downloadLastFrame = async (
    taskId: string,
    options: VideoDownloadOptions = {},
  ): Promise<DownloadedMedia> => {
    const id = validateTaskId(taskId, 'video taskId');
    await ctx.emitProgress(
      { phase: 'downloading', modality: 'video', taskId: id },
      options.onProgress,
    );
    return ctx.downloadBytes(`${ctx.mediaApiBase}/videos/tasks/${encodeURIComponent(id)}/last-frame`, {
      authenticated: true,
      range: options.range,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? ctx.timeouts.download,
      deadlineAt: options.deadlineAt,
      maxBytes: options.maxBytes,
      auth: options.auth,
      workspaceId: options.workspaceId,
      scopeKey: options.scopeKey,
      modality: 'video',
      taskId: id,
      onProgress: options.onProgress,
    });
  };

  const attachResultHelpers = (
    state: VideoTaskState,
    idempotencyKey?: string,
  ): VideoGenerationResult => ({
    ...state,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    downloadContent: (options = {}) => downloadContent(state.taskId, options),
    downloadLastFrame: (options = {}) => downloadLastFrame(state.taskId, options),
  });

  const submitInternal = async (
    request: VideoGenerateRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> => {
    if (!request.model?.trim()) {
      throw new MediaSdkError('Video request requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'model',
      });
    }

    if (request.images?.length) {
      let firstFrameCount = 0;
      let lastFrameCount = 0;
      let hasExplicitReference = false;
      let hasUntagged = false;
      for (const entry of request.images) {
        if (entry.role === 'first_frame') firstFrameCount += 1;
        else if (entry.role === 'last_frame') lastFrameCount += 1;
        else if (entry.role === 'reference') hasExplicitReference = true;
        else hasUntagged = true;
      }
      if (firstFrameCount > 1 || lastFrameCount > 1) {
        throw new MediaSdkError('Video request accepts at most one first_frame and one last_frame image', {
          code: 'invalid_request',
          source: 'local',
          invalidParam: 'images',
          invalidReason: 'duplicate_frame_role',
        });
      }
      const hasFrameRole = firstFrameCount > 0 || lastFrameCount > 0;
      if (hasFrameRole && (hasUntagged || (hasExplicitReference && !request.omniReferenceTaskType))) {
        throw new MediaSdkError(
          'Video request cannot mix first_frame/last_frame roles with reference or untagged images',
          {
            code: 'invalid_request',
            source: 'local',
            invalidParam: 'images',
            invalidReason: 'conflicting_image_roles',
          },
        );
      }
    }

    const idempotencyKey = request.idempotencyKey
      ? validateIdempotencyKey(request.idempotencyKey)
      : createIdempotencyKey('vid');

    const sharedDeadline =
      request.deadlineAt !== undefined && request.timeoutMs !== undefined
        ? Math.min(request.deadlineAt, Date.now() + request.timeoutMs)
        : request.deadlineAt !== undefined
          ? request.deadlineAt
          : request.timeoutMs !== undefined
            ? Date.now() + request.timeoutMs
            : undefined;

    const uploadControls = {
      signal: request.signal,
      deadlineAt: sharedDeadline,
      auth: request.auth,
      workspaceId: request.workspaceId,
      scopeKey: request.scopeKey,
      maxResponseBytes: request.maxResponseBytes,
      onProgress: request.onProgress,
    };

    let imageRefs: Array<{ asset_id: string; role?: string }> | undefined;
    if (request.images?.length) {
      imageRefs = [];
      for (let i = 0; i < request.images.length; i++) {
        const entry = request.images[i];
        const assetId = await resolveCachedAssetId(uploads, execCtx?.uploadCache, `img:${i}`, entry.input, {
          ...uploadControls,
          idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, `-img${i}`),
        });
        imageRefs.push({
          asset_id: assetId,
          ...(entry.role ? { role: entry.role } : {}),
        });
      }
    }

    let videoRefs: Array<{ asset_id: string }> | undefined;
    if (request.videos?.length) {
      videoRefs = [];
      for (let i = 0; i < request.videos.length; i++) {
        const assetId = await resolveCachedAssetId(uploads, execCtx?.uploadCache, `vid:${i}`, request.videos[i], {
          ...uploadControls,
          idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, `-vid${i}`),
        });
        videoRefs.push({ asset_id: assetId });
      }
    }

    let audioRefs: Array<{ asset_id: string }> | undefined;
    if (request.audios?.length) {
      audioRefs = [];
      for (let i = 0; i < request.audios.length; i++) {
        const assetId = await resolveCachedAssetId(uploads, execCtx?.uploadCache, `aud:${i}`, request.audios[i], {
          ...uploadControls,
          idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, `-aud${i}`),
        });
        audioRefs.push({ asset_id: assetId });
      }
    }

    const payload: Record<string, unknown> = {
      ...(request.parameters ?? {}),
      model: request.model.trim(),
      ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
      ...(imageRefs?.length ? { images: imageRefs } : {}),
      ...(videoRefs?.length ? { videos: videoRefs } : {}),
      ...(audioRefs?.length ? { audios: audioRefs } : {}),
      ...(request.omniReferenceTaskType !== undefined ? { omni_reference_task_type: request.omniReferenceTaskType } : {}),
      ...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
      ...(request.duration !== undefined ? { duration: request.duration } : {}),
      ...(request.resolution !== undefined ? { resolution: request.resolution } : {}),
      ...(request.generateAudio !== undefined ? { generate_audio: request.generateAudio } : {}),
      ...(request.watermark !== undefined ? { watermark: request.watermark } : {}),
      ...(request.outputFormat !== undefined ? { output_format: request.outputFormat } : {}),
      ...(request.returnLastFrame !== undefined ? { return_last_frame: request.returnLastFrame } : {}),
    };

    const submitControls: RequestControlOptions =
      sharedDeadline !== undefined ? { ...request, deadlineAt: sharedDeadline } : request;
    return submitMediaTask(ctx, {
      modality: 'video',
      model: request.model,
      endpoint: '/videos/tasks',
      payload,
      keyPrefix: 'vid',
      operation: 'generations',
      idempotencyKey,
      controls: submitControls,
      execCtx,
    });
  };

  const submit = (request: VideoGenerateRequest) => submitInternal(request);

  const getTask = async (
    taskId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly deadlineAt?: number;
      readonly auth?: AuthProvider;
      readonly workspaceId?: string;
      readonly scopeKey?: string;
      readonly headers?: Record<string, string>;
      readonly maxResponseBytes?: number;
    } = {},
  ): Promise<VideoTaskState> => {
    const id = validateTaskId(taskId, 'video taskId');
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `/videos/tasks/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: options.headers,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
        deadlineAt: options.deadlineAt,
        auth: options.auth,
        workspaceId: options.workspaceId,
        scopeKey: options.scopeKey,
        maxResponseBytes: options.maxResponseBytes,
      },
    );
    return normalizeVideoTaskState(id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & {
      readonly model?: string;
      readonly idempotencyKey?: string;
      readonly operation?: string;
    } = {},
  ): Promise<VideoGenerationResult> => {
    const id = validateTaskId(taskId, 'video taskId');
    const finalState = await pollTaskUntilTerminal(ctx, {
      modality: 'video',
      model: options.model,
      taskId: id,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      deadlineAt: options.deadlineAt,
      signal: options.signal,
      onProgress: options.onProgress,
      fetchState: effectiveDeadline =>
        getTask(id, {
          signal: options.signal,
          deadlineAt: effectiveDeadline,
          auth: options.auth,
          workspaceId: options.workspaceId,
          scopeKey: options.scopeKey,
          headers: options.headers,
          maxResponseBytes: options.maxResponseBytes,
        }),
      getStatus: s => s.status,
      getError: s => s.error,
    });
    return attachResultHelpers(finalState, options.idempotencyKey);
  };

  const generate = async (
    request: VideoGenerateRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<VideoGenerationResult> => {
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts.video);
    const scopedRequest: VideoGenerateRequest = {
      ...request,
      timeoutMs: undefined,
      deadlineAt: effectiveDeadline,
    };
    const receipt = await submitInternal(scopedRequest, execCtx);
    return wait(receipt.taskId, {
      ...scopedRequest,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  return {
    submit,
    generate,
    getTask,
    wait,
    resume: wait,
    downloadContent,
    downloadLastFrame,
  };
}
