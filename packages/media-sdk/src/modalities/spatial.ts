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
        range: options.range,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.download,
        deadlineAt: options.deadlineAt,
        maxBytes: options.maxBytes,
        auth: options.auth,
        workspaceId: options.workspaceId,
        scopeKey: options.scopeKey,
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

  const submitInternal = async (
    request: SpatialGenerateRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> => {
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

    let imageAssetIds: string[] | undefined;
    if (request.images?.length) {
      imageAssetIds = [];
      for (let i = 0; i < request.images.length; i++) {
        imageAssetIds.push(
          await resolveCachedAssetId(uploads, execCtx?.uploadCache, `img:${i}`, request.images[i], {
            ...uploadControls,
            idempotencyKey: deriveChildIdempotencyKey(idempotencyKey, `-img${i}`),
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

    const submitControls: RequestControlOptions =
      sharedDeadline !== undefined ? { ...request, deadlineAt: sharedDeadline } : request;
    return submitMediaTask(ctx, {
      modality: domain,
      model: request.model,
      endpoint: basePath,
      payload,
      keyPrefix,
      operation: request.operation.trim(),
      idempotencyKey,
      controls: submitControls,
      execCtx,
    });
  };

  const submit = (request: SpatialGenerateRequest) => submitInternal(request);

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
  ): Promise<SpatialTaskState> => {
    const id = validateTaskId(taskId, `${domain} taskId`);
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `${basePath}/${encodeURIComponent(id)}`,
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
    return normalizeSpatialTaskState(domain, id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & {
      readonly model?: string;
      readonly idempotencyKey?: string;
      readonly operation?: string;
    } = {},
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
    request: SpatialGenerateRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<SpatialGenerationResult> => {
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts[domain]);
    const scopedRequest: SpatialGenerateRequest = {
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
