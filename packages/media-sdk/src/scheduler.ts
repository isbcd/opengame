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
 *     dynamic billing limit resolution, pluggable `ConcurrencyLeaseAdapter` for Redis/DB locks,
 *     and pluggable `ThrottleStateAdapter` for distributed 429 cooldown sharing across pods.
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

/** Default upper bound on tracked per-lane throttle states to prevent unbounded memory growth. */
export const DEFAULT_MAX_TRACKED_THROTTLE_LANES = 4096;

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

export type SharedThrottleSnapshot = {
  readonly cooldownUntil: number;
  readonly consecutive429s: number;
};

export type ThrottleStateAdapter = {
  getCooldown(laneKey: string): Promise<SharedThrottleSnapshot | null> | SharedThrottleSnapshot | null;
  recordThrottle(
    laneKey: string,
    update: {
      readonly cooldownUntil: number;
      readonly consecutive429s: number;
      readonly retryAfterMs?: number;
      readonly now: number;
    },
  ): Promise<SharedThrottleSnapshot | void> | SharedThrottleSnapshot | void;
  recordSuccess?(laneKey: string, now: number): Promise<void> | void;
};

/**
 * Optional distributed lease adapter (e.g. Redis / Postgres) for multi-instance Cloud deployments.
 * Return `null` when slots are currently full (the scheduler will wait and retry cleanly).
 *
 * May optionally implement `getCooldown`, `recordThrottle`, and `recordSuccess` so a single
 * distributed adapter (e.g. Redis) can handle both concurrency leases and shared 429 cooldowns.
 */
export interface ConcurrencyLeaseAdapter {
  tryAcquire(request: ConcurrencyLeaseRequest): Promise<ConcurrencyLease | null> | ConcurrencyLease | null;
  getCooldown?(laneKey: string): Promise<SharedThrottleSnapshot | null> | SharedThrottleSnapshot | null;
  recordThrottle?(
    laneKey: string,
    update: {
      readonly cooldownUntil: number;
      readonly consecutive429s: number;
      readonly retryAfterMs?: number;
      readonly now: number;
    },
  ): Promise<SharedThrottleSnapshot | void> | SharedThrottleSnapshot | void;
  recordSuccess?(laneKey: string, now: number): Promise<void> | void;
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
  /** Maximum number of throttled scope/modality lanes tracked in memory before LRU eviction (default `4096`). */
  readonly maxTrackedThrottleLanes?: number;
  /** Automatic requeues when a task hits busy/429 BEFORE obtaining a remote taskId (default `3`, set `0` to disable). */
  readonly maxBusyRequeues?: number;
  /** Optional distributed lease adapter for multi-instance Cloud deployments. */
  readonly leaseAdapter?: ConcurrencyLeaseAdapter;
  /**
   * Optional distributed 429 cooldown adapter (e.g. Redis) shared across multi-instance deployments.
   * When omitted, falls back to optional throttle methods on `leaseAdapter` if present;
   * when neither is provided, uses the bounded in-process LRU throttle map.
   */
  readonly throttleAdapter?: ThrottleStateAdapter;
  /** Polling interval in ms when waiting on an external `leaseAdapter` (default `250`). */
  readonly leasePollIntervalMs?: number;
  /** Optional clock injection for deterministic testing. */
  readonly now?: () => number;
};

export type ScheduleRunContext = {
  readonly attempt: number;
  readonly requeueCount: number;
  readonly slotAcquiredAt: number;
  readonly attemptQueueWaitMs: number;
  readonly totalQueueWaitMs: number;
};

export type ScheduleRequeueInfo = {
  readonly requeueCount: number;
  readonly nextAttempt: number;
  readonly cooldownMs: number;
  readonly error: unknown;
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
  /** Invoked after releasing the slot/lease and before sleeping for AIMD cooldown on a pre-submit requeue. */
  readonly onRequeue?: (info: ScheduleRequeueInfo) => void | Promise<void>;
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
  if (error.source === 'storage' || error.source === 'download' || error.source === 'delivery') return false;
  if (error.status === 429) return true;
  if (BUSY_CONCURRENCY_ERROR_CODES.has(error.code)) return true;
  return false;
}

function hasSubmittedTaskId(error: unknown): boolean {
  if (!isMediaSdkError(error)) return false;
  if (error.remoteTerminal) return true;
  if (typeof error.taskId === 'string' && error.taskId.trim().length > 0) return true;
  if (typeof error.originalTaskId === 'string' && error.originalTaskId.trim().length > 0) return true;
  return false;
}

function isValidSharedThrottleSnapshot(value: unknown): value is SharedThrottleSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { cooldownUntil?: unknown; consecutive429s?: unknown };
  return (
    typeof candidate.cooldownUntil === 'number' &&
    Number.isFinite(candidate.cooldownUntil) &&
    typeof candidate.consecutive429s === 'number' &&
    Number.isFinite(candidate.consecutive429s)
  );
}

export function createConcurrencyScheduler(options: MediaConcurrencyOptions = {}) {
  const nowFn = options.now ?? Date.now;
  const maxQueueDepth = Math.max(1, Math.min(1000, options.maxQueueDepth ?? 100));
  const baseBusyCooldownMs = Math.max(50, options.baseBusyCooldownMs ?? 3_000);
  const maxBusyCooldownMs = Math.max(baseBusyCooldownMs, options.maxBusyCooldownMs ?? 30_000);
  const laneThrottleIdleTtlMs = Math.max(1_000, options.laneThrottleIdleTtlMs ?? 60_000);
  const maxTrackedThrottleLanes =
    typeof options.maxTrackedThrottleLanes === 'number' && Number.isFinite(options.maxTrackedThrottleLanes)
      ? Math.max(1, Math.floor(options.maxTrackedThrottleLanes))
      : DEFAULT_MAX_TRACKED_THROTTLE_LANES;
  const maxBusyRequeues = Math.max(0, Math.min(12, options.maxBusyRequeues ?? 3));
  const leasePollIntervalMs = Math.max(25, options.leasePollIntervalMs ?? 250);
  const effectiveThrottleAdapter: Partial<ThrottleStateAdapter> | undefined =
    options.throttleAdapter ??
    (options.leaseAdapter &&
    (typeof options.leaseAdapter.getCooldown === 'function' ||
      typeof options.leaseAdapter.recordThrottle === 'function' ||
      typeof options.leaseAdapter.recordSuccess === 'function')
      ? options.leaseAdapter
      : undefined);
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
  let pumpScheduledAt: number | undefined;
  let pumping = false;
  let pumpDirty = false;
  let lastThrottleSweepAt = Number.NEGATIVE_INFINITY;

  const laneKeyOf = (scopeKey: string, modality: MediaModality) => `${scopeKey}::${modality}`;
  const modelKeyOf = (scopeKey: string, model: string) => `${scopeKey}::model::${model}`;

  const isThrottleExpired = (state: LaneThrottleState, now: number): boolean =>
    now >= state.cooldownUntil &&
    now - Math.max(state.triggeredAt, state.cooldownUntil) > laneThrottleIdleTtlMs;

  const sweepExpiredThrottles = (now: number): void => {
    for (const [lane, state] of throttles.entries()) {
      if (isThrottleExpired(state, now)) {
        throttles.delete(lane);
      }
    }
    lastThrottleSweepAt = now;
  };

  const getActiveThrottle = (laneKey: string, now: number, touch = true): LaneThrottleState | undefined => {
    const state = throttles.get(laneKey);
    if (!state) return undefined;
    if (isThrottleExpired(state, now)) {
      throttles.delete(laneKey);
      return undefined;
    }
    if (touch) {
      throttles.delete(laneKey);
      throttles.set(laneKey, state);
    }
    return state;
  };

  const setThrottle = (laneKey: string, state: LaneThrottleState, now: number): void => {
    if (throttles.has(laneKey)) {
      throttles.delete(laneKey);
    }

    const sweepIntervalMs = Math.min(laneThrottleIdleTtlMs, 5_000);
    const sweepDue =
      lastThrottleSweepAt === Number.NEGATIVE_INFINITY ||
      now < lastThrottleSweepAt ||
      now - lastThrottleSweepAt >= sweepIntervalMs;

    if (throttles.size > 0 && sweepDue) {
      sweepExpiredThrottles(now);
    } else if (throttles.size >= maxTrackedThrottleLanes) {
      // Fast-path: evict any already-expired entries from the LRU head first
      for (const [candidateKey, candidateState] of throttles.entries()) {
        if (isThrottleExpired(candidateState, now)) {
          throttles.delete(candidateKey);
        } else {
          break;
        }
      }
    }

    // Enforce bounded capacity via LRU eviction
    while (throttles.size >= maxTrackedThrottleLanes) {
      const oldestKey = throttles.keys().next().value;
      if (oldestKey === undefined) break;
      throttles.delete(oldestKey);
    }

    throttles.set(laneKey, state);
  };

  const adoptRemoteThrottle = (
    laneKey: string,
    remote: SharedThrottleSnapshot,
    baseLaneMax: number,
    now: number,
    shouldSchedule = true,
  ): number | undefined => {
    const current = getActiveThrottle(laneKey, now);
    if (!current && remote.cooldownUntil <= now) {
      return undefined;
    }

    const mergedCooldownUntil = Math.max(current?.cooldownUntil ?? 0, remote.cooldownUntil);
    const remoteHits = Math.max(0, Math.floor(remote.consecutive429s));
    const mergedHits = Math.max(
      current?.consecutiveHits ?? 0,
      remoteHits > 0 ? remoteHits : mergedCooldownUntil > now ? 1 : 0,
    );

    if (
      current &&
      mergedCooldownUntil <= current.cooldownUntil &&
      mergedHits <= current.consecutiveHits
    ) {
      return current.cooldownUntil;
    }

    const remoteCap =
      mergedHits > 0
        ? Math.max(1, Math.floor(baseLaneMax / Math.pow(2, Math.min(30, mergedHits))))
        : baseLaneMax;
    const mergedCap = current ? Math.min(current.maxConcurrent, remoteCap) : remoteCap;

    setThrottle(
      laneKey,
      {
        consecutiveHits: mergedHits,
        cooldownUntil: mergedCooldownUntil,
        maxConcurrent: mergedCap,
        triggeredAt: Math.max(current?.triggeredAt ?? 0, now),
      },
      now,
    );

    if (shouldSchedule && waiters.length > 0 && mergedCooldownUntil > now) {
      schedulePump(mergedCooldownUntil - now);
    }

    return mergedCooldownUntil;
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

  const clearPumpTimer = () => {
    if (pumpTimer !== undefined) {
      clearTimeout(pumpTimer);
      pumpTimer = undefined;
    }
    pumpScheduledAt = undefined;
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
    if (waiters.length === 0) {
      clearPumpTimer();
    }
  };

  const schedulePump = (delayMs: number) => {
    if (!Number.isFinite(delayMs)) return;
    const clampedDelay = Math.max(10, Math.ceil(delayMs));
    const targetAt = Date.now() + clampedDelay;
    if (pumpTimer !== undefined && pumpScheduledAt !== undefined && targetAt >= pumpScheduledAt) {
      return;
    }
    clearPumpTimer();
    pumpScheduledAt = targetAt;
    pumpTimer = setTimeout(() => {
      pumpTimer = undefined;
      pumpScheduledAt = undefined;
      void pump();
    }, clampedDelay);
    // Never keep Node event loop alive solely because of a cooldown timer
    if (typeof pumpTimer === 'object' && pumpTimer && 'unref' in pumpTimer && typeof pumpTimer.unref === 'function') {
      pumpTimer.unref();
    }
  };

  const pump = async (): Promise<void> => {
    if (pumping) {
      pumpDirty = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpDirty = false;
        let nextRetryDelayMs: number | undefined;

        // Sort queue: higher priority first, FIFO within equal priority
        waiters.sort((a, b) => b.priority - a.priority || a.enqueuedAt - b.enqueuedAt || a.id - b.id);
        const snapshot = waiters.slice();

        for (const waiter of snapshot) {
          if (waiter.settled) {
            removeWaiter(waiter);
            continue;
          }
          const now = nowFn();
          if (waiter.signal?.aborted) {
            waiter.settled = true;
            removeWaiter(waiter);
            waiter.reject(
              new MediaSdkError('Media task cancelled while waiting in concurrency queue', {
                code: 'aborted',
                source: 'local',
                retryable: false,
              }),
            );
            continue;
          }
          if (waiter.deadlineAt !== undefined && waiter.deadlineAt <= now) {
            waiter.settled = true;
            removeWaiter(waiter);
            waiter.reject(
              new MediaSdkError('Media task timed out while waiting in concurrency queue', {
                code: 'timeout',
                source: 'local',
                retryable: true,
              }),
            );
            continue;
          }

          const { scopeMax, laneMax, modelMax } = waiter.resolveLimits();
          const throttle = getActiveThrottle(waiter.laneKey, now);

          if (throttle && throttle.cooldownUntil > now) {
            const waitMs = throttle.cooldownUntil - now;
            nextRetryDelayMs = nextRetryDelayMs === undefined ? waitMs : Math.min(nextRetryDelayMs, waitMs);
            continue;
          }

          let effectiveLaneMax = throttle ? Math.min(laneMax, throttle.maxConcurrent) : laneMax;
          const scopeActive = activeByScope.get(waiter.scopeKey) ?? 0;
          const laneActive = activeByLane.get(waiter.laneKey) ?? 0;
          const modelActive = waiter.modelKey ? (activeByModel.get(waiter.modelKey) ?? 0) : 0;

          if (
            scopeActive >= scopeMax ||
            laneActive >= effectiveLaneMax ||
            (modelMax !== undefined && modelActive >= modelMax)
          ) {
            continue;
          }

          if (effectiveThrottleAdapter && typeof effectiveThrottleAdapter.getCooldown === 'function') {
            let remoteThrottle: SharedThrottleSnapshot | null = null;
            try {
              const fetched = await effectiveThrottleAdapter.getCooldown(waiter.laneKey);
              if (isValidSharedThrottleSnapshot(fetched)) {
                remoteThrottle = fetched;
              }
            } catch {
              // Error-isolated: transient remote throttle store failures never break local scheduling.
            }

            // Re-validate waiter state, remote/local throttle, and live capacity after awaiting getCooldown
            const postCooldownNow = nowFn();
            if (remoteThrottle && remoteThrottle.cooldownUntil > postCooldownNow) {
              adoptRemoteThrottle(waiter.laneKey, remoteThrottle, laneMax, postCooldownNow, false);
            }

            if (waiter.settled) {
              removeWaiter(waiter);
              continue;
            }
            if (waiter.signal?.aborted) {
              waiter.settled = true;
              removeWaiter(waiter);
              waiter.reject(
                new MediaSdkError('Media task cancelled while waiting in concurrency queue', {
                  code: 'aborted',
                  source: 'local',
                  retryable: false,
                }),
              );
              continue;
            }
            if (waiter.deadlineAt !== undefined && waiter.deadlineAt <= postCooldownNow) {
              waiter.settled = true;
              removeWaiter(waiter);
              waiter.reject(
                new MediaSdkError('Media task timed out while waiting in concurrency queue', {
                  code: 'timeout',
                  source: 'local',
                  retryable: true,
                }),
              );
              continue;
            }

            if (remoteThrottle && remoteThrottle.cooldownUntil > postCooldownNow) {
              const waitMs = remoteThrottle.cooldownUntil - postCooldownNow;
              nextRetryDelayMs = nextRetryDelayMs === undefined ? waitMs : Math.min(nextRetryDelayMs, waitMs);
              schedulePump(waitMs);
              continue;
            }

            const postCooldownThrottle = getActiveThrottle(waiter.laneKey, postCooldownNow);
            if (postCooldownThrottle && postCooldownThrottle.cooldownUntil > postCooldownNow) {
              const waitMs = postCooldownThrottle.cooldownUntil - postCooldownNow;
              nextRetryDelayMs = nextRetryDelayMs === undefined ? waitMs : Math.min(nextRetryDelayMs, waitMs);
              continue;
            }

            effectiveLaneMax = postCooldownThrottle
              ? Math.min(laneMax, postCooldownThrottle.maxConcurrent)
              : laneMax;
            const postCooldownScopeActive = activeByScope.get(waiter.scopeKey) ?? 0;
            const postCooldownLaneActive = activeByLane.get(waiter.laneKey) ?? 0;
            const postCooldownModelActive = waiter.modelKey ? (activeByModel.get(waiter.modelKey) ?? 0) : 0;

            if (
              postCooldownScopeActive >= scopeMax ||
              postCooldownLaneActive >= effectiveLaneMax ||
              (modelMax !== undefined && postCooldownModelActive >= modelMax)
            ) {
              continue;
            }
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
              if (!waiter.settled) {
                waiter.settled = true;
                removeWaiter(waiter);
                waiter.reject(leaseErr);
              } else {
                removeWaiter(waiter);
              }
              continue;
            }
            if (!externalLease) {
              nextRetryDelayMs =
                nextRetryDelayMs === undefined
                  ? leasePollIntervalMs
                  : Math.min(nextRetryDelayMs, leasePollIntervalMs);
              continue;
            }
            // Re-check waiter state and live capacity after awaiting async tryAcquire
            const postNow = nowFn();
            if (waiter.settled) {
              await Promise.resolve(externalLease.release()).catch(() => {});
              removeWaiter(waiter);
              continue;
            }
            if (waiter.signal?.aborted) {
              await Promise.resolve(externalLease.release()).catch(() => {});
              waiter.settled = true;
              removeWaiter(waiter);
              waiter.reject(
                new MediaSdkError('Media task cancelled while waiting in concurrency queue', {
                  code: 'aborted',
                  source: 'local',
                  retryable: false,
                }),
              );
              continue;
            }
            if (waiter.deadlineAt !== undefined && waiter.deadlineAt <= postNow) {
              await Promise.resolve(externalLease.release()).catch(() => {});
              waiter.settled = true;
              removeWaiter(waiter);
              waiter.reject(
                new MediaSdkError('Media task timed out while waiting in concurrency queue', {
                  code: 'timeout',
                  source: 'local',
                  retryable: true,
                }),
              );
              continue;
            }

            const postThrottle = getActiveThrottle(waiter.laneKey, postNow);
            if (postThrottle && postThrottle.cooldownUntil > postNow) {
              await Promise.resolve(externalLease.release()).catch(() => {});
              const waitMs = postThrottle.cooldownUntil - postNow;
              nextRetryDelayMs = nextRetryDelayMs === undefined ? waitMs : Math.min(nextRetryDelayMs, waitMs);
              continue;
            }

            const postEffectiveLaneMax = postThrottle ? Math.min(laneMax, postThrottle.maxConcurrent) : laneMax;
            const postScopeActive = activeByScope.get(waiter.scopeKey) ?? 0;
            const postLaneActive = activeByLane.get(waiter.laneKey) ?? 0;
            const postModelActive = waiter.modelKey ? (activeByModel.get(waiter.modelKey) ?? 0) : 0;

            if (
              postScopeActive >= scopeMax ||
              postLaneActive >= postEffectiveLaneMax ||
              (modelMax !== undefined && postModelActive >= modelMax)
            ) {
              await Promise.resolve(externalLease.release()).catch(() => {});
              continue;
            }
          }

          // Re-read live active counts right before granting so async awaits never corrupt counters
          const liveScopeActive = activeByScope.get(waiter.scopeKey) ?? 0;
          const liveLaneActive = activeByLane.get(waiter.laneKey) ?? 0;
          const liveModelActive = waiter.modelKey ? (activeByModel.get(waiter.modelKey) ?? 0) : 0;

          // Grant slot!
          waiter.settled = true;
          removeWaiter(waiter);
          activeByScope.set(waiter.scopeKey, liveScopeActive + 1);
          activeByLane.set(waiter.laneKey, liveLaneActive + 1);
          if (waiter.modelKey) activeByModel.set(waiter.modelKey, liveModelActive + 1);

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

        if (!pumpDirty) {
          if (waiters.length > 0 && nextRetryDelayMs !== undefined) {
            schedulePump(nextRetryDelayMs);
          } else if (waiters.length === 0) {
            clearPumpTimer();
          }
        }
      } while (pumpDirty);
    } finally {
      pumping = false;
    }
  };

  const recordBusyWithPropagation = (
    scopeKey: string,
    modality: MediaModality,
    retryAfterMs?: number,
    baseLaneMax = 4,
  ): {
    cooldownMs: number;
    cooldownUntil: number;
    propagation?: Promise<{ cooldownUntil: number; cooldownMs: number }>;
  } => {
    const now = nowFn();
    const key = laneKeyOf(scopeKey, modality);
    const prev = getActiveThrottle(key, now);
    const consecutiveHits = (prev?.consecutiveHits ?? 0) + 1;
    const prevCap = prev?.maxConcurrent ?? baseLaneMax;
    const nextCap = Math.max(1, Math.floor(prevCap / 2));
    const computedBackoff = Math.min(maxBusyCooldownMs, baseBusyCooldownMs * Math.pow(2, consecutiveHits - 1));
    const validRetryAfterMs =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : undefined;
    const computedCooldownMs =
      validRetryAfterMs !== undefined
        ? Math.min(maxBusyCooldownMs, Math.max(baseBusyCooldownMs, validRetryAfterMs))
        : computedBackoff;
    let cooldownUntil = Math.max(prev?.cooldownUntil ?? 0, now + computedCooldownMs);
    let cooldownMs = Math.max(0, cooldownUntil - now);

    setThrottle(
      key,
      {
        consecutiveHits,
        cooldownUntil,
        maxConcurrent: nextCap,
        triggeredAt: now,
      },
      now,
    );
    if (waiters.length > 0 && cooldownMs > 0) {
      schedulePump(cooldownMs);
    }

    if (effectiveThrottleAdapter && typeof effectiveThrottleAdapter.recordThrottle === 'function') {
      const update = {
        cooldownUntil,
        consecutive429s: consecutiveHits,
        ...(validRetryAfterMs !== undefined ? { retryAfterMs: validRetryAfterMs } : {}),
        now,
      };
      try {
        const result = effectiveThrottleAdapter.recordThrottle(key, update);
        if (result && typeof (result as PromiseLike<SharedThrottleSnapshot | void>).then === 'function') {
          const propagation = Promise.resolve(result).then(
            remote => {
              let finalCooldownUntil = cooldownUntil;
              if (isValidSharedThrottleSnapshot(remote)) {
                const afterNow = nowFn();
                const adopted = adoptRemoteThrottle(key, remote, baseLaneMax, afterNow);
                if (adopted !== undefined && adopted > finalCooldownUntil) {
                  finalCooldownUntil = adopted;
                }
              }
              return {
                cooldownUntil: finalCooldownUntil,
                cooldownMs: Math.max(0, finalCooldownUntil - now),
              };
            },
            () => ({
              cooldownUntil,
              cooldownMs,
            }),
          );
          return { cooldownMs, cooldownUntil, propagation };
        }
        if (isValidSharedThrottleSnapshot(result)) {
          const adopted = adoptRemoteThrottle(key, result, baseLaneMax, now);
          if (adopted !== undefined && adopted > cooldownUntil) {
            cooldownUntil = adopted;
            cooldownMs = Math.max(0, cooldownUntil - now);
          }
        }
      } catch {
        // Error-isolated: external throttle store failures NEVER break local throttling.
      }
    }

    return { cooldownMs, cooldownUntil };
  };

  const recordBusy = (
    scopeKey: string,
    modality: MediaModality,
    retryAfterMs?: number,
    baseLaneMax = 4,
  ): number => recordBusyWithPropagation(scopeKey, modality, retryAfterMs, baseLaneMax).cooldownMs;

  const notifyAdapterSuccess = (laneKey: string, now: number): void => {
    if (!effectiveThrottleAdapter || typeof effectiveThrottleAdapter.recordSuccess !== 'function') {
      return;
    }
    try {
      const maybePromise = effectiveThrottleAdapter.recordSuccess(laneKey, now);
      if (maybePromise && typeof (maybePromise as PromiseLike<void>).then === 'function') {
        Promise.resolve(maybePromise).catch(() => {});
      }
    } catch {
      // Error-isolated: external throttle store failures NEVER break task completion.
    }
  };

  const recordSuccess = (scopeKey: string, modality: MediaModality, baseLaneMax = 4): void => {
    const now = nowFn();
    if (throttles.size > 0 && (now < lastThrottleSweepAt || now - lastThrottleSweepAt >= laneThrottleIdleTtlMs)) {
      sweepExpiredThrottles(now);
    }
    const key = laneKeyOf(scopeKey, modality);
    const prev = getActiveThrottle(key, now);
    if (prev) {
      const nextCap = Math.min(baseLaneMax, prev.maxConcurrent + 1);
      if (nextCap >= baseLaneMax && prev.consecutiveHits <= 1) {
        throttles.delete(key);
      } else {
        setThrottle(
          key,
          {
            consecutiveHits: Math.max(0, prev.consecutiveHits - 1),
            cooldownUntil: Math.min(prev.cooldownUntil, now),
            maxConcurrent: nextCap,
            triggeredAt: now,
          },
          now,
        );
      }
      if (waiters.length > 0) void pump();
    }
    notifyAdapterSuccess(key, now);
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

    // Determine queue visibility & position synchronously BEFORE any await
    const throttle = getActiveThrottle(laneKey, now);
    const effectiveLaneMax = throttle ? Math.min(limits.laneMax, throttle.maxConcurrent) : limits.laneMax;
    const willWait =
      (activeByScope.get(scopeKey) ?? 0) >= limits.scopeMax ||
      (activeByLane.get(laneKey) ?? 0) >= effectiveLaneMax ||
      (modelKey !== undefined && limits.modelMax !== undefined && (activeByModel.get(modelKey) ?? 0) >= limits.modelMax) ||
      Boolean(throttle && throttle.cooldownUntil > now);

    const queuePosition = scopeQueued + 1;
    const queueDepth = scopeQueued + 1;

    let grantedRelease: (() => Promise<void>) | undefined;
    let resolveSlot!: (release: () => Promise<void>) => void;
    let rejectSlot!: (error: unknown) => void;
    const slotPromise = new Promise<() => Promise<void>>((resolve, reject) => {
      resolveSlot = resolve;
      rejectSlot = reject;
    });
    // Prevent premature unhandled rejection if aborted/timed out while awaiting onProgress
    slotPromise.catch(() => {});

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
      resolve: release => {
        grantedRelease = release;
        resolveSlot(release);
      },
      reject: rejectSlot,
      settled: false,
    };

    if (taskOpts.signal) {
      waiter.abortHandler = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter(waiter);
        rejectSlot(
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
        rejectSlot(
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

    // Synchronously push into queue & trigger pump BEFORE awaiting onProgress
    waiters.push(waiter);
    void pump();

    if (!waiter.settled && willWait && taskOpts.onProgress) {
      try {
        await taskOpts.onProgress({
          phase: 'queued_locally',
          modality: taskOpts.modality,
          model: taskOpts.model,
          queuePosition,
          queueDepth,
        });
      } catch (progressErr) {
        if (!waiter.settled) {
          waiter.settled = true;
          removeWaiter(waiter);
        } else if (grantedRelease) {
          await grantedRelease();
        }
        throw progressErr;
      }

      if (taskOpts.signal?.aborted) {
        if (grantedRelease) {
          await grantedRelease();
        } else if (!waiter.settled) {
          waiter.settled = true;
          removeWaiter(waiter);
        }
        throw new MediaSdkError('Media task cancelled while waiting in concurrency queue', {
          code: 'aborted',
          source: 'local',
          retryable: false,
        });
      }
    }

    return slotPromise;
  };

  /**
   * Run an async media operation inside the concurrency & adaptive backpressure scheduler.
   * Automatically queues when slots are full, cools down on 429/busy hits, and optionally requeues
   * BEFORE a remote taskId is created (never requeues after a remote taskId exists).
   */
  const run = async <T>(
    taskOpts: ScheduleTaskOptions,
    fn: (ctx: ScheduleRunContext) => Promise<T>,
  ): Promise<T> => {
    const scopeKey = taskOpts.scopeKey?.trim() || 'default';
    let requeueCount = 0;
    let totalQueueWaitMs = 0;
    let pendingQueueStartAt: number | undefined;

    while (true) {
      const attemptQueueStartAt = pendingQueueStartAt ?? nowFn();
      pendingQueueStartAt = undefined;

      const limits = await resolveBaseLimits({
        scopeKey,
        plan: taskOpts.plan,
        modality: taskOpts.modality,
        model: taskOpts.model,
      });

      const release = await acquireSlot(taskOpts, limits);
      const slotAcquiredAt = nowFn();
      const attemptQueueWaitMs = Math.max(0, slotAcquiredAt - attemptQueueStartAt);
      totalQueueWaitMs += attemptQueueWaitMs;

      const runCtx: ScheduleRunContext = {
        attempt: requeueCount + 1,
        requeueCount,
        slotAcquiredAt,
        attemptQueueWaitMs,
        totalQueueWaitMs,
      };

      let shouldRequeue = false;
      let requeueCooldownMs = 0;
      let requeueCooldownUntil = 0;
      let requeueError: unknown;

      try {
        const result = await fn(runCtx);
        recordSuccess(scopeKey, taskOpts.modality, limits.laneMax);
        return result;
      } catch (err) {
        if (isBusyConcurrencyError(err)) {
          const retryAfterMs = isMediaSdkError(err) ? err.retryAfterMs : undefined;
          const busy = recordBusyWithPropagation(scopeKey, taskOpts.modality, retryAfterMs, limits.laneMax);
          let cooldownMs = busy.cooldownMs;
          let cooldownUntil = busy.cooldownUntil;
          if (busy.propagation) {
            const propagated = await busy.propagation;
            cooldownMs = propagated.cooldownMs;
            cooldownUntil = propagated.cooldownUntil;
          }
          const nowAfterBusy = nowFn();
          const remainingCooldownMs = Math.max(0, cooldownUntil - nowAfterBusy);
          const alreadySubmitted =
            (taskOpts.hasSubmittedTask?.() ?? false) ||
            hasSubmittedTaskId(err);
          const nonRequeueable = isMediaSdkError(err) && err.nonRequeueable === true;
          const hasBudget =
            taskOpts.deadlineAt === undefined || nowAfterBusy + remainingCooldownMs < taskOpts.deadlineAt;

          if (!alreadySubmitted && !nonRequeueable && requeueCount < maxBusyRequeues && hasBudget && !taskOpts.signal?.aborted) {
            shouldRequeue = true;
            requeueCooldownMs = cooldownMs;
            requeueCooldownUntil = cooldownUntil;
            requeueError = err;
          }
        }
        if (!shouldRequeue) {
          throw err;
        }
      } finally {
        await release();
      }

      // Local slot AND distributed lease are guaranteed released BEFORE callbacks, sleep, and requeue
      requeueCount++;
      pendingQueueStartAt = nowFn();
      await taskOpts.onRequeue?.({
        requeueCount,
        nextAttempt: requeueCount + 1,
        cooldownMs: requeueCooldownMs,
        error: requeueError,
      });
      await taskOpts.onProgress?.({
        phase: 'queued_locally',
        modality: taskOpts.modality,
        model: taskOpts.model,
        attempt: requeueCount,
      });

      const nowBeforeSleep = nowFn();
      const remainingCooldownMs = Math.max(0, requeueCooldownUntil - nowBeforeSleep);
      const sleepMs =
        taskOpts.deadlineAt !== undefined
          ? Math.min(remainingCooldownMs, 5_000, Math.max(0, taskOpts.deadlineAt - nowBeforeSleep))
          : Math.min(remainingCooldownMs, 5_000);
      await sleep(sleepMs, taskOpts.signal);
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
      const active = getActiveThrottle(lane, now, false);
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
    clearPumpTimer();
    throttles.clear();
    lastThrottleSweepAt = Number.NEGATIVE_INFINITY;
    if (waiters.length > 0) {
      void pump();
    }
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
