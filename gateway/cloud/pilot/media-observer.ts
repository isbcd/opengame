/**
 * Turn-scoped BFF AMR media task observer for Cloud Pilot turns (OPEND-7941).
 *
 * Lazily polls read-only AMR media task endpoints (`audio`, `images`, `videos`, `3d`, `worlds`)
 * while a Pilot turn has in-flight remote media tasks, decoupling live progress cards from the
 * Agent's eventual `opendesign_job_read(wait_all)` call.
 */
import path from 'node:path';
import type {
  SuperAgentLiveMediaRemoteEndpoint,
  SuperAgentLiveMediaState,
} from '../../../shared/super-agent.ts';

export interface ObservedRemoteMediaTask {
  readonly remoteTaskId: string;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly stage?: string;
  readonly progress?: number;
  readonly queueReason?: 'concurrency_limit' | 'server_busy';
  readonly retryAfterMs?: number;
  readonly createdAtMs?: number;
  readonly startedAtMs?: number;
  readonly completedAtMs?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly retryable?: boolean;
}

export type PilotMediaTaskObserver = (input: {
  endpoint: SuperAgentLiveMediaRemoteEndpoint;
  remoteTaskId: string;
  signal?: AbortSignal;
}) => Promise<ObservedRemoteMediaTask | null>;

export interface ObservedMediaJobEvent {
  readonly jobKey: string;
  readonly remoteTaskId: string;
  readonly state: SuperAgentLiveMediaState;
  readonly stage: string;
  readonly queueReason?: 'concurrency_limit' | 'server_busy';
  readonly progress?: number;
  readonly remoteCompletedAt?: number;
  readonly observedAcceptedAtMs?: number;
  readonly exactFromAmr?: boolean;
  readonly superseded?: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface WatchMediaTaskInput {
  readonly jobKey: string;
  readonly remoteTaskId: string;
  readonly endpoint: SuperAgentLiveMediaRemoteEndpoint;
  readonly acceptedAt?: number;
}

export interface PilotMediaTurnObserver {
  watch(input: WatchMediaTaskInput): void;
  unwatch(jobKey: string): void;
  stop(): void;
  hasTasks(): boolean;
  isStopped(): boolean;
  isDisabled(): boolean;
}

export interface PilotMediaTurnObserverOptions {
  readonly observeTask: PilotMediaTaskObserver;
  readonly onUpdates: (updates: readonly ObservedMediaJobEvent[]) => void;
  readonly maxConcurrency?: number;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly warn?: (message: string, meta?: Record<string, unknown>) => void;
}

const DEFAULT_MAX_CONCURRENCY = 4;
const FAST_FIRST_POLL_MS = 1_000;
const SLOW_FIRST_POLL_MS = 2_000;
const SLOW_BASE_POLL_MS = 4_000;
const SLOW_MIN_RETRY_AFTER_MS = 2_000;
const SLOW_MAX_RETRY_AFTER_MS = 8_000;
const MAX_BACKOFF_MS = 15_000;
const MAX_NOT_FOUND_PER_TASK = 2;
const CIRCUIT_BREAKER_THRESHOLD = 10;

const boundObservers = new Map<string, PilotMediaTaskObserver>();

/** Binds a per-workspace-directory AMR media task observer; pass `undefined` on bridge close to clear. */
export function setPilotMediaTaskObserver(
  directory: string,
  observer: PilotMediaTaskObserver | undefined,
): void {
  const resolved = path.resolve(directory);
  if (observer) boundObservers.set(resolved, observer);
  else boundObservers.delete(resolved);
}

export function getPilotMediaTaskObserver(directory: string): PilotMediaTaskObserver | undefined {
  return boundObservers.get(path.resolve(directory));
}

function isFastEndpoint(endpoint: SuperAgentLiveMediaRemoteEndpoint): boolean {
  return endpoint === 'audio' || endpoint === 'images';
}

function jitteredMs(baseMs: number, random: () => number): number {
  const sample = Math.max(0, Math.min(1, random()));
  return Math.max(100, Math.round(baseMs * (0.85 + sample * 0.30)));
}

export function computeMediaPollIntervalMs(
  endpoint: SuperAgentLiveMediaRemoteEndpoint,
  elapsedMs: number,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
): number {
  if (isFastEndpoint(endpoint)) {
    const baseMs = elapsedMs < 15_000 ? 1_500 : elapsedMs < 60_000 ? 3_000 : 5_000;
    return jitteredMs(baseMs, random);
  }
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(SLOW_MAX_RETRY_AFTER_MS, Math.max(SLOW_MIN_RETRY_AFTER_MS, Math.round(retryAfterMs)));
  }
  return jitteredMs(SLOW_BASE_POLL_MS, random);
}

function errorStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function errorRetryAfterOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

interface WatchedTaskState {
  readonly jobKey: string;
  readonly remoteTaskId: string;
  readonly endpoint: SuperAgentLiveMediaRemoteEndpoint;
  readonly acceptedAt: number;
  nextPollAt: number;
  inFlight: boolean;
  notFoundCount: number;
}

export function createPilotMediaTurnObserver(
  options: PilotMediaTurnObserverOptions,
): PilotMediaTurnObserver {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? Math.random;
  const warn = options.warn ?? ((message, meta) => console.warn(message, meta));

  const tasks = new Map<string, WatchedTaskState>();
  const abortController = new AbortController();
  let stopped = false;
  let disabled = false;
  let warnedDisable = false;
  let consecutiveFailures = 0;
  let inFlightCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDueAt: number | undefined;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      timerDueAt = undefined;
    }
  };

  const disableObserver = (reason: string, meta?: Record<string, unknown>) => {
    disabled = true;
    if (!warnedDisable) {
      warnedDisable = true;
      warn(`[pilot-media-observer] Disabled for active turn: ${reason}`, meta);
    }
    stop();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    tasks.clear();
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };

  const scheduleNextTick = () => {
    if (stopped || disabled) {
      clearTimer();
      return;
    }
    if (inFlightCount >= maxConcurrency) return;
    let earliest: number | undefined;
    for (const task of tasks.values()) {
      if (task.inFlight) continue;
      if (earliest === undefined || task.nextPollAt < earliest) {
        earliest = task.nextPollAt;
      }
    }
    if (earliest === undefined) {
      clearTimer();
      return;
    }
    const delayMs = Math.max(0, earliest - now());
    if (timer && timerDueAt !== undefined && timerDueAt <= earliest) {
      return;
    }
    clearTimer();
    timerDueAt = earliest;
    timer = setTimeout(() => {
      timer = undefined;
      timerDueAt = undefined;
      void pump();
    }, delayMs);
    timer.unref?.();
  };

  const mapObservedToEvent = (
    task: WatchedTaskState,
    observed: ObservedRemoteMediaTask,
    observedAtMs: number,
  ): ObservedMediaJobEvent => {
    if (observed.status === 'succeeded') {
      return {
        jobKey: task.jobKey,
        remoteTaskId: task.remoteTaskId,
        state: 'running',
        stage: 'remote_ready',
        remoteCompletedAt: observed.completedAtMs ?? observedAtMs,
        observedAcceptedAtMs: task.acceptedAt,
        exactFromAmr: observed.completedAtMs !== undefined,
        ...(observed.progress !== undefined ? { progress: observed.progress } : {}),
      };
    }
    if (observed.status === 'cancelled') {
      return {
        jobKey: task.jobKey,
        remoteTaskId: task.remoteTaskId,
        state: 'failed',
        stage: 'cancelled',
        superseded: true,
        remoteCompletedAt: observed.completedAtMs ?? observedAtMs,
        observedAcceptedAtMs: task.acceptedAt,
        exactFromAmr: observed.completedAtMs !== undefined,
        errorCode: observed.errorCode,
        errorMessage: 'Cancelled',
      };
    }
    if (observed.status === 'failed') {
      return {
        jobKey: task.jobKey,
        remoteTaskId: task.remoteTaskId,
        state: 'failed',
        stage: 'failed',
        remoteCompletedAt: observed.completedAtMs ?? observedAtMs,
        observedAcceptedAtMs: task.acceptedAt,
        exactFromAmr: observed.completedAtMs !== undefined,
        errorCode: observed.errorCode,
        errorMessage: observed.errorMessage ?? observed.errorCode ?? 'Generation failed',
      };
    }
    if (observed.status === 'queued') {
      const stage =
        observed.queueReason === 'concurrency_limit'
          ? 'queued_concurrency'
          : observed.queueReason === 'server_busy'
            ? 'queued_busy'
            : observed.stage === 'queued_concurrency' || observed.stage === 'queued_busy'
              ? observed.stage
              : 'queued';
      return {
        jobKey: task.jobKey,
        remoteTaskId: task.remoteTaskId,
        state: 'queued',
        stage,
        ...(observed.queueReason ? { queueReason: observed.queueReason } : {}),
      };
    }
    return {
      jobKey: task.jobKey,
      remoteTaskId: task.remoteTaskId,
      state: 'running',
      stage: observed.stage && observed.stage !== 'queued' && observed.stage !== 'submitting'
        ? observed.stage
        : 'generating',
      ...(observed.progress !== undefined ? { progress: observed.progress } : {}),
    };
  };

  const pump = async (): Promise<void> => {
    if (stopped || disabled) return;
    const capacity = maxConcurrency - inFlightCount;
    if (capacity <= 0) return;

    const currentNow = now();
    const due: WatchedTaskState[] = [];
    for (const task of tasks.values()) {
      if (task.inFlight) continue;
      if (task.nextPollAt <= currentNow) {
        due.push(task);
        if (due.length >= capacity) break;
      }
    }
    if (due.length === 0) {
      scheduleNextTick();
      return;
    }

    // Rotate selected tasks to the back of Map insertion order for round-robin fairness.
    for (const task of due) {
      task.inFlight = true;
      inFlightCount += 1;
      tasks.delete(task.jobKey);
      tasks.set(task.jobKey, task);
    }

    const sweepUpdates: ObservedMediaJobEvent[] = [];

    await Promise.allSettled(
      due.map(async task => {
        try {
          const observed = await options.observeTask({
            endpoint: task.endpoint,
            remoteTaskId: task.remoteTaskId,
            signal: abortController.signal,
          });
          if (stopped || disabled || abortController.signal.aborted) return;

          if (observed === null) {
            disableObserver('media task observer unavailable or unauthorized for workspace', {
              endpoint: task.endpoint,
            });
            return;
          }

          consecutiveFailures = 0;
          task.notFoundCount = 0;

          // Ignore stale poll if this job was unwatched or switched to a newer remoteTaskId while in flight.
          const current = tasks.get(task.jobKey);
          if (!current || current !== task) return;

          const observedAtMs = now();
          const event = mapObservedToEvent(task, observed, observedAtMs);
          sweepUpdates.push(event);

          if (
            observed.status === 'succeeded'
            || observed.status === 'failed'
            || observed.status === 'cancelled'
          ) {
            tasks.delete(task.jobKey);
          } else {
            const elapsedMs = Math.max(0, observedAtMs - task.acceptedAt);
            const intervalMs = computeMediaPollIntervalMs(
              task.endpoint,
              elapsedMs,
              observed.retryAfterMs,
              random,
            );
            task.nextPollAt = observedAtMs + intervalMs;
          }
        } catch (error) {
          if (stopped || disabled || abortController.signal.aborted || isAbortError(error)) return;
          const current = tasks.get(task.jobKey);
          if (!current || current !== task) return;

          const status = errorStatusOf(error);
          if (status === 401 || status === 403) {
            disableObserver(`AMR returned HTTP ${status}`, {
              status,
              endpoint: task.endpoint,
            });
            return;
          }

          if (status === 404) {
            task.notFoundCount += 1;
            if (task.notFoundCount >= MAX_NOT_FOUND_PER_TASK) {
              tasks.delete(task.jobKey);
              return;
            }
            const observedAtMs = now();
            const elapsedMs = Math.max(0, observedAtMs - task.acceptedAt);
            task.nextPollAt = observedAtMs + computeMediaPollIntervalMs(task.endpoint, elapsedMs, undefined, random);
            return;
          }

          consecutiveFailures += 1;
          if (consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
            disableObserver(`circuit breaker tripped after ${consecutiveFailures} consecutive poll failures`, {
              status,
              endpoint: task.endpoint,
            });
            return;
          }
          const retryAfterMs = errorRetryAfterOf(error);
          const exponentialMs = 1_500 * 2 ** Math.min(consecutiveFailures - 1, 4);
          const backoffMs = Math.min(MAX_BACKOFF_MS, Math.max(retryAfterMs ?? 0, exponentialMs));
          const deferUntil = now() + backoffMs;
          task.nextPollAt = Math.max(task.nextPollAt, deferUntil);
          // Back off other queued tasks as well so a 429/5xx incident does not hammer upstream.
          for (const other of tasks.values()) {
            if (!other.inFlight) {
              other.nextPollAt = Math.max(other.nextPollAt, deferUntil);
            }
          }
        } finally {
          task.inFlight = false;
          inFlightCount = Math.max(0, inFlightCount - 1);
        }
      }),
    );

    if (!stopped && sweepUpdates.length > 0) {
      try {
        options.onUpdates(sweepUpdates);
      } catch (error) {
        warn('[pilot-media-observer] onUpdates handler threw', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!stopped && !disabled) {
      // Immediately drain any remaining due tasks if more were waiting behind the concurrency cap.
      const currentNowAfter = now();
      const hasMoreDue = [...tasks.values()].some(t => !t.inFlight && t.nextPollAt <= currentNowAfter);
      if (hasMoreDue && inFlightCount < maxConcurrency) {
        void pump();
      } else {
        scheduleNextTick();
      }
    }
  };

  return {
    watch(input) {
      if (stopped || disabled) return;
      const remoteTaskId = input.remoteTaskId.trim();
      if (!remoteTaskId) return;
      const existing = tasks.get(input.jobKey);
      if (existing && existing.remoteTaskId === remoteTaskId && existing.endpoint === input.endpoint) {
        return;
      }
      const currentNow = now();
      const acceptedAt = input.acceptedAt ?? currentNow;
      const firstDelayMs = isFastEndpoint(input.endpoint) ? FAST_FIRST_POLL_MS : SLOW_FIRST_POLL_MS;
      tasks.set(input.jobKey, {
        jobKey: input.jobKey,
        remoteTaskId,
        endpoint: input.endpoint,
        acceptedAt,
        nextPollAt: currentNow + firstDelayMs,
        inFlight: false,
        notFoundCount: 0,
      });
      scheduleNextTick();
    },
    unwatch(jobKey) {
      if (!tasks.delete(jobKey)) return;
      if (tasks.size === 0) clearTimer();
      else scheduleNextTick();
    },
    stop,
    hasTasks: () => tasks.size > 0,
    isStopped: () => stopped,
    isDisabled: () => disabled,
  };
}
