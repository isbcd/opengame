import { createHash, randomUUID } from 'node:crypto';
import type { AppConfig } from '../infra/config.ts';
import type { Logger } from '../infra/logger.ts';

export type McpRecoveryOutcome = 'blocked' | 'cleared' | 'still_402';

export interface McpRecoveryEvent {
  readonly workspaceId: string;
  readonly recoveryId: string;
  readonly observedAtMs: number;
  readonly outcome: McpRecoveryOutcome;
}

export interface McpRecoveryRedis {
  get(key: string): Promise<string | null>;
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  lpush?(key: string, ...elements: string[]): Promise<number>;
  ltrim?(key: string, start: number, stop: number): Promise<unknown>;
  expire?(key: string, seconds: number): Promise<number>;
  rpop?(key: string): Promise<string | null>;
}

export interface McpRecoveryEventBus {
  publish?(channel: string, payload: unknown): Promise<number>;
  subscribe?(channel: string, listener: (payload: unknown, channel: string) => void): Promise<() => Promise<void>>;
}

export interface McpRecoveryReporterOptions {
  readonly baseUrl?: string;
  readonly serviceToken?: string;
  /** Relay claimed transitions to Redis outbox instead of calling AMR directly (used by worker-media). */
  readonly relayOnly?: boolean;
  readonly redis?: McpRecoveryRedis | null;
  readonly eventBus?: McpRecoveryEventBus | null;
  readonly fetcher?: typeof fetch;
  readonly logger?: Pick<Logger, 'warn'>;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly timeoutMs?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly maxReportAgeMs?: number;
}

export interface McpRecoveryTransitionOptions {
  readonly pool?: string;
  /** Optional creation timestamp of an async job so stale pre-recharge/pre-clear jobs cannot pollute active rounds. */
  readonly jobCreatedAtMs?: number;
  /** When true, awaits the atomic Redis claim before returning and tracks HTTP delivery in `drain()`. */
  readonly detachDelivery?: boolean;
}

interface RecoveryRoundState {
  id: string;
  blockedAtMs: number;
  clearedAtMs?: number;
  still402AtMs?: number;
}

const ROUND_TTL_SEC = 3600;
const CLEARED_RETENTION_SEC = 600;
const CLOCK_SKEW_TOLERANCE_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_RETRY_DELAYS_MS = [150, 400, 900] as const;
const DEFAULT_MAX_REPORT_AGE_MS = 58_000;
const KEY_PREFIX = 'om:mcp:recovery:v1:';
export const MCP_RECOVERY_OUTBOX_KEY = 'om:mcp:recovery:outbox:v1';
export const MCP_RECOVERY_OUTBOX_CHANNEL = 'om:mcp:recovery:outbox';
const OUTBOX_MAX_ITEMS = 1_000;
const OUTBOX_TTL_SEC = 120;
const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 5_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_OUTCOMES = new Set<McpRecoveryOutcome>(['blocked', 'cleared', 'still_402']);

// Single-key atomic round transition shared across API and media-worker pods.
// Ensures one recoveryId per workspace blocking incident, filters stale async jobs created
// before a round started or cleared, tolerates <=1s cross-pod NTP skew, and elects strictly
// one winner for the first non-charging passing admission probe (`cleared`).
const TRANSITION_LUA = `
local key = KEYS[1]
local event = ARGV[1]
local newId = ARGV[2]
local at = tonumber(ARGV[3])
local roundTtl = tonumber(ARGV[4])
local clearedTtl = tonumber(ARGV[5])
local jobCreatedAt = tonumber(ARGV[6]) or 0
local skewMs = tonumber(ARGV[7]) or 1000

local raw = redis.call('GET', key)
local state = raw and cjson.decode(raw) or nil

if event == 'blocked' then
  if state then
    if jobCreatedAt > 0 and ((jobCreatedAt + skewMs) < state.blockedAtMs or (state.clearedAtMs and (jobCreatedAt + skewMs) < state.clearedAtMs)) then
      return {'noop', state.id, '0'}
    end
    if state.clearedAtMs and at <= state.clearedAtMs then
      return {'noop', state.id, tostring(state.clearedAtMs)}
    end
    if not state.clearedAtMs and (at - state.blockedAtMs) <= roundTtl * 1000 then
      return {'noop', state.id, tostring(state.blockedAtMs)}
    end
  end
  local nextState = { id = newId, blockedAtMs = at }
  redis.call('SET', key, cjson.encode(nextState), 'EX', roundTtl)
  return {'emit', newId, tostring(at)}
end

if not state then
  return {'noop', '', '0'}
end

if event == 'cleared' then
  if state.clearedAtMs or (at + skewMs) < state.blockedAtMs then
    return {'noop', state.id, tostring(state.clearedAtMs or 0)}
  end
  local emittedAt = at >= state.blockedAtMs and at or state.blockedAtMs
  state.clearedAtMs = emittedAt
  local ttl = redis.call('TTL', key)
  local nextTtl = (ttl and ttl > 0 and ttl < clearedTtl) and ttl or clearedTtl
  redis.call('SET', key, cjson.encode(state), 'EX', nextTtl)
  return {'emit', state.id, tostring(emittedAt)}
end

if event == 'still_402' then
  if jobCreatedAt > 0 and (jobCreatedAt + skewMs) < state.blockedAtMs then
    return {'noop', state.id, '0'}
  end
  if state.still402AtMs or (at + skewMs) < state.blockedAtMs then
    return {'noop', state.id, tostring(state.still402AtMs or 0)}
  end
  if state.clearedAtMs and at > state.clearedAtMs then
    return {'noop', state.id, '0'}
  end
  local emittedAt = at >= state.blockedAtMs and at or state.blockedAtMs
  state.still402AtMs = emittedAt
  local ttl = redis.call('TTL', key)
  local nextTtl = (ttl and ttl > 0) and ttl or roundTtl
  redis.call('SET', key, cjson.encode(state), 'EX', nextTtl)
  return {'emit', state.id, tostring(emittedAt)}
end

return {'noop', '', '0'}
`;

function roundKey(workspaceId: string, pool: string): string {
  const hash = createHash('sha256').update(`${workspaceId}:${pool}`).digest('hex');
  return `${KEY_PREFIX}${hash}`;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function parseRoundState(raw: string | null): RecoveryRoundState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RecoveryRoundState>;
    if (typeof parsed.id !== 'string' || typeof parsed.blockedAtMs !== 'number') return null;
    return {
      id: parsed.id,
      blockedAtMs: parsed.blockedAtMs,
      ...(typeof parsed.clearedAtMs === 'number' ? { clearedAtMs: parsed.clearedAtMs } : {}),
      ...(typeof parsed.still402AtMs === 'number' ? { still402AtMs: parsed.still402AtMs } : {}),
    };
  } catch {
    return null;
  }
}

function parseOutboxEvent(raw: string): McpRecoveryEvent | null {
  try {
    const parsed = JSON.parse(raw) as Partial<McpRecoveryEvent>;
    if (
      typeof parsed.workspaceId !== 'string'
      || typeof parsed.recoveryId !== 'string'
      || typeof parsed.observedAtMs !== 'number'
      || typeof parsed.outcome !== 'string'
      || !VALID_OUTCOMES.has(parsed.outcome as McpRecoveryOutcome)
    ) {
      return null;
    }
    const workspaceId = parsed.workspaceId.trim();
    const recoveryId = parsed.recoveryId.trim();
    const observedAtMs = Math.floor(parsed.observedAtMs);
    if (!workspaceId || workspaceId.length > 128 || !UUID_RE.test(recoveryId) || !Number.isInteger(observedAtMs) || observedAtMs <= 0) {
      return null;
    }
    return {
      workspaceId,
      recoveryId,
      observedAtMs,
      outcome: parsed.outcome as McpRecoveryOutcome,
    };
  } catch {
    return null;
  }
}

export class McpRecoveryReporter {
  private readonly endpoint: string;
  private readonly serviceToken: string;
  private readonly relayOnly: boolean;
  private readonly redis: McpRecoveryRedis | null;
  private readonly eventBus: McpRecoveryEventBus | null;
  private readonly fetcher: typeof fetch;
  private readonly logger?: Pick<Logger, 'warn'>;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly timeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly maxReportAgeMs: number;
  private readonly localRounds = new Map<string, { state: RecoveryRoundState; expiresAtMs: number }>();
  private readonly inFlight = new Set<Promise<boolean>>();
  private drainingOutbox = false;

  constructor(options: McpRecoveryReporterOptions) {
    const baseUrl = options.baseUrl?.trim() ?? '';
    this.endpoint = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/api/internal/billing/mcp-recovery` : '';
    this.serviceToken = options.serviceToken?.trim() ?? '';
    this.relayOnly = Boolean(options.relayOnly);
    this.redis = options.redis ?? null;
    this.eventBus = options.eventBus ?? null;
    this.fetcher = options.fetcher ?? fetch;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.randomId = options.randomId ?? (() => randomUUID());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.maxReportAgeMs = options.maxReportAgeMs ?? DEFAULT_MAX_REPORT_AGE_MS;
  }

  private async readRoundState(workspaceId: string, pool: string): Promise<RecoveryRoundState | null> {
    const key = roundKey(workspaceId, pool);
    const currentMs = Math.floor(this.now());
    if (this.redis) {
      try {
        return parseRoundState(await this.redis.get(key));
      } catch {
        // fail-open: fall back to process-local round state when Redis is transiently unavailable
      }
    }
    const local = this.localRounds.get(key);
    if (!local || local.expiresAtMs <= currentMs) {
      this.localRounds.delete(key);
      return null;
    }
    return local.state;
  }

  /** True when the workspace currently has an active, un-cleared wallet 402 recovery round. */
  async hasActiveBlockedRound(workspaceId: string | null | undefined, pool = 'wallet'): Promise<boolean> {
    const trimmed = workspaceId?.trim();
    if (!trimmed) return false;
    const state = await this.readRoundState(trimmed, pool);
    const currentMs = Math.floor(this.now());
    return Boolean(state && state.clearedAtMs === undefined && currentMs - state.blockedAtMs <= ROUND_TTL_SEC * 1000);
  }

  /** True when an async job predates the active round's block or clearance timestamp beyond NTP skew tolerance. */
  async isStaleJobForRound(
    workspaceId: string | null | undefined,
    jobCreatedAtMs: number,
    pool = 'wallet',
  ): Promise<boolean> {
    const trimmed = workspaceId?.trim();
    if (!trimmed || !Number.isFinite(jobCreatedAtMs) || jobCreatedAtMs <= 0) return false;
    const state = await this.readRoundState(trimmed, pool);
    if (!state) return false;
    return (
      jobCreatedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.blockedAtMs
      || (state.clearedAtMs !== undefined && jobCreatedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.clearedAtMs)
    );
  }

  /** Record an initial wallet balance refusal and report `blocked` once per round. */
  async reportBlocked(
    workspaceId: string | null | undefined,
    observedAtMs = Math.floor(this.now()),
    options: McpRecoveryTransitionOptions = {},
  ): Promise<McpRecoveryEvent | null> {
    return this.transitionAndReport('blocked', workspaceId, observedAtMs, options);
  }

  /**
   * Elect a single winner across pods for the first non-charging admission probe that passes
   * after a wallet balance refusal, reporting `cleared` once with that first observedAtMs.
   */
  async reportCleared(
    workspaceId: string | null | undefined,
    observedAtMs = Math.floor(this.now()),
    options: McpRecoveryTransitionOptions = {},
  ): Promise<McpRecoveryEvent | null> {
    return this.transitionAndReport('cleared', workspaceId, observedAtMs, options);
  }

  /** Fast path for non-charging probes: only transitions and reports `cleared` if an active round exists. */
  async reportClearedIfBlocked(
    workspaceId: string | null | undefined,
    observedAtMs = Math.floor(this.now()),
    options: McpRecoveryTransitionOptions = {},
  ): Promise<McpRecoveryEvent | null> {
    const pool = options.pool ?? 'wallet';
    if (!(await this.hasActiveBlockedRound(workspaceId, pool))) return null;
    return this.reportCleared(workspaceId, observedAtMs, options);
  }

  /**
   * Report a verified erroneous balance refusal (`still_402`) once per round after confirming
   * sufficient spendable wallet funds for the same workspace and balance pool.
   */
  async reportStill402(
    workspaceId: string | null | undefined,
    observedAtMs = Math.floor(this.now()),
    options: McpRecoveryTransitionOptions = {},
  ): Promise<McpRecoveryEvent | null> {
    return this.transitionAndReport('still_402', workspaceId, observedAtMs, options);
  }

  /** Wait up to `timeoutMs` for detached HTTP recovery reports to finish before pod shutdown. */
  async drain(timeoutMs = 3_000): Promise<void> {
    if (this.inFlight.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      sleep(timeoutMs),
    ]);
  }

  /**
   * Deliver an exact 4-field MCP recovery event to AMR using `x-opengame-service-token`,
   * or enqueue into the Redis outbox when running in `relayOnly` mode (media workers).
   * Fails fast on 4xx, retries transiently on 503/network failures (bounded by `retryDelaysMs`
   * and AMR's 60s report age window) while preserving the exact recoveryId and observedAtMs.
   */
  async sendEvent(event: McpRecoveryEvent): Promise<boolean> {
    const workspaceId = event.workspaceId.trim();
    const recoveryId = event.recoveryId.trim();
    const observedAtMs = Math.floor(event.observedAtMs);
    if (
      !workspaceId
      || workspaceId.length > 128
      || !UUID_RE.test(recoveryId)
      || !Number.isInteger(observedAtMs)
      || observedAtMs <= 0
    ) {
      return false;
    }

    // Strict 4-field contract enforced by AMR `services/api/src/billing/mcp-recovery.ts`.
    const body = JSON.stringify({
      workspaceId,
      recoveryId,
      observedAtMs,
      outcome: event.outcome,
    });

    if (this.relayOnly) {
      if (!this.redis?.lpush) return false;
      try {
        await this.redis.lpush(MCP_RECOVERY_OUTBOX_KEY, body);
        await this.redis.ltrim?.(MCP_RECOVERY_OUTBOX_KEY, 0, OUTBOX_MAX_ITEMS - 1);
        await this.redis.expire?.(MCP_RECOVERY_OUTBOX_KEY, OUTBOX_TTL_SEC);
        await this.eventBus?.publish?.(MCP_RECOVERY_OUTBOX_CHANNEL, { t: observedAtMs }).catch(() => {});
        return true;
      } catch (error) {
        this.logger?.warn('Failed to relay MCP recovery event via Redis outbox', {
          outcome: event.outcome,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
        return false;
      }
    }

    if (!this.endpoint || !this.serviceToken) {
      return false;
    }

    const maxAttempts = 1 + this.retryDelaysMs.length;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        const delayMs = this.retryDelaysMs[attempt - 1] ?? 0;
        if (this.now() - observedAtMs + delayMs > this.maxReportAgeMs) {
          return false;
        }
        await sleep(delayMs);
        if (this.now() - observedAtMs > this.maxReportAgeMs) {
          return false;
        }
      }

      try {
        const response = await this.fetcher(this.endpoint, {
          method: 'POST',
          headers: {
            'x-opengame-service-token': this.serviceToken,
            'content-type': 'application/json',
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.status === 204 || (response.status >= 200 && response.status < 300)) {
          return true;
        }
        // Fail fast on permanent client/auth rejections (400 schema/clock, 401 token, 403 public URL).
        if (response.status >= 400 && response.status < 500) {
          this.logger?.warn('AMR MCP recovery report rejected without retry', {
            status: response.status,
            outcome: event.outcome,
          });
          return false;
        }
        // 503 / 5xx: retry while payload remains within the 60s AMR acceptance window.
        if (attempt === maxAttempts - 1) {
          this.logger?.warn('AMR MCP recovery report failed after bounded retries', {
            status: response.status,
            outcome: event.outcome,
            attempts: maxAttempts,
          });
          return false;
        }
      } catch (error) {
        if (attempt === maxAttempts - 1) {
          this.logger?.warn('AMR MCP recovery report transport error after bounded retries', {
            outcome: event.outcome,
            attempts: maxAttempts,
            errorName: error instanceof Error ? error.name : 'unknown',
          });
          return false;
        }
      }
    }
    return false;
  }

  /**
   * Atomically pop and deliver queued worker-media MCP recovery events from Redis via API pods.
   * Each `RPOP` elects strictly one API replica to POST the claimed 4-field event to AMR.
   */
  async drainOutboxOnce(limit = 50): Promise<number> {
    if (this.relayOnly || !this.redis?.rpop || !this.endpoint || !this.serviceToken) return 0;
    if (this.drainingOutbox) return 0;
    this.drainingOutbox = true;
    let dispatched = 0;
    try {
      for (let i = 0; i < limit; i += 1) {
        let raw: string | null = null;
        try {
          raw = await this.redis.rpop(MCP_RECOVERY_OUTBOX_KEY);
        } catch {
          break;
        }
        if (!raw) break;
        const event = parseOutboxEvent(raw);
        if (!event) continue;
        if (this.now() - event.observedAtMs > this.maxReportAgeMs) continue;
        const delivery = this.sendEvent(event).finally(() => {
          this.inFlight.delete(delivery);
        });
        this.inFlight.add(delivery);
        dispatched += 1;
      }
    } finally {
      this.drainingOutbox = false;
    }
    return dispatched;
  }

  /**
   * Start draining worker-media relayed MCP recovery events on API pods (pubsub wake-up + bounded sweep).
   * Returns an idempotent stop function for clean shutdown.
   */
  async startOutboxDrainer(options: {
    readonly eventBus?: McpRecoveryEventBus | null;
    readonly pollIntervalMs?: number;
  } = {}): Promise<() => Promise<void>> {
    if (this.relayOnly || !this.redis?.rpop || !this.endpoint || !this.serviceToken) {
      return async () => {};
    }
    const bus = options.eventBus ?? this.eventBus;
    const triggerDrain = () => {
      void this.drainOutboxOnce().catch(() => {});
    };
    let unsubscribe: (() => Promise<void>) | undefined;
    if (bus?.subscribe) {
      try {
        unsubscribe = await bus.subscribe(MCP_RECOVERY_OUTBOX_CHANNEL, triggerDrain);
      } catch (error) {
        this.logger?.warn('Failed to subscribe to MCP recovery outbox channel; using sweep fallback', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    const intervalMs = options.pollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS;
    const timer = intervalMs > 0 ? setInterval(triggerDrain, intervalMs) : undefined;
    timer?.unref?.();
    triggerDrain();

    let stopped = false;
    return async () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      if (unsubscribe) await unsubscribe().catch(() => {});
    };
  }

  private async transitionAndReport(
    outcome: McpRecoveryOutcome,
    workspaceId: string | null | undefined,
    rawObservedAtMs: number,
    options: McpRecoveryTransitionOptions,
  ): Promise<McpRecoveryEvent | null> {
    const trimmed = workspaceId?.trim();
    if (!trimmed || trimmed.length > 128) return null;
    const observedAtMs = Math.floor(rawObservedAtMs);
    if (!Number.isFinite(observedAtMs) || observedAtMs <= 0) return null;

    const pool = options.pool ?? 'wallet';
    const jobCreatedAtMs =
      options.jobCreatedAtMs !== undefined && Number.isFinite(options.jobCreatedAtMs) && options.jobCreatedAtMs > 0
        ? Math.floor(options.jobCreatedAtMs)
        : 0;

    const claimed = await this.claimTransition(trimmed, pool, outcome, observedAtMs, jobCreatedAtMs);
    if (!claimed) return null;

    const event: McpRecoveryEvent = {
      workspaceId: trimmed,
      recoveryId: claimed.recoveryId,
      observedAtMs: claimed.observedAtMs,
      outcome,
    };
    const delivery = this.sendEvent(event).finally(() => {
      this.inFlight.delete(delivery);
    });
    this.inFlight.add(delivery);
    if (!options.detachDelivery) {
      await delivery;
    }
    return event;
  }

  private async claimTransition(
    workspaceId: string,
    pool: string,
    outcome: McpRecoveryOutcome,
    observedAtMs: number,
    jobCreatedAtMs: number,
  ): Promise<{ recoveryId: string; observedAtMs: number } | null> {
    const key = roundKey(workspaceId, pool);
    const candidateId = this.randomId();
    if (this.redis) {
      try {
        const res = await this.redis.eval(
          TRANSITION_LUA,
          1,
          key,
          outcome,
          candidateId,
          observedAtMs,
          ROUND_TTL_SEC,
          CLEARED_RETENTION_SEC,
          jobCreatedAtMs,
          CLOCK_SKEW_TOLERANCE_MS,
        );
        if (Array.isArray(res) && res[0] === 'emit' && typeof res[1] === 'string' && res[1]) {
          const at = Number(res[2]);
          return { recoveryId: res[1], observedAtMs: Number.isFinite(at) && at > 0 ? at : observedAtMs };
        }
        return null;
      } catch {
        // fail-open: fall back to process-local state if Redis eval is transiently unavailable
      }
    }
    return this.claimLocalTransition(key, outcome, candidateId, observedAtMs, jobCreatedAtMs);
  }

  private claimLocalTransition(
    key: string,
    outcome: McpRecoveryOutcome,
    candidateId: string,
    observedAtMs: number,
    jobCreatedAtMs: number,
  ): { recoveryId: string; observedAtMs: number } | null {
    const currentMs = Math.floor(this.now());
    const existing = this.localRounds.get(key);
    const state = existing && existing.expiresAtMs > currentMs ? existing.state : null;
    if (existing && !state) this.localRounds.delete(key);

    if (outcome === 'blocked') {
      if (state) {
        if (
          jobCreatedAtMs > 0
          && (
            jobCreatedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.blockedAtMs
            || (state.clearedAtMs !== undefined && jobCreatedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.clearedAtMs)
          )
        ) {
          return null;
        }
        if (state.clearedAtMs !== undefined && observedAtMs <= state.clearedAtMs) {
          return null;
        }
        if (state.clearedAtMs === undefined && observedAtMs - state.blockedAtMs <= ROUND_TTL_SEC * 1000) {
          return null;
        }
      }
      this.localRounds.set(key, {
        state: { id: candidateId, blockedAtMs: observedAtMs },
        expiresAtMs: currentMs + ROUND_TTL_SEC * 1000,
      });
      return { recoveryId: candidateId, observedAtMs };
    }

    if (!state) return null;

    if (outcome === 'cleared') {
      if (state.clearedAtMs !== undefined || observedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.blockedAtMs) return null;
      const emittedAt = Math.max(observedAtMs, state.blockedAtMs);
      state.clearedAtMs = emittedAt;
      this.localRounds.set(key, {
        state,
        expiresAtMs: Math.min(existing!.expiresAtMs, currentMs + CLEARED_RETENTION_SEC * 1000),
      });
      return { recoveryId: state.id, observedAtMs: emittedAt };
    }

    if (jobCreatedAtMs > 0 && jobCreatedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.blockedAtMs) return null;
    if (state.still402AtMs !== undefined || observedAtMs + CLOCK_SKEW_TOLERANCE_MS < state.blockedAtMs) return null;
    if (state.clearedAtMs !== undefined && observedAtMs > state.clearedAtMs) return null;
    const emittedAt = Math.max(observedAtMs, state.blockedAtMs);
    state.still402AtMs = emittedAt;
    return { recoveryId: state.id, observedAtMs: emittedAt };
  }
}

export function mcpRecoveryReporterFromConfig(
  config: Pick<AppConfig, 'AMR_API_INTERNAL_URL' | 'OPENGAME_INTERNAL_API_TOKEN'>,
  options: {
    readonly redis?: McpRecoveryRedis | null;
    readonly eventBus?: McpRecoveryEventBus | null;
    readonly fetcher?: typeof fetch;
    readonly logger?: Pick<Logger, 'warn'>;
  } = {},
): McpRecoveryReporter | undefined {
  const token = config.OPENGAME_INTERNAL_API_TOKEN?.trim();
  const baseUrl = config.AMR_API_INTERNAL_URL?.trim();
  if (!token || !baseUrl) return undefined;
  return new McpRecoveryReporter({
    baseUrl,
    serviceToken: token,
    redis: options.redis,
    eventBus: options.eventBus,
    fetcher: options.fetcher,
    logger: options.logger,
  });
}

/**
 * Create a token-free relay reporter for worker-media pods. Transitions are still claimed
 * atomically in shared Redis, while HTTP delivery to AMR is relayed through API pods via
 * `MCP_RECOVERY_OUTBOX_KEY` so worker-media never holds `OPENGAME_INTERNAL_API_TOKEN`
 * or opens Kubernetes egress to `amr-api:18080`.
 */
export function mcpRecoveryRelayReporter(options: {
  readonly redis: McpRecoveryRedis;
  readonly eventBus?: McpRecoveryEventBus | null;
  readonly logger?: Pick<Logger, 'warn'>;
  readonly now?: () => number;
  readonly randomId?: () => string;
}): McpRecoveryReporter {
  return new McpRecoveryReporter({
    relayOnly: true,
    redis: options.redis,
    eventBus: options.eventBus,
    logger: options.logger,
    now: options.now,
    randomId: options.randomId,
  });
}
