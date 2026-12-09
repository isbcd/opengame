/**
 * Image modality client (`/api/v1/media/images/generations`, `/images/edits`, `/images/tasks/:taskId`).
 *
 * Preserves full native AMR parameter passthrough (no duplicate client-side schema re-implementation).
 */

import { MediaSdkError } from '../errors.ts';
import {
  createIdempotencyKey,
  deriveChildIdempotencyKey,
  resolveDeadlineAt,
  retryRead,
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
  ImageCancelResult,
  ImageEditRequest,
  ImageGenerateRequest,
  ImageGenerationResult,
  ImageTaskState,
  MediaAssetInput,
  MediaDownloadOptions,
  RemoteMediaAsset,
  RequestControlOptions,
  TaskSubmissionReceipt,
} from '../types.ts';
import type { UploadsNamespace } from '../uploads.ts';

function normalizeImageTaskState(taskId: string, raw: Record<string, unknown>): ImageTaskState {
  const assets = Array.isArray(raw.assets)
    ? raw.assets.filter((item): item is RemoteMediaAsset => Boolean(item) && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string')
    : [];
  const rawErr = raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
    ? (raw.error as Record<string, unknown>)
    : undefined;
  return {
    taskId: typeof raw.task_id === 'string' && raw.task_id ? raw.task_id : taskId,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    model: typeof raw.model === 'string' ? raw.model : '',
    ...(typeof raw.quality === 'string' ? { quality: raw.quality } : {}),
    ...(typeof raw.request_id === 'string' ? { requestId: raw.request_id } : {}),
    assets,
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

function buildImagePayload(
  request: ImageGenerateRequest,
  imageAssetIds?: string[],
): Record<string, unknown> {
  if (!request.model?.trim()) {
    throw new MediaSdkError('Image request requires a non-empty model', {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'model',
    });
  }
  if (!request.prompt?.trim()) {
    throw new MediaSdkError('Image request requires a non-empty prompt', {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'prompt',
    });
  }

  const baseParams: Record<string, unknown> = { ...(request.parameters ?? {}) };
  const hasShorthandRatio = request.aspectRatio !== undefined;
  const hasShorthandResolution = request.resolution !== undefined;
  let output = request.output;
  if (hasShorthandRatio || hasShorthandResolution) {
    if (request.output !== undefined) {
      throw new MediaSdkError('Cannot combine output with aspectRatio or resolution', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'output',
      });
    }
    if (request.size !== undefined || baseParams.size !== undefined) {
      throw new MediaSdkError('Cannot combine size with aspectRatio or resolution', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'size',
      });
    }
    if (!request.aspectRatio?.trim() || !request.resolution?.trim()) {
      throw new MediaSdkError('Image output shorthand requires both aspectRatio and resolution together', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'output',
      });
    }
    output = { aspect_ratio: request.aspectRatio.trim(), resolution: request.resolution.trim() };
  }

  if (output !== undefined && (request.size !== undefined || baseParams.size !== undefined)) {
    throw new MediaSdkError('Cannot combine size with output', {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'size',
    });
  }

  // Strip UI convenience keys if passed inside `parameters` alongside explicit output.
  if (output !== undefined) {
    delete baseParams.aspect_ratio;
    delete baseParams.resolution;
  }

  return {
    ...baseParams,
    model: request.model.trim(),
    prompt: request.prompt,
    ...(output !== undefined ? { output } : {}),
    ...(request.size !== undefined ? { size: request.size } : {}),
    ...(request.quality !== undefined ? { quality: request.quality } : {}),
    ...(imageAssetIds?.length ? { images: imageAssetIds } : {}),
  };
}

export function createImagesNamespace(ctx: ResolvedClientContext, uploads: UploadsNamespace) {
  const attachResultHelpers = (
    state: ImageTaskState,
    idempotencyKey?: string,
  ): ImageGenerationResult => ({
    ...state,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    downloadAsset: async (index = 0, options: MediaDownloadOptions = {}): Promise<DownloadedMedia> => {
      const asset = state.assets[index];
      if (!asset?.url) {
        throw new MediaSdkError(`Image task ${state.taskId} has no output asset at index ${index}`, {
          code: 'asset_not_found',
          source: 'download',
          taskId: state.taskId,
        });
      }
      return ctx.downloadBytes(asset.url, {
        authenticated: options.auth !== undefined,
        range: options.range,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        deadlineAt: options.deadlineAt,
        maxBytes: options.maxBytes,
        auth: options.auth,
        workspaceId: options.workspaceId,
        scopeKey: options.scopeKey,
        modality: 'image',
        taskId: state.taskId,
        onProgress: options.onProgress,
      });
    },
    downloadAll: async (options: MediaDownloadOptions = {}): Promise<DownloadedMedia[]> => {
      const out: DownloadedMedia[] = [];
      for (let i = 0; i < state.assets.length; i++) {
        out.push(
          await ctx.downloadBytes(state.assets[i].url, {
            authenticated: options.auth !== undefined,
            range: options.range,
            signal: options.signal,
            timeoutMs: options.timeoutMs,
            deadlineAt: options.deadlineAt,
            maxBytes: options.maxBytes,
            auth: options.auth,
            workspaceId: options.workspaceId,
            scopeKey: options.scopeKey,
            modality: 'image',
            taskId: state.taskId,
            onProgress: options.onProgress,
          }),
        );
      }
      return out;
    },
  });

  const submitInternal = async (
    request: ImageGenerateRequest,
    editInputs?: {
      readonly images: readonly MediaAssetInput[];
      readonly mask?: MediaAssetInput;
      readonly markup?: MediaAssetInput;
    },
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> => {
    // Validate required local fields & parameter conflicts before uploading binaries to storage.
    buildImagePayload(request);

    const idempotencyKey = request.idempotencyKey
      ? validateIdempotencyKey(request.idempotencyKey)
      : createIdempotencyKey('img');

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

    let uploadedIds: string[] | undefined;
    let maskAssetId: string | undefined;
    let markupAssetId: string | undefined;
    if (editInputs && editInputs.images.length > 0) {
      uploadedIds = [];
      for (let i = 0; i < editInputs.images.length; i++) {
        uploadedIds.push(
          await resolveCachedAssetId(uploads, execCtx?.uploadCache, `ref:${i}`, editInputs.images[i], {
            ...uploadControls,
            idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, `-ref${i}`),
          }),
        );
      }
      if (editInputs.mask) {
        maskAssetId = await resolveCachedAssetId(uploads, execCtx?.uploadCache, 'mask', editInputs.mask, {
          ...uploadControls,
          idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, '-mask'),
        });
      }
      if (editInputs.markup) {
        markupAssetId = await resolveCachedAssetId(uploads, execCtx?.uploadCache, 'markup', editInputs.markup, {
          ...uploadControls,
          idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, '-markup'),
        });
      }
    }

    const payload = buildImagePayload(
      maskAssetId || markupAssetId
        ? {
            ...request,
            parameters: {
              ...(request.parameters ?? {}),
              ...(maskAssetId ? { mask_asset_id: maskAssetId } : {}),
              ...(markupAssetId ? { markup_asset_id: markupAssetId } : {}),
            },
          }
        : request,
      uploadedIds,
    );
    const endpoint = uploadedIds?.length ? '/images/edits' : '/images/generations';
    const submitControls: RequestControlOptions =
      sharedDeadline !== undefined ? { ...request, deadlineAt: sharedDeadline } : request;
    return submitMediaTask(ctx, {
      modality: 'image',
      model: request.model,
      endpoint,
      payload,
      keyPrefix: 'img',
      operation: uploadedIds?.length ? 'edits' : 'generations',
      idempotencyKey,
      controls: submitControls,
      execCtx,
    });
  };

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
  ): Promise<ImageTaskState> => {
    const id = validateTaskId(taskId, 'image taskId');
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `/images/tasks/${encodeURIComponent(id)}`,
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
    return normalizeImageTaskState(id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & {
      readonly model?: string;
      readonly idempotencyKey?: string;
      readonly operation?: string;
    } = {},
  ): Promise<ImageGenerationResult> => {
    const id = validateTaskId(taskId, 'image taskId');
    const finalState = await pollTaskUntilTerminal(ctx, {
      modality: 'image',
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
    if (!finalState.assets.length) {
      throw new MediaSdkError(`Image task ${id} succeeded without any output assets`, {
        code: 'empty_media_output',
        source: 'api',
        remoteTerminal: true,
        taskId: id,
      });
    }
    return attachResultHelpers(finalState, options.idempotencyKey);
  };

  const submit = (request: ImageGenerateRequest) => submitInternal(request);

  const submitEdit = (request: ImageEditRequest) => {
    if (!request.images?.length) {
      throw new MediaSdkError('images.edit requires at least one input image', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'images',
      });
    }
    return submitInternal(request, {
      images: request.images,
      mask: request.mask,
      markup: request.markup,
    });
  };

  const cancel = async (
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
  ): Promise<ImageCancelResult> => {
    const id = validateTaskId(taskId, 'image taskId');
    const { data } = await retryRead(
      () =>
        ctx.apiJson<{ task_id?: string; status?: string } | undefined>(
          `/images/tasks/${encodeURIComponent(id)}`,
          {
            method: 'DELETE',
            headers: options.headers,
            signal: options.signal,
            timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
            deadlineAt: options.deadlineAt,
            auth: options.auth,
            workspaceId: options.workspaceId,
            scopeKey: options.scopeKey,
            maxResponseBytes: options.maxResponseBytes,
            allowEmptyBody: true,
          },
        ),
      {
        maxAttempts: 3,
        signal: options.signal,
        deadlineAt: options.deadlineAt,
        verifyBeforeRetry: ctx.options.verifyBeforeRetry,
      },
    );
    return {
      taskId: typeof data?.task_id === 'string' && data.task_id ? data.task_id : id,
      status: typeof data?.status === 'string' && data.status ? data.status : 'cancelled',
    };
  };

  const generate = async (
    request: ImageGenerateRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<ImageGenerationResult> => {
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts.image);
    const scopedRequest: ImageGenerateRequest = {
      ...request,
      timeoutMs: undefined,
      deadlineAt: effectiveDeadline,
    };
    const receipt = await submitInternal(scopedRequest, undefined, execCtx);
    return wait(receipt.taskId, {
      ...scopedRequest,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  const edit = async (
    request: ImageEditRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<ImageGenerationResult> => {
    if (!request.images?.length) {
      throw new MediaSdkError('images.edit requires at least one input image', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'images',
      });
    }
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts.image);
    const scopedRequest: ImageEditRequest = {
      ...request,
      timeoutMs: undefined,
      deadlineAt: effectiveDeadline,
    };
    const receipt = await submitInternal(
      scopedRequest,
      {
        images: request.images,
        mask: request.mask,
        markup: request.markup,
      },
      execCtx,
    );
    return wait(receipt.taskId, {
      ...scopedRequest,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  return {
    submit,
    submitEdit,
    generate,
    edit,
    getTask,
    cancel,
    wait,
    resume: wait,
  };
}
