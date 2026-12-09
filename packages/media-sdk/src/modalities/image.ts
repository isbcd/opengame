/**
 * Image modality client (`/api/v1/media/images/generations`, `/images/edits`, `/images/tasks/:taskId`).
 *
 * Preserves full native AMR parameter passthrough (no duplicate client-side schema re-implementation).
 */

import { MediaSdkError } from '../errors.ts';
import {
  createIdempotencyKey,
  validateIdempotencyKey,
  validateTaskId,
  type ResolvedClientContext,
} from '../http.ts';
import { pollTaskUntilTerminal, submitMediaTask } from '../tasks.ts';
import type {
  DownloadedMedia,
  ImageCancelResult,
  ImageEditRequest,
  ImageGenerateRequest,
  ImageGenerationResult,
  ImageTaskState,
  MediaAssetInput,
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
    downloadAsset: async (index = 0, options = {}): Promise<DownloadedMedia> => {
      const asset = state.assets[index];
      if (!asset?.url) {
        throw new MediaSdkError(`Image task ${state.taskId} has no output asset at index ${index}`, {
          code: 'asset_not_found',
          source: 'download',
          taskId: state.taskId,
        });
      }
      return ctx.downloadBytes(asset.url, {
        authenticated: false,
        signal: options.signal,
        modality: 'image',
        taskId: state.taskId,
      });
    },
    downloadAll: async (options = {}): Promise<DownloadedMedia[]> => {
      const out: DownloadedMedia[] = [];
      for (let i = 0; i < state.assets.length; i++) {
        out.push(
          await ctx.downloadBytes(state.assets[i].url, {
            authenticated: false,
            signal: options.signal,
            modality: 'image',
            taskId: state.taskId,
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
  ): Promise<TaskSubmissionReceipt> => {
    const idempotencyKey = request.idempotencyKey
      ? validateIdempotencyKey(request.idempotencyKey)
      : createIdempotencyKey('img');

    let uploadedIds: string[] | undefined;
    let maskAssetId: string | undefined;
    let markupAssetId: string | undefined;
    if (editInputs && editInputs.images.length > 0) {
      uploadedIds = [];
      for (let i = 0; i < editInputs.images.length; i++) {
        uploadedIds.push(
          await uploads.resolveAssetId(editInputs.images[i], {
            idempotencyKey: `${idempotencyKey}-ref${i}`,
            signal: request.signal,
            onProgress: request.onProgress,
          }),
        );
      }
      if (editInputs.mask) {
        maskAssetId = await uploads.resolveAssetId(editInputs.mask, {
          idempotencyKey: `${idempotencyKey}-mask`,
          signal: request.signal,
          onProgress: request.onProgress,
        });
      }
      if (editInputs.markup) {
        markupAssetId = await uploads.resolveAssetId(editInputs.markup, {
          idempotencyKey: `${idempotencyKey}-markup`,
          signal: request.signal,
          onProgress: request.onProgress,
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
    return submitMediaTask(ctx, {
      modality: 'image',
      model: request.model,
      endpoint,
      payload,
      keyPrefix: 'img',
      operation: uploadedIds?.length ? 'edits' : 'generations',
      idempotencyKey,
      controls: request,
    });
  };

  const getTask = async (
    taskId: string,
    options: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number } = {},
  ): Promise<ImageTaskState> => {
    const id = validateTaskId(taskId, 'image taskId');
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `/images/tasks/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
        deadlineAt: options.deadlineAt,
      },
    );
    return normalizeImageTaskState(id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & { readonly model?: string; readonly idempotencyKey?: string } = {},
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
      fetchState: () => getTask(id, { signal: options.signal, deadlineAt: options.deadlineAt }),
      getStatus: s => s.status,
      getError: s => s.error,
    });
    if (!finalState.assets.length) {
      throw new MediaSdkError(`Image task ${id} succeeded without any output assets`, {
        code: 'empty_media_output',
        source: 'api',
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
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ImageCancelResult> => {
    const id = validateTaskId(taskId, 'image taskId');
    const { data } = await ctx.apiJson<{ task_id?: string; status?: string }>(
      `/images/tasks/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
      },
    );
    return {
      taskId: typeof data?.task_id === 'string' && data.task_id ? data.task_id : id,
      status: typeof data?.status === 'string' && data.status ? data.status : 'cancelled',
    };
  };

  const generate = async (request: ImageGenerateRequest): Promise<ImageGenerationResult> => {
    const receipt = await submit(request);
    return wait(receipt.taskId, {
      ...request,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  const edit = async (request: ImageEditRequest): Promise<ImageGenerationResult> => {
    const receipt = await submitEdit(request);
    return wait(receipt.taskId, {
      ...request,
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
