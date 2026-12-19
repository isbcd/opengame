/**
 * Workspace media generation admission, running-slot concurrency, and queue-window policy (OPEND-7848).
 *
 * Splits the workspace admission cap (Queued Cap = 80) from active execution concurrency
 * (Running Cap = 12) so burst workloads queue cleanly while worker slots stay bounded per workspace.
 */
import { and, eq, ne, sql } from 'drizzle-orm';
import { ProviderError } from '../../gateway/network.ts';
import {
  BALANCE_GATE_ERROR_CODES,
  CONCURRENCY_GATE_ERROR_CODES,
  PLAN_GATE_ERROR_CODES,
} from '../../shared/monetization-gate.ts';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import type { Database } from '../db/client.ts';
import type { AssetModality } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import {
  GatewayError,
  normalizeGatewayErrorCode,
  type GatewayTaskPollResult,
} from '../services/model-gateway.ts';

export const DEFAULT_QUEUED_CAP_PER_WORKSPACE = 80;
export const DEFAULT_RUNNING_CAP_PER_WORKSPACE = 12;
export const DEFAULT_VIDEO_BUSY_QUEUE_WINDOW_MS = 30 * 60_000;
export const DEFAULT_NON_VIDEO_BUSY_QUEUE_WINDOW_MS = 10 * 60_000;
export const MAX_SINGLE_STEP_RETRY_AFTER_MS = 60_000;
const BUSY_JITTER_RATIO = 0.2;

export const TRANSIENT_SERVER_BUSY_CODES = new Set<string>([
  'rate_limited',
  'rate_limit_exceeded',
  'upstream_rate_limited',
  'server_busy',
  'upstream_capacity_unavailable',
  'too_many_requests',
  'database_unavailable',
]);

export const CLOUD_MEDIA_MODALITY_POLL_TIMEOUT_MS: Readonly<Record<AssetModality, number>> = {
  image: 15 * 60_000,
  audio: 15 * 60_000,
  video: 30 * 60_000,
};

export function resolveCloudMediaPollTimeoutMs(modality: AssetModality): number {
  return CLOUD_MEDIA_MODALITY_POLL_TIMEOUT_MS[modality];
}

function resolvePositiveInt(configured: number | undefined, fallback: number): number {
  return configured !== undefined && Number.isInteger(configured) && configured > 0 ? configured : fallback;
}

export function resolveQueuedCapPerWorkspace(env?: NodeJS.ProcessEnv): number {
  return resolvePositiveInt(
    (env ? runtimeEnv.with(env) : runtimeEnv).number('mediaQueuedCap'),
    DEFAULT_QUEUED_CAP_PER_WORKSPACE,
  );
}

export function resolveRunningCapPerWorkspace(env?: NodeJS.ProcessEnv): number {
  return resolvePositiveInt(
    (env ? runtimeEnv.with(env) : runtimeEnv).number('mediaRunningCap'),
    DEFAULT_RUNNING_CAP_PER_WORKSPACE,
  );
}

export function defaultMaxBusyQueueWindowMs(
  modality: AssetModality,
  env?: NodeJS.ProcessEnv,
): number {
  if (modality === 'video') {
    return resolvePositiveInt(
      (env ? runtimeEnv.with(env) : runtimeEnv).number('mediaBusyQueueWindowMs'),
      DEFAULT_VIDEO_BUSY_QUEUE_WINDOW_MS,
    );
  }
  return DEFAULT_NON_VIDEO_BUSY_QUEUE_WINDOW_MS;
}

export function defaultMaxBusyRequeues(modality: AssetModality): number {
  return modality === 'video' ? 10 : 5;
}

export function defaultBusyBaseDelayMs(modality: AssetModality): number {
  return modality === 'video' ? 8_000 : 4_000;
}

export function defaultMaxSingleStepDelayMs(modality: AssetModality): number {
  return modality === 'video' ? 60_000 : 30_000;
}

export type CloudBusyClassification = {
  canRequeue: boolean;
  kind?: 'pre_submit_busy' | 'remote_terminal_busy';
  queueReason?: 'concurrency_limit' | 'server_busy';
  retryAfterMs?: number;
};

function isHardNonQueueableErrorCode(code: string): boolean {
  if (!code) return false;
  return (
    PLAN_GATE_ERROR_CODES.has(code)
    || BALANCE_GATE_ERROR_CODES.has(code)
    || code === 'model_limit_exceeded'
    || code === 'unauthorized'
    || code === 'unauthenticated'
    || code === 'forbidden_api_key'
    || code === 'invalid_request'
    || code === 'asset_too_large'
    || code === 'unsupported_media_type'
    || code === 'upstream_timeout'
    || code === 'timeout'
  );
}

export function classifyPreSubmitBusyError(error: unknown): CloudBusyClassification {
  if (!error || typeof error !== 'object') return { canRequeue: false };
  if (error instanceof Error && error.name === 'TimeoutError') return { canRequeue: false };
  const outcomeUnknown =
    error instanceof GatewayError
      ? error.outcomeUnknown
      : (error as { outcomeUnknown?: unknown }).outcomeUnknown === true;
  if (outcomeUnknown) return { canRequeue: false };

  const status =
    error instanceof GatewayError
      ? error.status
      : error instanceof ProviderError
        ? error.status
        : typeof (error as { status?: unknown }).status === 'number'
          ? ((error as { status: number }).status)
          : undefined;
  if (status === 408 || status === 504) return { canRequeue: false };

  const rawCode =
    error instanceof GatewayError
      ? error.code
      : typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : '';
  const rawUpstream =
    error instanceof GatewayError
      ? (error.upstreamCode ?? '')
      : error instanceof ProviderError
        ? (error.upstreamCode ?? '')
        : '';
  const code = rawCode ? normalizeGatewayErrorCode(rawCode) : '';
  const upstream = rawUpstream ? normalizeGatewayErrorCode(rawUpstream) : '';

  if (isHardNonQueueableErrorCode(code) || isHardNonQueueableErrorCode(upstream)) {
    return { canRequeue: false };
  }

  const retryAfterMs =
    error instanceof GatewayError && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0
      ? error.retryAfterMs
      : undefined;
  if (retryAfterMs !== undefined && retryAfterMs > MAX_SINGLE_STEP_RETRY_AFTER_MS) {
    return { canRequeue: false };
  }

  const isConcurrency =
    (code !== '' && CONCURRENCY_GATE_ERROR_CODES.has(code))
    || (upstream !== '' && CONCURRENCY_GATE_ERROR_CODES.has(upstream));
  const isBusy =
    isConcurrency
    || TRANSIENT_SERVER_BUSY_CODES.has(code)
    || TRANSIENT_SERVER_BUSY_CODES.has(upstream)
    || status === 429;
  if (!isBusy) return { canRequeue: false };

  return {
    canRequeue: true,
    kind: 'pre_submit_busy',
    queueReason: isConcurrency ? 'concurrency_limit' : 'server_busy',
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function classifyRemoteTerminalBusyError(
  pollError: NonNullable<GatewayTaskPollResult['error']>,
): CloudBusyClassification {
  if (pollError.outcomeUnknown) return { canRequeue: false };
  const code = pollError.code ? normalizeGatewayErrorCode(pollError.code) : '';
  const upstream = pollError.upstreamCode ? normalizeGatewayErrorCode(pollError.upstreamCode) : '';
  if (isHardNonQueueableErrorCode(code) || isHardNonQueueableErrorCode(upstream)) {
    return { canRequeue: false };
  }
  const retryAfterMs =
    typeof pollError.retryAfterMs === 'number' && pollError.retryAfterMs > 0
      ? pollError.retryAfterMs
      : undefined;
  if (retryAfterMs !== undefined && retryAfterMs > MAX_SINGLE_STEP_RETRY_AFTER_MS) {
    return { canRequeue: false };
  }
  const isConcurrency =
    (code !== '' && CONCURRENCY_GATE_ERROR_CODES.has(code))
    || (upstream !== '' && CONCURRENCY_GATE_ERROR_CODES.has(upstream));
  const isRetryableServerBusy =
    pollError.retryable === true
    && (TRANSIENT_SERVER_BUSY_CODES.has(code) || TRANSIENT_SERVER_BUSY_CODES.has(upstream));
  if (!isConcurrency && !isRetryableServerBusy) {
    return { canRequeue: false };
  }
  return {
    canRequeue: true,
    kind: 'remote_terminal_busy',
    queueReason: isConcurrency ? 'concurrency_limit' : 'server_busy',
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function computeBusyRequeueDelayMs(params: {
  modality: AssetModality;
  requeueIndex: number;
  retryAfterMs?: number;
  baseDelayMs?: number;
  jitterUnit?: () => number;
}): number {
  const base = params.baseDelayMs ?? defaultBusyBaseDelayMs(params.modality);
  const maxStep = defaultMaxSingleStepDelayMs(params.modality);
  const exp = Math.min(maxStep, base * (2 ** Math.max(0, params.requeueIndex - 1)));
  const unitRaw = params.jitterUnit ? params.jitterUnit() : Math.random();
  const unit = Number.isFinite(unitRaw) ? Math.min(1, Math.max(0, unitRaw)) : 0.5;
  const jitteredExp = Math.max(10, Math.round(exp * (1 + (unit * 2 - 1) * BUSY_JITTER_RATIO)));
  if (params.retryAfterMs !== undefined && params.retryAfterMs > 0) {
    const cappedRetryAfter = Math.min(params.retryAfterMs, MAX_SINGLE_STEP_RETRY_AFTER_MS);
    const jitteredRetryAfter = Math.round(cappedRetryAfter * (1 + unit * BUSY_JITTER_RATIO));
    return Math.max(jitteredExp, jitteredRetryAfter);
  }
  return jitteredExp;
}

/**
 * Counts currently `running` `media_generate` jobs in the workspace excluding the caller's job ID.
 */
export async function countWorkspaceRunningMediaJobs(
  db: Database,
  workspaceId: string,
  excludeJobId: string,
): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(jobs)
    .where(
      and(
        eq(jobs.workspaceId, workspaceId),
        eq(jobs.kind, 'media_generate'),
        eq(jobs.state, 'running'),
        ne(jobs.id, excludeJobId),
      ),
    );
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const first = rows[0] as Record<string, unknown> | undefined;
  if (first && typeof first.count === 'number' && Number.isFinite(first.count)) {
    return Math.max(0, first.count);
  }
  return rows.filter((entry) => {
    const id = (entry as { id?: unknown } | undefined)?.id;
    return typeof id === 'string' && id !== excludeJobId;
  }).length;
}
