import { randomUUID } from 'node:crypto';
import type { ChannelCoordinatorPort, ChannelSyncMessage } from '../types.ts';

const SYNC_CHANNEL = 'og:channel:sync';
const LEASE_RENEW_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;
const LEASE_RELEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

export type ChannelRedisLike = {
  set(key: string, value: string, expiryMode: 'PX', time: number, setMode: 'NX'): Promise<string | null>;
  set(key: string, value: string, expiryMode: 'EX', time: number, setMode: 'NX'): Promise<string | null>;
  set(key: string, value: string, expiryMode: 'PX', time: number): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
};

export type ChannelEventBusLike = {
  publish: (channel: string, event: unknown) => Promise<unknown>;
  subscribe: (channel: string, listener: (payload: unknown) => void) => Promise<() => Promise<void>>;
};

export function createRedisChannelCoordinator(
  redis: ChannelRedisLike,
  eventBus: ChannelEventBusLike,
  instanceId = `ch-${randomUUID()}`,
): ChannelCoordinatorPort {
  const leaseKey = (channelId: string) => `og:channel:lease:${channelId}`;
  const dedupKey = (channelId: string, eventId: string) => `og:channel:dedup:${channelId}:${eventId}`;

  return {
    instanceId,

    async acquireLease(channelId: string, ttlMs = 45_000): Promise<boolean> {
      const result = await redis.set(leaseKey(channelId), instanceId, 'PX', ttlMs, 'NX');
      return result === 'OK';
    },

    async renewLease(channelId: string, ttlMs = 45_000): Promise<boolean> {
      const result = await redis.eval(LEASE_RENEW_LUA, 1, leaseKey(channelId), instanceId, ttlMs);
      return Number(result) === 1;
    },

    async releaseLease(channelId: string): Promise<void> {
      await redis.eval(LEASE_RELEASE_LUA, 1, leaseKey(channelId), instanceId).catch(() => {});
    },

    async claimEventDedup(channelId: string, eventId: string, ttlSec = 300): Promise<boolean> {
      const result = await redis.set(dedupKey(channelId, eventId), '1', 'EX', ttlSec, 'NX');
      return result === 'OK';
    },

    async publishSync(msg: ChannelSyncMessage): Promise<void> {
      await eventBus.publish(SYNC_CHANNEL, msg).catch(() => {});
    },

    async subscribeSync(handler: (msg: ChannelSyncMessage) => void): Promise<() => Promise<void>> {
      return eventBus.subscribe(SYNC_CHANNEL, (raw) => {
        try {
          const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<ChannelSyncMessage>;
          if (parsed && typeof parsed.channelId === 'string' && (parsed.action === 'start' || parsed.action === 'stop' || parsed.action === 'restart' || parsed.action === 'reload' || parsed.action === 'revoke')) {
            handler({ channelId: parsed.channelId, action: parsed.action, workspaceId: parsed.workspaceId, principal: parsed.principal });
          }
        } catch {
          // Ignore malformed sync packets.
        }
      });
    },
  };
}

/**
 * Single-process coordinator for local / desktop mode and deterministic unit tests.
 */
export function createLocalChannelCoordinator(instanceId = `local-${randomUUID()}`): ChannelCoordinatorPort {
  const dedup = new Map<string, number>();
  const qrStore = new Map<string, { value: string; expiresAt: number }>();
  const listeners = new Set<(msg: ChannelSyncMessage) => void>();
  const leases = new Map<string, string>();

  const pruneQrStore = (now: number) => {
    for (const [k, entry] of qrStore.entries()) {
      if (entry.expiresAt <= now) qrStore.delete(k);
    }
    while (qrStore.size >= 100) {
      const oldest = qrStore.keys().next().value;
      if (!oldest) break;
      qrStore.delete(oldest);
    }
  };

  const pruneDedup = (now: number) => {
    if (dedup.size < 1800) return;
    for (const [k, exp] of dedup.entries()) {
      if (exp <= now) dedup.delete(k);
    }
    while (dedup.size >= 2000) {
      const oldest = dedup.keys().next().value;
      if (!oldest) break;
      dedup.delete(oldest);
    }
  };

  return {
    instanceId,

    async acquireLease(channelId: string) {
      const existing = leases.get(channelId);
      if (existing && existing !== instanceId) return false;
      leases.set(channelId, instanceId);
      return true;
    },

    async renewLease(channelId: string) {
      return leases.get(channelId) === instanceId;
    },

    async releaseLease(channelId: string) {
      if (leases.get(channelId) === instanceId) leases.delete(channelId);
    },

    async claimEventDedup(channelId: string, eventId: string, ttlSec = 300) {
      const now = Date.now();
      pruneDedup(now);
      const key = `${channelId}:${eventId}`;
      const existing = dedup.get(key);
      if (existing && existing > now) return false;
      dedup.set(key, now + ttlSec * 1000);
      return true;
    },

    async publishSync(msg: ChannelSyncMessage) {
      for (const listener of listeners) {
        listener(msg);
      }
    },

    async subscribeSync(handler: (msg: ChannelSyncMessage) => void) {
      listeners.add(handler);
      return async () => {
        listeners.delete(handler);
      };
    },
  };
}


export type ChannelRateLimitDimension = 'sender' | 'chat' | 'channel' | 'workspace';
export type ChannelRateLimiter = { consume: (dimension: ChannelRateLimitDimension, value: string, max: number, windowMs: number) => Promise<{ allowed: boolean; remaining: number }> };

/** Shared four-dimensional L1 limiter. Redis remains the source of truth across replicas. */
export function createRedisChannelRateLimiter(redis: ChannelRedisLike): ChannelRateLimiter {
  const extended = redis as ChannelRedisLike & { incr?: (key: string) => Promise<number>; pexpire?: (key: string, ms: number) => Promise<number> };
  return {
    async consume(dimension, value, max, windowMs) {
      if (!extended.incr || !extended.pexpire) return { allowed: true, remaining: max };
      const key = `og:channel:limit:${dimension}:${value}`;
      const count = await extended.incr(key);
      if (count === 1) await extended.pexpire(key, Math.max(1, windowMs));
      return { allowed: count <= max, remaining: Math.max(0, max - count) };
    },
  };
}

export type ChannelSessionConcurrency = { acquire: (channelId: string, chatId: string, limit?: number) => Promise<boolean>; release: (channelId: string, chatId: string) => Promise<void> };
/** L2 single-session gate. A lease key makes concurrent turns converge across worker replicas. */
export function createRedisChannelSessionConcurrency(redis: ChannelRedisLike): ChannelSessionConcurrency {
  const held = new Set<string>();
  return {
    async acquire(channelId, chatId, limit = 1) {
      if (limit !== 1) return true;
      const key = `og:channel:session:${channelId}:${chatId}`;
      const result = await redis.set(key, '1', 'PX', 15 * 60_000, 'NX');
      if (result === 'OK') { held.add(key); return true; }
      return false;
    },
    async release(channelId, chatId) {
      const key = `og:channel:session:${channelId}:${chatId}`;
      if (held.has(key)) { await redis.del(key).catch(() => {}); held.delete(key); }
    },
  };
}
