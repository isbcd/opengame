/**
 * Shared async task lifecycle engine (idempotent submit, retry, checkpoint emission, and polling).
 */

import { MediaSdkError, isMediaSdkError } from './errors.ts';
import {
  createIdempotencyKey,
  resolveAttributionHeaders,
  retryIdempotentSubmit,
  retryRead,
  sleep,
  validateIdempotencyKey,
  validateTaskId,
  type ResolvedClientContext,
} from './http.ts';
import type {
  MediaAssetInput,
  MediaModality,
  RequestControlOptions,
  SubmitRetryOptions,
  TaskSubmissionReceipt,
  UploadOptions,
} from './types.ts';
import type { UploadsNamespace } from './uploads.ts';

export type InternalExecutionContext = {
  readonly uploadCache?: Map<string, string>;
  readonly schedulerActive?: boolean;
};

export async function resolveCachedAssetId(
  uploads: UploadsNamespace,
  cache: Map<string, string> | undefined,
  cacheKey: string,
  input: MediaAssetInput,
  options: UploadOptions,
): Promise<string> {
  const cached = cache?.get(cacheKey);
  if (cached) return cached;
  const assetId = await uploads.resolveAssetId(input, options);
  cache?.set(cacheKey, assetId);
  return assetId;
}

export type SubmitMediaTaskOptions = {
  readonly modality: MediaModality;
  readonly model: string;
  readonly endpoint: string;
  readonly payload: Record<string, unknown>;
  readonly keyPrefix: string;
  readonly operation?: string;
  readonly idempotencyKey?: string;
  readonly controls: RequestControlOptions;
  readonly execCtx?: InternalExecutionContext;
};

/** Shared idempotent task submission + retry + durable checkpoint emission across all 5 modalities. */
export async function submitMediaTask(
  ctx: ResolvedClientContext,
  opts: SubmitMediaTaskOptions,
): Promise<TaskSubmissionReceipt> {
  const model = opts.model.trim();
  const idempotencyKey = opts.idempotencyKey
    ? validateIdempotencyKey(opts.idempotencyKey)
    : opts.controls.idempotencyKey
      ? validateIdempotencyKey(opts.controls.idempotencyKey)
      : createIdempotencyKey(opts.keyPrefix);

  const clientAttributionHeaders = !opts.controls.attribution
    ? resolveAttributionHeaders(ctx.options.attribution, idempotencyKey)
    : {};
  const requestAttributionHeaders = opts.controls.attribution
    ? resolveAttributionHeaders(opts.controls.attribution, idempotencyKey)
    : {};

  const requestHeaders: Record<string, string> = {
    ...clientAttributionHeaders,
    ...(opts.controls.headers ?? {}),
    ...requestAttributionHeaders,
    'Idempotency-Key': idempotencyKey,
  };

  const requestTimeoutMs = opts.controls.timeoutMs ?? ctx.timeouts.request;
  const effectiveDeadline =
    opts.controls.deadlineAt !== undefined && opts.controls.timeoutMs !== undefined
      ? Math.min(opts.controls.deadlineAt, Date.now() + opts.controls.timeoutMs)
      : opts.controls.deadlineAt !== undefined
        ? opts.controls.deadlineAt
        : opts.controls.timeoutMs !== undefined
          ? Date.now() + opts.controls.timeoutMs
          : undefined;

  const mergedRetry: SubmitRetryOptions = {
    policy: ctx.submitRetryPolicy,
    ...(ctx.options.submitRetry ?? {}),
    ...(opts.controls.submitRetry ?? {}),
  };
  const retriesEnabled = ctx.idempotentRetries || opts.controls.submitRetry !== undefined;

  await ctx.emitProgress(
    { phase: 'submitting', modality: opts.modality, model },
    opts.controls.onProgress,
  );

  const { data } = await retryIdempotentSubmit(
    async attempt => {
      if (attempt > 1) {
        await ctx.emitProgress(
          { phase: 'submitting', modality: opts.modality, model, attempt },
          opts.controls.onProgress,
        );
      }
      return ctx.apiJson<Record<string, unknown>>(opts.endpoint, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(opts.payload),
        signal: opts.controls.signal,
        timeoutMs: requestTimeoutMs,
        deadlineAt: effectiveDeadline,
        auth: opts.controls.auth,
        workspaceId: opts.controls.workspaceId,
        scopeKey: opts.controls.scopeKey,
        maxResponseBytes: opts.controls.maxResponseBytes,
      });
    },
    {
      enabled: retriesEnabled,
      policy: mergedRetry.policy,
      maxAttempts: mergedRetry.maxAttempts,
      maxTransportRetries: mergedRetry.maxTransportRetries,
      maxInProgressRetries: mergedRetry.maxInProgressRetries,
      maxBusyRetries: mergedRetry.maxBusyRetries,
      schedulerActive: opts.execCtx?.schedulerActive === true,
      baseDelayMs: mergedRetry.baseDelayMs,
      signal: opts.controls.signal,
      deadlineAt: effectiveDeadline,
      verifyBeforeRetry: ctx.options.verifyBeforeRetry,
      onRetry: async attempt => {
        await ctx.emitProgress(
          { phase: 'reconnecting', modality: opts.modality, model, attempt },
          opts.controls.onProgress,
        );
      },
    },
  );

  const taskId = validateTaskId(typeof data.task_id === 'string' ? data.task_id : '', `${opts.modality} task_id`);
  const receipt: TaskSubmissionReceipt = {
    taskId,
    status: typeof data.status === 'string' ? data.status : 'queued',
    model,
    idempotencyKey,
    raw: data,
  };

  const checkpoint = {
    modality: opts.modality,
    model: receipt.model,
    taskId: receipt.taskId,
    idempotencyKey,
    ...(opts.operation ? { operation: opts.operation } : {}),
    submittedAt: Date.now(),
  };
  await ctx.options.onTaskSubmitted?.(checkpoint);
  if (opts.controls.onTaskSubmitted && opts.controls.onTaskSubmitted !== ctx.options.onTaskSubmitted) {
    await opts.controls.onTaskSubmitted(checkpoint);
  }

  return receipt;
}

export type PollTaskOptions<TState> = {
  readonly modality: MediaModality;
  readonly model?: string;
  readonly taskId: string;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: RequestControlOptions['onProgress'];
  readonly fetchState: (effectiveDeadline: number) => Promise<TState>;
  readonly getStatus: (state: TState) => string;
  readonly getError: (state: TState) => { readonly code?: string; readonly message?: string; readonly retryable?: boolean } | undefined;
};

export async function pollTaskUntilTerminal<TState>(
  ctx: ResolvedClientContext,
  opts: PollTaskOptions<TState>,
): Promise<TState> {
  const intervalMs = Math.max(50, opts.pollIntervalMs ?? ctx.pollIntervalMs);
  const deadlineFromTimeout = Date.now() + (opts.timeoutMs ?? ctx.timeouts[opts.modality]);
  const effectiveDeadline =
    opts.deadlineAt !== undefined
      ? opts.timeoutMs !== undefined
        ? Math.min(opts.deadlineAt, deadlineFromTimeout)
        : opts.deadlineAt
      : deadlineFromTimeout;

  let attempt = 0;
  let lastObservedStatus: string | undefined;
  for (;;) {
    if (opts.signal?.aborted) {
      throw new MediaSdkError(`Polling ${opts.modality} task ${opts.taskId} aborted`, {
        code: 'aborted',
        source: 'local',
        taskId: opts.taskId,
        cause: opts.signal.reason,
      });
    }
    const remaining = effectiveDeadline - Date.now();
    if (remaining <= 0) {
      const statusSuffix = lastObservedStatus ? ` (last status: ${lastObservedStatus})` : '';
      throw new MediaSdkError(`${opts.modality} task ${opts.taskId} timed out${statusSuffix}`, {
        code: 'timeout',
        source: 'api',
        retryable: true,
        taskId: opts.taskId,
      });
    }
    if (attempt > 0) {
      await sleep(Math.min(intervalMs, remaining), opts.signal);
    }
    attempt += 1;

    let state: TState;
    try {
      state = await retryRead(() => opts.fetchState(effectiveDeadline), {
        maxAttempts: 5,
        signal: opts.signal,
        deadlineAt: effectiveDeadline,
        verifyBeforeRetry: ctx.options.verifyBeforeRetry,
        onRetry: async retryAttempt => {
          await ctx.emitProgress(
            { phase: 'reconnecting', modality: opts.modality, model: opts.model, taskId: opts.taskId, attempt: retryAttempt },
            opts.onProgress,
          );
        },
      });
    } catch (error) {
      if (isMediaSdkError(error)) {
        const needsTaskId = !error.taskId;
        const needsStatusNote =
          error.code === 'timeout' && Boolean(lastObservedStatus) && !error.message.includes('last status:');
        if (needsTaskId || needsStatusNote) {
          const message = needsStatusNote
            ? `${error.message} (last status: ${lastObservedStatus})`
            : error.message;
          throw new MediaSdkError(message, {
            code: error.code,
            source: error.source,
            category: error.category,
            status: error.status,
            retryable: error.retryable,
            remoteTerminal: error.remoteTerminal,
            invalidParam: error.invalidParam,
            invalidReason: error.invalidReason,
            issues: error.issues,
            retryAfterMs: error.retryAfterMs,
            taskId: error.taskId ?? opts.taskId,
            originalTaskId: error.originalTaskId,
            requestId: error.requestId,
            cause: error.cause ?? error,
          });
        }
      }
      throw error;
    }

    const rawStatus = opts.getStatus(state).trim();
    const status = rawStatus.toLowerCase();
    if (rawStatus) {
      lastObservedStatus = rawStatus;
    }
    if (status === 'succeeded' || status === 'completed') {
      await ctx.emitProgress(
        { phase: 'succeeded', modality: opts.modality, model: opts.model, taskId: opts.taskId, status: rawStatus || status },
        opts.onProgress,
      );
      return state;
    }
    if (status === 'failed' || status === 'expired' || status === 'cancelled' || status === 'canceled') {
      const err = opts.getError(state);
      const code = err?.code || (status === 'expired' ? 'expired' : status === 'failed' ? 'provider_error' : 'cancelled');
      await ctx.emitProgress(
        { phase: 'failed', modality: opts.modality, model: opts.model, taskId: opts.taskId, status: rawStatus || status },
        opts.onProgress,
      );
      throw new MediaSdkError(
        err?.message
          ? `OpenDesign ${opts.modality} task ${opts.taskId} ${status} (${code}): ${err.message}`
          : `OpenDesign ${opts.modality} task ${opts.taskId} ${status} (${code})`,
        {
          code,
          source: 'provider',
          retryable: err?.retryable ?? false,
          remoteTerminal: true,
          taskId: opts.taskId,
        },
      );
    }
    if (status === 'queued' || status === 'pending' || status === 'submitted') {
      await ctx.emitProgress(
        { phase: 'queued', modality: opts.modality, model: opts.model, taskId: opts.taskId, attempt, status: rawStatus || status },
        opts.onProgress,
      );
      continue;
    }
    if (status === 'running' || status === 'processing' || status === 'in_progress') {
      await ctx.emitProgress(
        { phase: 'running', modality: opts.modality, model: opts.model, taskId: opts.taskId, attempt, status: rawStatus || status },
        opts.onProgress,
      );
      continue;
    }
    // Treat forward-compatible unknown intermediate statuses as in-progress until terminal or deadline.
    const observed = rawStatus || 'unknown';
    lastObservedStatus = observed;
    await ctx.emitProgress(
      {
        phase: 'generating',
        modality: opts.modality,
        model: opts.model,
        taskId: opts.taskId,
        attempt,
        status: observed,
        unknownStatus: true,
      },
      opts.onProgress,
    );
  }
}
