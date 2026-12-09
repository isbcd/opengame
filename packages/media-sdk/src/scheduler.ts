/**
 * Runtime-agnostic concurrency queue, multi-tier / per-tenant rate limiter,
 * and adaptive AIMD backpressure scheduler for `@opendesignai/media-sdk`.
 *
 * Designed for BOTH:
 *   - Local single-process apps (OpenGame Desktop, CLI, MCP, batch scripts):
 *     in-memory FIFO + priority queuing, plan-tier & per-model caps, AbortSignal cancellation,
 *     and adaptive 429 lane cooldowns out of the box.
 *   - Multi-tenant / multi-instance Cloud backends:
 *     per-user/workspace `scopeKey` isolation (Free user bursts never starve Pro users),
 *     dynamic billing limit resolution, and a pluggable `ConcurrencyLeaseAdapter` for Redis/DB locks.
 */

import { isMediaSdkError, MediaSdkError } from './errors.ts';
import { sleep } from './http.ts';
import type { MediaModality, MediaProgressEvent } from './types.ts';

/** AMR / upstream error codes that trigger adaptive lane backpressure & cooldown. */
export const BUSY_CONCURRENCY_ERROR_CODES: ReadonlySet<string> = Object.freeze(
  new Set([
    'server_busy',
    'upstream_capacity_unavailable',
    'upstream_rate_limited',
    'provider_concurrency_exceeded',
    'rate_limit_exceeded',
    'tier_limit_exceeded',
    'video_concurrency_limit_exceeded',
    'concurrency_limit_exceeded',
  ]),
);

/**
 * Default OpenDesign membership tier concurrency limits (mirrors production AMR tiers).
 * Always overridden when the caller supplies a live server-reported `limit` (e.g. from `/api/v1/billing/summary`).
 */
export const DEFAULT_PLAN_CONCURRENCY_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  free: 3,
  go: 10,
  plus: 20,
  pro: 30,
  max: 30,
  team: 30,
  enterprise: 30,
});

export type ConcurrencyLeaseRequest = {
  readonly scopeKey: string;
  readonly modality: MediaModality;
  readonly model?: string;
  readonly maxScopeConcurrent: number;
  readonly maxLaneConcurrent: number;
  readonly maxModelConcurrent?: number;
  readonly signal?: AbortSignal;
};

export type ConcurrencyLease = {
  readonly leaseId: string;
  release(): void | Promise<void>;
};

/**
 * Optional distributed lease adapter (e.g. Redis / Postgres) for multi-instance Cloud deployments.
 * Return `null` when slots are currently full (the scheduler will wait and retry cleanly).
 */
export interface ConcurrencyLeaseAdapter {
  tryAcquire(request: ConcurrencyLeaseRequest): Promise<ConcurrencyLease | null> | ConcurrencyLease | null;
}

export type ConcurrencyLimitResolverContext = {
  readonly scopeKey: string;
  readonly plan?: string;
  readonly modality: MediaModality;
  readonly model?: string;
};

export type MediaConcurrencyOptions = {
  /** Enable scheduler (true uses sensible defaults). */
  readonly enabled?: boolean;
  /**
   * Hard upper bound on concurrent active tasks per scope/user (e.g. OpenGame Desktop caps at 4).
   * When omitted, the resolved plan/server limit is used directly.
   */
  readonly maxConcurrent?: number;
  /** Default plan tier when a request does not specify `plan` (e.g. `'free'`, `'pro'`, or dynamic function). */
  readonly plan?: string | ((ctx: ConcurrencyLimitResolverContext) => string | undefined | Promise<string | undefined>);
  /** Server-reported dynamic concurrency limit (e.g. from `/api/v1/billing/summary`). Always wins over `planLimits`. */
  readonly limit?: number | ((ctx: ConcurrencyLimitResolverContext) => number | undefined | Promise<number | undefined>);
  /** Custom plan-to-concurrency table layered over `DEFAULT_PLAN_CONCURRENCY_LIMITS`. */
  readonly planLimits?: Readonly<Record<string, number>>;
  /** Optional per-modality concurrency caps per scope (e.g. `{ video: 2, image: 6 }`). */
  readonly perModality?: Readonly<Partial<Record<MediaModality, number>>>;
  /** Optional per-model concurrency caps per scope (e.g. `{ 'magi-2': 2 }`). */
  readonly perModel?: Readonly<Record<string, number>>;
  /** Maximum queued tasks per scope before failing fast with `queue_full` (default `100`). */
  readonly maxQueueDepth?: number;
  /** Initial adaptive cooldown on 429/busy hit in ms (default `3_000`). */
  readonly baseBusyCooldownMs?: number;
  /** Maximum adaptive cooldown on repeated 429/busy hits in ms (default `30_000`). */
  readonly maxBusyCooldownMs?: number;
  /** Idle duration after which a throttled lane resets to full capacity (default `60_000`). */
  readonly laneThrottleIdleTtlMs?: number;
  /** Automatic requeues when a task hits busy/429 BEFORE obtaining a remote taskId (default `3`, set `0` to disable). */
  readonly maxBusyRequeues?: number;
  /** Optional distributed lease adapter for multi-instance Cloud deployments. */
  readonly leaseAdapter?: ConcurrencyLeaseAdapter;
  /** Polling interval in ms when waiting on an external `leaseAdapter` (default `250`). */
  readonly leasePollIntervalMs?: number;
  /** Optional clock injection for deterministic testing. */
  readonly now?: () => number;
};

export type ScheduleTaskOptions = {
  readonly scopeKey?: string;
  readonly plan?: string;
  readonly modality: MediaModality;
  readonly model?: string;
  /** Higher priority runs earlier within the same scope (default `0`, ties break FIFO). */
  readonly priority?: number;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
  /**
   * Optional predicate indicating whether a remote taskId was already created.
   * Once true, the scheduler NEVER requeues on busy errors (preventing duplicate billing).
   */
  readonly hasSubmittedTask?: () => boolean;
};

export type LaneThrottleSnapshot = {
  readonly lane: string;
  readonly consecutiveHits: number;
  readonly effectiveMaxConcurrent: number;
  readonly cooldownUntil: number;
};

export type ConcurrencySchedulerStats = {
  readonly activeTotal: number;
  readonly queuedTotal: number;
  readonly activeByScope: Readonly<Record<string, number>>;
  readonly queuedByScope: Readonly<Record<string, number>>;
  readonly throttledLanes: readonly LaneThrottleSnapshot[];
};

type LaneThrottleState = {
  consecutiveHits: number;
  cooldownUntil: number;
  maxConcurrent: number;
  triggeredAt: number;
};

type QueuedWaiter = {
  readonly id: number;
  readonly scopeKey: string;
  readonly laneKey: string;
  readonly modelKey?: string;
  readonly modality: MediaModality;
  readonly model?: string;
  readonly priority: number;
  readonly enqueuedAt: number;
  readonly resolveLimits: () => { scopeMax: number; laneMax: number; modelMax?: number };
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
  resolve: (release: () => Promise<void>) => void;
  reject: (error: unknown) => void;
  abortHandler?: () => void;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  settled: boolean;
};

export function isBusyConcurrencyError(error: unknown): boolean {
  if (!isMediaSdkError(error)) return false;
  if (error.status === 429) return true;
  if (BUSY_CONCURRENCY_ERROR_CODES.has(error.code)) return true;
  return false;
}

export function createConcurrencyScheduler(options: MediaConcurrencyOptions = {}) {
  const nowFn = options.now ?? Date.now;
  const maxQueueDepth = Math.max(1, Math.min(1000, options.maxQueueDepth ?? 100));
  const baseBusyCooldownMs = Math.max(50, options.baseBusyCooldownMs ?? 3_000);
  const maxBusyCooldownMs = Math.max(baseBusyCooldownMs, options.maxBusyCooldownMs ?? 30_000);
  const laneThrottleIdleTtlMs = Math.max(1_000, options.laneThrottleIdleTtlMs ?? 60_000);
  const maxBusyRequeues = Math.max(0, Math.min(12, options.maxBusyRequeues ?? 3));
  const leasePollIntervalMs = Math.max(25, options.leasePollIntervalMs ?? 250);
  const planLimits: Record<string, number> = {
    ...DEFAULT_PLAN_CONCURRENCY_LIMITS,
    ...(options.planLimits ?? {}),
  };

  let nextWaiterId = 1;
  const activeByScope = new Map<string, number>();
  const activeByLane = new Map<string, number>();
  const activeByModel = new Map<string, number>();
  const throttles = new Map<string, LaneThrottleState>();
  const waiters: QueuedWaiter[] = [];
  let pumpTimer: ReturnType<typeof setTimeout> | undefined;
  let pumping = false;

  const laneKeyOf = (scopeKey: string, modality: MediaModality) => `${scopeKey}::${modality}`;
  const modelKeyOf = (scopeKey: string, model: string) => `${scopeKey}::model::${model}`;

  const getActiveThrottle = (laneKey: string, now: number): LaneThrottleState | undefined => {
    const state = throttles.get(laneKey);
    if (!state) return undefined;
    if (now >= state.cooldownUntil && now - Math.max(state.triggeredAt, state.cooldownUntil) > laneThrottleIdleTtlMs) {
      throttles.delete(laneKey);
      return undefined;
    }
    return state;
  };

  const resolveBaseLimits = async (
    ctx: ConcurrencyLimitResolverContext,
  ): Promise<{ scopeMax: number; laneMax: number; modelMax?: number }> => {
    let rawLimit: number | undefined;
    if (typeof options.limit === 'function') {
      rawLimit = await options.limit(ctx);
    } else if (typeof options.limit === 'number') {
      rawLimit = options.limit;
    }

    let scopeMax: number;
    if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1) {
      scopeMax = Math.floor(rawLimit);
    } else {
      let plan = ctx.plan;
      if (!plan) {
        plan = typeof options.plan === 'function' ? await options.plan(ctx) : options.plan;
      }
      const normalizedPlan = plan?.trim().toLowerCase() ?? 'free';
      scopeMax = Object.hasOwn(planLimits, normalizedPlan) ? planLimits[normalizedPlan] : planLimits.free;
    }

    if (typeof options.maxConcurrent === 'number' && Number.isFinite(options.maxConcurrent) && options.maxConcurrent >= 1) {
      scopeMax = Math.min(scopeMax, Math.floor(options.maxConcurrent));
    }
    scopeMax = Math.max(1, scopeMax);

    const modCap = options.perModality?.[ctx.modality];
    const laneMax =
      typeof modCap === 'number' && Number.isFinite(modCap) && modCap >= 1
        ? Math.min(scopeMax, Math.floor(modCap))
        : scopeMax;

    const rawModelCap = ctx.model && options.perModel && Object.hasOwn(options.perModel, ctx.model)
      ? options.perModel[ctx.model]
      : undefined;
    const modelMax =
      typeof rawModelCap === 'number' && Number.isFinite(rawModelCap) && rawModelCap >= 1
        ? Math.min(laneMax, Math.floor(rawModelCap))
        : undefined;

    return { scopeMax, laneMax, modelMax };
  };

  const cleanupWaiter = (waiter: QueuedWaiter) => {
    if (waiter.abortHandler && waiter.signal) {
      waiter.signal.removeEventListener('abort', waiter.abortHandler);
      waiter.abortHandler = undefined;
    }
    if (waiter.deadlineTimer) {
      clearTimeout(waiter.deadlineTimer);
      waiter.deadlineTimer = undefined;
    }
  };

  const removeWaiter = (waiter: QueuedWaiter) => {
    const idx = waiters.indexOf(waiter);
    if (idx !== -1) waiters.splice(idx, 1);
    cleanupWaiter(waiter);
  };

  const schedulePump = (delayMs: number) => {
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = undefined;
      void pump();
    }, Math.max(10, delayMs));
    // Never keep Node event loop alive solely because of a cooldown timer
    if (typeof pumpTimer === 'object' && pumpTimer && 'unref' in pumpTimer && typeof pumpTimer.unref === 'function') {
      pumpTimer.unref();
    }
  };

  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      let nextRetryDelayMs: number | undefined;

      // Sort queue: higher priority first, FIFO within equal priority
      waiters.sort((a, b) => b.priority - a.priority || a.enqueuedAt - b.enqueuedAt || a.id - b.id);

      let i = 0;
      while (i < waiters.length) {
        const waiter = waiters[i];
        if (waiter.settled) {
          removeWaiter(waiter);
          continue;
        }
        const now = nowFn();
        const { scopeMax, laneMax, modelMax } = waiter.resolveLimits();
        const throttle = getActiveThrottle(waiter.laneKey, now);

        if (throttle && throttle.cooldownUntil > now) {
          const waitMs = throttle.cooldownUntil - now;
          nextRetryDelayMs = nextRetryDelayMs === undefined ? waitMs : Math.min(nextRetryDelayMs, waitMs);
          i++;
          continue;
        }

        const effectiveLaneMax = throttle ? Math.min(laneMax, throttle.maxConcurrent) : laneMax;
        const scopeActive = activeByScope.get(waiter.scopeKey) ?? 0;
        const laneActive = activeByLane.get(waiter.laneKey) ?? 0;
        const modelActive = waiter.modelKey ? (activeByModel.get(waiter.modelKey) ?? 0) : 0;

        if (
          scopeActive >= scopeMax ||
          laneActive >= effectiveLaneMax ||
          (modelMax !== undefined && modelActive >= modelMax)
        ) {
          i++;
          continue;
        }

        let externalLease: ConcurrencyLease | null = null;
        if (options.leaseAdapter) {
          try {
            externalLease = await options.leaseAdapter.tryAcquire({
              scopeKey: waiter.scopeKey,
              modality: waiter.modality,
              model: waiter.model,
              maxScopeConcurrent: scopeMax,
              maxLaneConcurrent: effectiveLaneMax,
              maxModelConcurrent: modelMax,
              signal: waiter.signal,
            });
          } catch (leaseErr) {
            waiter.settled = true;
            removeWaiter(waiter);
            waiter.reject(leaseErr);
            continue;
          }
          if (!externalLease) {
            nextRetryDelayMs =
              nextRetryDelayMs === undefined
                ? leasePollIntervalMs
                : Math.min(nextRetryDelayMs, leasePollIntervalMs);
            i++;
            continue;
          }
          // Re-check waiter wasn't aborted during async tryAcquire
          if (waiter.settled) {
            await Promise.resolve(externalLease.release()).catch(() => {});
            removeWaiter(waiter);
            continue;
          }
        }

        // Grant slot!
        waiter.settled = true;
        removeWaiter(waiter);
        activeByScope.set(waiter.scopeKey, scopeActive + 1);
        activeByLane.set(waiter.laneKey, laneActive + 1);
        if (waiter.modelKey) activeByModel.set(waiter.modelKey, modelActive + 1);

        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          const nextScope = Math.max(0, (activeByScope.get(waiter.scopeKey) ?? 1) - 1);
          if (nextScope === 0) activeByScope.delete(waiter.scopeKey);
          else activeByScope.set(waiter.scopeKey, nextScope);

          const nextLane = Math.max(0, (activeByLane.get(waiter.laneKey) ?? 1) - 1);
          if (nextLane === 0) activeByLane.delete(waiter.laneKey);
          else activeByLane.set(waiter.laneKey, nextLane);

          if (waiter.modelKey) {
            const nextModel = Math.max(0, (activeByModel.get(waiter.modelKey) ?? 1) - 1);
            if (nextModel === 0) activeByModel.delete(waiter.modelKey);
            else activeByModel.set(waiter.modelKey, nextModel);
          }

          if (externalLease) {
            await Promise.resolve(externalLease.release()).catch(() => {});
          }
          void pump();
        };

        waiter.resolve(release);
      }

      if (waiters.length > 0 && nextRetryDelayMs !== undefined) {
        schedulePump(nextRetryDelayMs);
      }
    } finally {
      pumping = false;
    }
  };

  const recordBusy = (
    scopeKey: string,
    modality: MediaModality,
    retryAfterMs?: number,
    baseLaneMax = 4,
  ): number => {
    const now = nowFn();
    const key = laneKeyOf(scopeKey, modality);
    const prev = getActiveThrottle(key, now);
    const consecutiveHits = (prev?.consecutiveHits ?? 0) + 1;
    const prevCap = prev?.maxConcurrent ?? baseLaneMax;
    const nextCap = Math.max(1, Math.floor(prevCap / 2));
    const computedBackoff = Math.min(maxBusyCooldownMs, baseBusyCooldownMs * Math.pow(2, consecutiveHits - 1));
    const cooldownMs =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(maxBusyCooldownMs, Math.max(baseBusyCooldownMs, retryAfterMs))
        : computedBackoff;
    const cooldownUntil = now + cooldownMs;
    throttles.set(key, {
      consecutiveHits,
      cooldownUntil,
      maxConcurrent: nextCap,
      triggeredAt: now,
    });
    if (waiters.length > 0) {
      schedulePump(cooldownMs);
    }
    return cooldownMs;
  };

  const recordSuccess = (scopeKey: string, modality: MediaModality, baseLaneMax = 4): void => {
    const now = nowFn();
    const key = laneKeyOf(scopeKey, modality);
    const prev = getActiveThrottle(key, now);
    if (!prev) return;
    const nextCap = Math.min(baseLaneMax, prev.maxConcurrent + 1);
    if (nextCap >= baseLaneMax && prev.consecutiveHits <= 1) {
      throttles.delete(key);
    } else {
      throttles.set(key, {
        consecutiveHits: Math.max(0, prev.consecutiveHits - 1),
        cooldownUntil: Math.min(prev.cooldownUntil, now),
        maxConcurrent: nextCap,
        triggeredAt: now,
      });
    }
    if (waiters.length > 0) void pump();
  };

  const acquireSlot = async (
    taskOpts: ScheduleTaskOptions,
    limits: { scopeMax: number; laneMax: number; modelMax?: number },
  ): Promise<() => Promise<void>> => {
    if (taskOpts.signal?.aborted) {
      throw new MediaSdkError('Media task cancelled while waiting in concurrency queue', {
        code: 'aborted',
        source: 'local',
        retryable: false,
      });
    }
    const now = nowFn();
    if (taskOpts.deadlineAt !== undefined && taskOpts.deadlineAt <= now) {
      throw new MediaSdkError('Media task timed out before acquiring a concurrency slot', {
        code: 'timeout',
        source: 'local',
        retryable: true,
      });
    }

    const scopeKey = taskOpts.scopeKey?.trim() || 'default';
    const scopeQueued = waiters.filter(w => w.scopeKey === scopeKey && !w.settled).length;
    if (scopeQueued >= maxQueueDepth) {
      throw new MediaSdkError(
        `Local concurrency queue depth limit (${maxQueueDepth}) exceeded for scope "${scopeKey}"`,
        {
          code: 'queue_full',
          source: 'local',
          retryable: true,
        },
      );
    }

    const laneKey = laneKeyOf(scopeKey, taskOpts.modality);
    const modelKey = taskOpts.model ? modelKeyOf(scopeKey, taskOpts.model) : undefined;

    // Emit local queue progress if the task will actually wait behind active/throttled slots
    const throttle = getActiveThrottle(laneKey, now);
    const willWait =
      (activeByScope.get(scopeKey) ?? 0) >= limits.scopeMax ||
      (activeByLane.get(laneKey) ?? 0) >= (throttle ? Math.min(limits.laneMax, throttle.maxConcurrent) : limits.laneMax) ||
      (modelKey !== undefined && limits.modelMax !== undefined && (activeByModel.get(modelKey) ?? 0) >= limits.modelMax) ||
      Boolean(throttle && throttle.cooldownUntil > now);

    if (willWait && taskOpts.onProgress) {
      await taskOpts.onProgress({
        phase: 'queued_locally',
        modality: taskOpts.modality,
        model: taskOpts.model,
        queuePosition: scopeQueued + 1,
        queueDepth: scopeQueued + 1,
      });
    }

    return new Promise<() => Promise<void>>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        id: nextWaiterId++,
        scopeKey,
        laneKey,
        modelKey,
        modality: taskOpts.modality,
        model: taskOpts.model,
        priority: taskOpts.priority ?? 0,
        enqueuedAt: now,
        resolveLimits: () => limits,
        signal: taskOpts.signal,
        deadlineAt: taskOpts.deadlineAt,
        onProgress: taskOpts.onProgress,
        resolve,
        reject,
        settled: false,
      };

      if (taskOpts.signal) {
        waiter.abortHandler = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          removeWaiter(waiter);
          reject(
            new MediaSdkError('Media task cancelled while waiting in concurrency queue', {
              code: 'aborted',
              source: 'local',
              retryable: false,
            }),
          );
        };
        taskOpts.signal.addEventListener('abort', waiter.abortHandler, { once: true });
      }

      if (taskOpts.deadlineAt !== undefined) {
        const remaining = Math.max(1, taskOpts.deadlineAt - nowFn());
        waiter.deadlineTimer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          removeWaiter(waiter);
          reject(
            new MediaSdkError('Media task timed out while waiting in concurrency queue', {
              code: 'timeout',
              source: 'local',
              retryable: true,
            }),
          );
        }, remaining);
        if (typeof waiter.deadlineTimer === 'object' && waiter.deadlineTimer && 'unref' in waiter.deadlineTimer && typeof waiter.deadlineTimer.unref === 'function') {
          waiter.deadlineTimer.unref();
        }
      }

      waiters.push(waiter);
      void pump();
    });
  };

  /**
   * Run an async media operation inside the concurrency & adaptive backpressure scheduler.
   * Automatically queues when slots are full, cools down on 429/busy hits, and optionally requeues
   * BEFORE a remote taskId is created (never requeues after a remote taskId exists).
   */
  const run = async <T>(taskOpts: ScheduleTaskOptions, fn: () => Promise<T>): Promise<T> => {
    const scopeKey = taskOpts.scopeKey?.trim() || 'default';
    let requeueCount = 0;

    while (true) {
      const limits = await resolveBaseLimits({
        scopeKey,
        plan: taskOpts.plan,
        modality: taskOpts.modality,
        model: taskOpts.model,
      });

      const release = await acquireSlot(taskOpts, limits);
      try {
        const result = await fn();
        recordSuccess(scopeKey, taskOpts.modality, limits.laneMax);
        return result;
      } catch (err) {
        if (isBusyConcurrencyError(err)) {
          const retryAfterMs = isMediaSdkError(err) ? err.retryAfterMs : undefined;
          const cooldownMs = recordBusy(scopeKey, taskOpts.modality, retryAfterMs, limits.laneMax);
          const alreadySubmitted = taskOpts.hasSubmittedTask?.() ?? false;
          const hasBudget =
            taskOpts.deadlineAt === undefined || nowFn() + cooldownMs < taskOpts.deadlineAt;

          if (!alreadySubmitted && requeueCount < maxBusyRequeues && hasBudget && !taskOpts.signal?.aborted) {
            requeueCount++;
            await release();
            await taskOpts.onProgress?.({
              phase: 'queued_locally',
              modality: taskOpts.modality,
              model: taskOpts.model,
              attempt: requeueCount,
            });
            await sleep(Math.min(cooldownMs, 5_000), taskOpts.signal);
            continue;
          }
        }
        throw err;
      } finally {
        await release();
      }
    }
  };

  const stats = (): ConcurrencySchedulerStats => {
    const now = nowFn();
    const activeScopeObj: Record<string, number> = {};
    let activeTotal = 0;
    for (const [k, v] of activeByScope.entries()) {
      activeScopeObj[k] = v;
      activeTotal += v;
    }
    const queuedScopeObj: Record<string, number> = {};
    let queuedTotal = 0;
    for (const w of waiters) {
      if (w.settled) continue;
      queuedScopeObj[w.scopeKey] = (queuedScopeObj[w.scopeKey] ?? 0) + 1;
      queuedTotal++;
    }
    const throttledLanes: LaneThrottleSnapshot[] = [];
    for (const [lane] of throttles.entries()) {
      const active = getActiveThrottle(lane, now);
      if (active) {
        throttledLanes.push({
          lane,
          consecutiveHits: active.consecutiveHits,
          effectiveMaxConcurrent: active.maxConcurrent,
          cooldownUntil: active.cooldownUntil,
        });
      }
    }
    return {
      activeTotal,
      queuedTotal,
      activeByScope: activeScopeObj,
      queuedByScope: queuedScopeObj,
      throttledLanes,
    };
  };

  const reset = (): void => {
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = undefined;
    }
    throttles.clear();
  };

  return {
    run,
    recordBusy,
    recordSuccess,
    stats,
    reset,
  };
}

export type MediaConcurrencyScheduler = ReturnType<typeof createConcurrencyScheduler>;
