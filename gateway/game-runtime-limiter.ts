import { GameError } from '../shared/game-error.ts';
import { GameRuntime } from './game-vm-runtime.ts';

export type GameLogicExecutionLimiterOptions = {
  /** Sliding window duration in ms for per-tenant and global execution rate limits. */
  windowMs?: number;
  /** Maximum simulate/validate executions allowed per tenant within `windowMs`. */
  maxPerTenantPerWindow?: number;
  /** Maximum simulate/validate executions allowed globally within `windowMs`. */
  maxGlobalPerWindow?: number;
  /** Maximum concurrent in-flight simulate/validate executions per tenant. */
  maxConcurrentPerTenant?: number;
  /** Maximum concurrent in-flight simulate/validate executions globally. */
  maxConcurrentGlobal?: number;
  /** Maximum number of tracked tenant buckets retained before pruning idle entries. */
  maxTrackedTenants?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
};

type TenantExecutionBucket = {
  active: number;
  timestamps: number[];
};

function pruneExpiredTimestamps(timestamps: number[], cutoff: number): void {
  let drop = 0;
  while (drop < timestamps.length && timestamps[drop] <= cutoff) drop += 1;
  if (drop > 0) timestamps.splice(0, drop);
}

/**
 * Lightweight in-memory concurrency and rolling-window rate guard for `simulate` and `validate`.
 * Prevents concurrent or bursty spinning `logic.js` executions from starving the Node.js event loop
 * while keeping generous headroom for normal single-user workflows.
 */
export class GameLogicExecutionLimiter {
  private readonly windowMs: number;
  private readonly maxPerTenantPerWindow: number;
  private readonly maxGlobalPerWindow: number;
  private readonly maxConcurrentPerTenant: number;
  private readonly maxConcurrentGlobal: number;
  private readonly maxTrackedTenants: number;
  private readonly now: () => number;
  private globalActive = 0;
  private readonly globalTimestamps: number[] = [];
  private readonly tenants = new Map<string, TenantExecutionBucket>();

  constructor(options: GameLogicExecutionLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxPerTenantPerWindow = options.maxPerTenantPerWindow ?? 30;
    this.maxGlobalPerWindow = options.maxGlobalPerWindow ?? 200;
    this.maxConcurrentPerTenant = options.maxConcurrentPerTenant ?? 4;
    this.maxConcurrentGlobal = options.maxConcurrentGlobal ?? 16;
    this.maxTrackedTenants = options.maxTrackedTenants ?? 2048;
    this.now = options.now ?? Date.now;
  }

  private evictStaleTenants(cutoff: number): void {
    for (const [key, bucket] of this.tenants) {
      pruneExpiredTimestamps(bucket.timestamps, cutoff);
      if (bucket.active === 0 && bucket.timestamps.length === 0) {
        this.tenants.delete(key);
      }
    }
    if (this.tenants.size < this.maxTrackedTenants) return;
    for (const [key, bucket] of this.tenants) {
      if (bucket.active === 0) {
        this.tenants.delete(key);
        if (this.tenants.size < this.maxTrackedTenants) break;
      }
    }
  }

  acquire(tenantKey: string): () => void {
    const key = tenantKey.trim() || 'default';
    const currentTime = this.now();
    const cutoff = currentTime - this.windowMs;
    pruneExpiredTimestamps(this.globalTimestamps, cutoff);
    if (this.globalActive >= this.maxConcurrentGlobal) {
      throw new GameError('Too many concurrent game logic executions; retry shortly', 429, 'GAME_LOGIC_RATE_LIMITED', false);
    }
    if (this.globalTimestamps.length >= this.maxGlobalPerWindow) {
      throw new GameError('Too many game logic executions; retry shortly', 429, 'GAME_LOGIC_RATE_LIMITED', false);
    }

    let bucket = this.tenants.get(key);
    if (bucket) {
      pruneExpiredTimestamps(bucket.timestamps, cutoff);
      // Refresh Map insertion order so eviction favors the least recently active idle tenants.
      this.tenants.delete(key);
      this.tenants.set(key, bucket);
    } else {
      if (this.tenants.size >= this.maxTrackedTenants) {
        this.evictStaleTenants(cutoff);
      }
      bucket = { active: 0, timestamps: [] };
    }

    if (bucket.active >= this.maxConcurrentPerTenant) {
      if (bucket.active === 0 && bucket.timestamps.length === 0) this.tenants.delete(key);
      throw new GameError('Too many concurrent game logic executions for this workspace; retry shortly', 429, 'GAME_LOGIC_RATE_LIMITED', false);
    }
    if (bucket.timestamps.length >= this.maxPerTenantPerWindow) {
      throw new GameError('Game logic execution rate limit exceeded; retry shortly', 429, 'GAME_LOGIC_RATE_LIMITED', false);
    }

    this.globalActive += 1;
    this.globalTimestamps.push(currentTime);
    bucket.active += 1;
    bucket.timestamps.push(currentTime);
    this.tenants.set(key, bucket);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.globalActive = Math.max(0, this.globalActive - 1);
      bucket.active = Math.max(0, bucket.active - 1);
      const releaseCutoff = this.now() - this.windowMs;
      pruneExpiredTimestamps(bucket.timestamps, releaseCutoff);
      if (bucket.active === 0 && bucket.timestamps.length === 0) {
        this.tenants.delete(key);
      }
    };
  }

  async run<T>(tenantKey: string, task: () => Promise<T>): Promise<T> {
    const release = this.acquire(tenantKey);
    try {
      return await task();
    } finally {
      release();
    }
  }
}

export const gameLogicExecutionLimiter = new GameLogicExecutionLimiter();

/** Executes the standard 50-tick deterministic validation check inside a bounded QuickJS runtime. */
export function validateGameLogicInSandbox(logic: string, multiplayer: boolean): string | null {
  try {
    const runtime = new GameRuntime(logic, 'validation', { totalBudgetMs: 1000 });
    try {
      const players = multiplayer
        ? ['one', 'two']
        : Array.from({ length: Math.max(1, runtime.meta.minPlayers) }, (_, i) => 'player-' + (i + 1));
      runtime.setup(players);
      for (let tick = 0; tick < 50; tick++) {
        runtime.tick(tick);
        for (const player of players) {
          runtime.apply(player, { type: 'noop' }, multiplayer);
          runtime.view(player);
        }
        if (runtime.over().over) break;
      }
    } finally {
      runtime.dispose();
    }
    return null;
  } catch (error) {
    return error instanceof GameError ? error.message : 'logic.js validation failed';
  }
}
