export interface AuthKeyValueCache {
  get(key: string): Promise<string | null>;
  /** Deadline-aware mutations must check the absolute Unix time at execution, including after reconnects. */
  set(key: string, value: string, ttlSec: number, deadlineMs?: number): Promise<void>;
  del(key: string, deadlineMs?: number): Promise<void>;
  /** Delete the whole set atomically only if every live key has the expected value. */
  consumeMatching?(keys: string[], expected: string): Promise<boolean>;
  /** Atomically read and delete a key (e.g. Redis GETDEL) for single-use tokens. */
  getdel?(key: string): Promise<string | null>;
}

export class InMemoryAuthCache implements AuthKeyValueCache {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSec: number, deadlineMs?: number): Promise<void> {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) return;
    this.store.set(key, { value, expiresAt: Date.now() + Math.max(1, ttlSec) * 1000 });
  }

  async del(key: string, deadlineMs?: number): Promise<void> {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) return;
    this.store.delete(key);
  }

  async consumeMatching(keys: string[], expected: string): Promise<boolean> {
    const now = Date.now();
    for (const key of keys) {
      const entry = this.store.get(key);
      if (!entry || entry.expiresAt <= now || entry.value !== expected) return false;
    }
    for (const key of keys) this.store.delete(key);
    return keys.length > 0;
  }

  async getdel(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    this.store.delete(key);
    if (Date.now() >= entry.expiresAt) {
      return null;
    }
    return entry.value;
  }
}

// A queued command can outlive its caller. Check the deadline atomically with the mutation.
const MUTATE_BEFORE_DEADLINE = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
if now >= tonumber(ARGV[1]) then return 0 end
if #ARGV == 1 then return redis.call('DEL', KEYS[1]) end
return redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
`;

export function createRedisAuthCache(redis: {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', duration: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  getdel?(key: string): Promise<string | null>;
  eval?(script: string, numkeys: number, ...args: string[]): Promise<unknown>;
}): AuthKeyValueCache {
  async function mutateBeforeDeadline(key: string, deadlineMs: number, ...args: string[]) {
    if (!redis.eval) throw new Error('Deadline-aware cache mutations require Redis scripting.');
    await redis.eval(MUTATE_BEFORE_DEADLINE, 1, key, String(deadlineMs), ...args);
  }
  return {
    async get(key: string) {
      return redis.get(key);
    },
    async set(key: string, value: string, ttlSec: number, deadlineMs?: number) {
      const ttl = Math.max(1, Math.floor(ttlSec));
      if (deadlineMs === undefined) await redis.set(key, value, 'EX', ttl);
      else await mutateBeforeDeadline(key, deadlineMs, value, String(ttl));
    },
    async del(key: string, deadlineMs?: number) {
      if (deadlineMs === undefined) await redis.del(key);
      else await mutateBeforeDeadline(key, deadlineMs);
    },
    async consumeMatching(keys, expected) {
      if (!redis.eval || !keys.length) return false;
      const result = await redis.eval(`
        for _, key in ipairs(KEYS) do
          if redis.call('GET', key) ~= ARGV[1] then return 0 end
        end
        redis.call('DEL', unpack(KEYS))
        return 1
      `, keys.length, ...keys, expected);
      return result === 1;
    },
    async getdel(key: string) {
      if (typeof redis.getdel === 'function') {
        return redis.getdel(key);
      }
      if (typeof redis.eval === 'function') {
        const res = await redis.eval(
          "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v",
          1,
          key,
        );
        return typeof res === 'string' ? res : null;
      }
      const value = await redis.get(key);
      if (value === null) return null;
      await redis.del(key);
      return value;
    },
  };
}

// Redis errors can carry command arguments, including the entire serialized identity.
export function protectIdentityCache(cache: AuthKeyValueCache): AuthKeyValueCache {
  async function run<T>(command: () => Promise<T>): Promise<T> {
    try {
      return await command();
    } catch {
      throw new Error('Identity cache unavailable.');
    }
  }
  return {
    get: (...args) => run(() => cache.get(...args)),
    set: (...args) => run(() => cache.set(...args)),
    del: (...args) => run(() => cache.del(...args)),
  };
}
