/**
 * Spatial modality client powering both 3D (`/api/v1/media/3d/tasks`) and World (`/api/v1/media/worlds/tasks`).
 *
 * Key invariants preserved from OpenGame:
 *   - 15-minute default timeout (`900_000` ms) with shared multi-step pipeline deadlines (`deadlineAt`).
 *   - Supports arbitrary model-native operations (`text_to_model`, `image_to_model`, `multiview_to_model`,
 *     `retopology`, `rig`, `retarget`, `motion`, `texture`, `uv`, `component`, `format`, `atlasGenerate`, etc.).
 *   - Immediate `onTaskSubmitted` checkpoint emission for durable crash-resume (`resume(taskId)`).
 *   - Multi-artifact streaming download (`/content?artifact=...`) with 409 `task_not_ready`, 404 `artifact_not_found`, and 410 `content_expired` classification.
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
  RequestControlOptions,
  SpatialArtifact,
  SpatialDomain,
  SpatialDownloadOptions,
  SpatialGenerateRequest,
  SpatialGenerationResult,
  SpatialTaskState,
  TaskSubmissionReceipt,
} from '../types.ts';
import type { UploadsNamespace } from '../uploads.ts';

function normalizeSpatialTaskState(
  domain: SpatialDomain,
  taskId: string,
  raw: Record<string, unknown>,
): SpatialTaskState {
  const artifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts.filter(
        (item): item is SpatialArtifact =>
          Boolean(item) && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string',
      )
    : [];
  const rawErr = raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
    ? (raw.error as Record<string, unknown>)
    : undefined;
  return {
    domain,
    taskId: typeof raw.task_id === 'string' && raw.task_id ? raw.task_id : taskId,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ...(typeof raw.progress === 'number' && Number.isFinite(raw.progress) ? { progress: raw.progress } : {}),
    artifacts,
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

export function createSpatialNamespace(
  ctx: ResolvedClientContext,
  uploads: UploadsNamespace,
  domain: SpatialDomain,
) {
  const basePath = domain === '3d' ? '/3d/tasks' : '/worlds/tasks';
  const keyPrefix = domain === '3d' ? '3d' : 'wld';

  const downloadArtifact = async (
    taskId: string,
    options: SpatialDownloadOptions = {},
  ): Promise<DownloadedMedia> => {
    const id = validateTaskId(taskId, `${domain} taskId`);
    const query = options.artifact?.trim()
      ? `?artifact=${encodeURIComponent(options.artifact.trim())}`
      : '';
    await ctx.emitProgress(
      { phase: 'downloading', modality: domain, taskId: id },
      options.onProgress,
    );
    return ctx.downloadBytes(
      `${ctx.mediaApiBase}${basePath}/${encodeURIComponent(id)}/content${query}`,
      {
        authenticated: true,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.download,
        modality: domain,
        taskId: id,
        onProgress: options.onProgress,
      },
    );
  };

  const attachResultHelpers = (
    state: SpatialTaskState,
    idempotencyKey?: string,
  ): SpatialGenerationResult => ({
    ...state,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    downloadArtifact: (artifact, options = {}) =>
      downloadArtifact(state.taskId, { ...options, artifact }),
    downloadAllArtifacts: async (options = {}) => {
      if (!state.artifacts.length) {
        const media = await downloadArtifact(state.taskId, options);
        return [{ artifact: { name: 'default' }, media }];
      }
      const results: Array<{ readonly artifact: SpatialArtifact; readonly media: DownloadedMedia }> = [];
      for (const artifact of state.artifacts) {
        const media = await downloadArtifact(state.taskId, { ...options, artifact: artifact.name });
        results.push({ artifact, media });
      }
      return results;
    },
  });

  const submit = async (request: SpatialGenerateRequest): Promise<TaskSubmissionReceipt> => {
    if (!request.model?.trim()) {
      throw new MediaSdkError(`${domain} request requires a non-empty model`, {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'model',
      });
    }
    if (!request.operation?.trim()) {
      throw new MediaSdkError(`${domain} request requires a non-empty operation`, {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'operation',
      });
    }

    const idempotencyKey = request.idempotencyKey
      ? validateIdempotencyKey(request.idempotencyKey)
      : createIdempotencyKey(keyPrefix);

    let imageAssetIds: string[] | undefined;
    if (request.images?.length) {
      imageAssetIds = [];
      for (let i = 0; i < request.images.length; i++) {
        imageAssetIds.push(
          await uploads.resolveAssetId(request.images[i], {
            idempotencyKey: `${idempotencyKey}-img${i}`,
            signal: request.signal,
            onProgress: request.onProgress,
          }),
        );
      }
    }

    const payload: Record<string, unknown> = {
      model: request.model.trim(),
      operation: request.operation.trim(),
      ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
      ...(imageAssetIds?.length ? { image_asset_ids: imageAssetIds } : {}),
      ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
    };

    return submitMediaTask(ctx, {
      modality: domain,
      model: request.model,
      endpoint: basePath,
      payload,
      keyPrefix,
      operation: request.operation.trim(),
      idempotencyKey,
      controls: request,
    });
  };

  const getTask = async (
    taskId: string,
    options: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number } = {},
  ): Promise<SpatialTaskState> => {
    const id = validateTaskId(taskId, `${domain} taskId`);
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `${basePath}/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
        deadlineAt: options.deadlineAt,
      },
    );
    return normalizeSpatialTaskState(domain, id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & { readonly model?: string; readonly idempotencyKey?: string } = {},
  ): Promise<SpatialGenerationResult> => {
    const id = validateTaskId(taskId, `${domain} taskId`);
    const finalState = await pollTaskUntilTerminal(ctx, {
      modality: domain,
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
    return attachResultHelpers(finalState, options.idempotencyKey);
  };

  const generate = async (request: SpatialGenerateRequest): Promise<SpatialGenerationResult> => {
    const effectiveDeadline =
      request.deadlineAt ?? Date.now() + (request.timeoutMs ?? ctx.timeouts[domain]);
    const receipt = await submit({ ...request, deadlineAt: effectiveDeadline });
    return wait(receipt.taskId, {
      ...request,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
      deadlineAt: effectiveDeadline,
    });
  };

  /** Create a shared absolute deadline timestamp for multi-step spatial pipelines (e.g. base -> rig -> retarget). */
  const createPipelineDeadline = (timeoutMs?: number): number =>
    Date.now() + (timeoutMs ?? ctx.timeouts[domain]);

  return {
    submit,
    generate,
    getTask,
    wait,
    resume: wait,
    downloadArtifact,
    createPipelineDeadline,
  };
}
