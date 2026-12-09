/**
 * Shared async task lifecycle engine (idempotent submit, retry, checkpoint emission, and polling).
 */

import { MediaSdkError } from './errors.ts';
import {
  createIdempotencyKey,
  retryIdempotentSubmit,
  retryRead,
  sleep,
  validateIdempotencyKey,
  validateTaskId,
  type ResolvedClientContext,
} from './http.ts';
import type { MediaModality, RequestControlOptions, TaskSubmissionReceipt } from './types.ts';

export type SubmitMediaTaskOptions = {
  readonly modality: MediaModality;
  readonly model: string;
  readonly endpoint: string;
  readonly payload: Record<string, unknown>;
  readonly keyPrefix: string;
  readonly operation?: string;
  readonly idempotencyKey?: string;
  readonly controls: RequestControlOptions;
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
        headers: {
          ...(opts.controls.headers ?? {}),
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(opts.payload),
        signal: opts.controls.signal,
        timeoutMs: ctx.timeouts.request,
        deadlineAt: opts.controls.deadlineAt,
      });
    },
    {
      enabled: ctx.idempotentRetries,
      signal: opts.controls.signal,
      deadlineAt: opts.controls.deadlineAt,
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
  await opts.controls.onTaskSubmitted?.(checkpoint);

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
  readonly fetchState: () => Promise<TState>;
  readonly getStatus: (state: TState) => string;
  readonly getError: (state: TState) => { readonly code?: string; readonly message?: string; readonly retryable?: boolean } | undefined;
};

export async function pollTaskUntilTerminal<TState>(
  ctx: ResolvedClientContext,
  opts: PollTaskOptions<TState>,
): Promise<TState> {
  const intervalMs = Math.max(50, opts.pollIntervalMs ?? ctx.pollIntervalMs);
  const effectiveDeadline =
    opts.deadlineAt !== undefined
      ? opts.deadlineAt
      : Date.now() + (opts.timeoutMs ?? ctx.timeouts[opts.modality]);

  let attempt = 0;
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
      throw new MediaSdkError(`${opts.modality} task ${opts.taskId} timed out`, {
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

    const state = await retryRead(() => opts.fetchState(), {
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

    const status = opts.getStatus(state).toLowerCase();
    if (status === 'succeeded' || status === 'completed') {
      await ctx.emitProgress(
        { phase: 'succeeded', modality: opts.modality, model: opts.model, taskId: opts.taskId },
        opts.onProgress,
      );
      return state;
    }
    if (status === 'failed' || status === 'expired' || status === 'cancelled' || status === 'canceled') {
      const err = opts.getError(state);
      const code = err?.code || (status === 'expired' ? 'expired' : status === 'failed' ? 'provider_error' : 'cancelled');
      await ctx.emitProgress(
        { phase: 'failed', modality: opts.modality, model: opts.model, taskId: opts.taskId },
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
        { phase: 'queued', modality: opts.modality, model: opts.model, taskId: opts.taskId, attempt },
        opts.onProgress,
      );
      continue;
    }
    if (status === 'running' || status === 'processing' || status === 'in_progress') {
      await ctx.emitProgress(
        { phase: 'running', modality: opts.modality, model: opts.model, taskId: opts.taskId, attempt },
        opts.onProgress,
      );
      continue;
    }
    throw new MediaSdkError(`OpenDesign ${opts.modality} task ${opts.taskId} returned unknown status "${status}"`, {
      code: 'unknown_task_status',
      source: 'api',
      taskId: opts.taskId,
    });
  }
}
