import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isMain } from '../../shared/entry.ts';
import { RuntimeEnv, runtimeEnv, type EnvSource } from '../../shared/runtime-env.ts';
import { getChannelAdapter } from '../channels/adapters/index.ts';
import { ChannelCredentialCipher } from '../channels/crypto.ts';
import { createChannelGatewayManager } from '../channels/gateway-manager.ts';
import { createChannelRouter } from '../channels/router.ts';
import { createPgChannelStore } from '../channels/stores/pg-store.ts';
import { createRedisChannelCoordinator } from '../channels/stores/redis-coord.ts';
import { createRedisCloudTurnJobPort, type CallbackDelivery } from '../channels/turn-job-port.ts';
import type { ChannelSuperAgentRunner, OutboundChannelMessage } from '../channels/types.ts';
import { createDbHandle } from '../db/client.ts';
import { createRedisClient, RedisEventBus } from '../infra/redis.ts';

export type ChannelsWorkerReadiness = {
  gateway: string;
  lastReconcileAt: string | null;
  leasedChannels: number;
  instanceId?: string;
};

export function validateChannelsWorkerEncryptionKey(env: EnvSource = runtimeEnv.source): void {
  const raw = env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY?.trim();
  const keyring = env.CHANNEL_CREDENTIAL_ENCRYPTION_KEYS?.trim();
  const secret = raw?.replace(/^v\d+:/, '');
  const hasKeyringEntry =
    keyring?.split(',').some((entry) => /^(?:v)?\d+:.{32,}$/.test(entry.trim()))
    || Boolean(keyring && keyring.startsWith('{'));
  if ((!secret || secret.length < 32) && !hasKeyringEntry) {
    throw new Error('CHANNEL_CREDENTIAL_ENCRYPTION_KEY or CHANNEL_CREDENTIAL_ENCRYPTION_KEYS is required for worker-channels');
  }
}

export type ChannelsWorkerOptions = {
  port?: number;
  host?: string;
  getReadiness?: () => ChannelsWorkerReadiness;
  checkHealth?: () => Promise<boolean> | boolean;
  releaseLeases?: () => Promise<void>;
  exitOnSignal?: boolean;
};

/** Lightweight Channels-only worker probe. It intentionally has no CloudBridge import. */
export function startChannelsWorker(options: ChannelsWorkerOptions = {}): {
  server: Server;
  ready: Promise<{ port: number }>;
  shutdown: () => Promise<void>;
} {
  const getState = options.getReadiness ?? (() => ({ gateway: 'ok', lastReconcileAt: null, leasedChannels: 0 }));
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === '/readyz') {
      void Promise.resolve(options.checkHealth ? options.checkHealth() : true)
        .catch(() => {
          // fail-open: report probe unhealthy rather than crashing readiness handler.
          return false;
        })
        .then((healthy) => {
          const channels = getState();
          const ok = healthy && channels.gateway !== 'degraded' && channels.gateway !== 'stopped';
          res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok, status: ok ? 'ok' : 'degraded', channels }));
        });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await options.releaseLeases?.().catch(() => {
      // fail-open: leases expire via TTL if shutdown release encounters a transient error.
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  const handleSignal = () => {
    void shutdown().finally(() => {
      if (options.exitOnSignal) process.exit(0);
    });
  };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);

  const port = options.port ?? runtimeEnv.number('port', 4173);
  const host = options.host ?? '127.0.0.1';
  const ready = new Promise<{ port: number }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo | null;
      resolve({ port: addr?.port ?? port });
    });
  });

  return { server, ready, shutdown };
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function createWorkerFetch(env: EnvSource, baseFetch: typeof fetch = fetch): typeof fetch {
  const rawOverrides = env.CHANNELS_PLATFORM_API_OVERRIDES?.trim();
  if (!rawOverrides) return baseFetch;
  const overrides: Record<string, string> = {};
  try {
    const parsed = JSON.parse(rawOverrides) as Record<string, unknown>;
    for (const [prefix, target] of Object.entries(parsed)) {
      if (typeof target === 'string' && /^https?:\/\//i.test(target)) {
        overrides[prefix.replace(/\/+$/, '')] = target.replace(/\/+$/, '');
      }
    }
  } catch {
    // fail-open: ignore malformed CHANNELS_PLATFORM_API_OVERRIDES JSON and use standard fetch.
    return baseFetch;
  }
  const entries = Object.entries(overrides);
  if (entries.length === 0) return baseFetch;
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    for (const [prefix, target] of entries) {
      if (url.startsWith(prefix)) {
        return baseFetch(`${target}${url.slice(prefix.length)}`, init);
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;
}

/**
 * Full standalone cloud-native `worker-channels` runtime.
 * Connects PostgreSQL + Redis, acquires per-channel single-active leases, runs
 * persistent outbound WebSocket gateways, and drains durable Redis turn callbacks.
 * Intentionally has zero dependency on `gateway/cloud-bridge.ts`.
 */
export async function bootstrapChannelsWorkerFromEnv(
  env: EnvSource = runtimeEnv.source,
): Promise<{ port: number; instanceId: string; shutdown: () => Promise<void> }> {
  validateChannelsWorkerEncryptionKey(env);
  const vars = new RuntimeEnv(env);

  if (!env.DATABASE_URL || !env.REDIS_URL) {
    const handle = startChannelsWorker({ exitOnSignal: true });
    const { port } = await handle.ready;
    return { port, instanceId: env.CHANNELS_WORKER_INSTANCE_ID || 'probe-only', shutdown: handle.shutdown };
  }

  const dbHandle = createDbHandle({
    connectionString: env.DATABASE_URL,
    max: parsePositiveIntEnv(env.PG_POOL_MAX, 5),
  });
  const redis = createRedisClient(env.REDIS_URL, 'command');
  const eventBus = new RedisEventBus(env.REDIS_URL);

  const cipher = new ChannelCredentialCipher({
    AUTH_MODE: 'oidc',
    ALLOW_INSECURE_DEV_AUTH: false,
    NODE_ENV: (env.NODE_ENV as 'development' | 'test' | 'production') || 'production',
    APP_DEPLOYMENT_MODE: 'cloud',
    CHANNEL_CREDENTIAL_ENCRYPTION_KEY: env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY,
    CHANNEL_CREDENTIAL_ENCRYPTION_KEYS: env.CHANNEL_CREDENTIAL_ENCRYPTION_KEYS,
    CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION: env.CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION
      ? Number(env.CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION)
      : undefined,
  });
  // Fail-closed before accepting traffic or leases.
  cipher.getActiveKeyVersion();

  const store = createPgChannelStore(dbHandle.db, cipher);
  const coordinator = createRedisChannelCoordinator(redis, eventBus, env.CHANNELS_WORKER_INSTANCE_ID || undefined);
  const turnJobs = createRedisCloudTurnJobPort(redis, {
    claimLockTtlMs: parsePositiveIntEnv(env.CHANNELS_CALLBACK_LOCK_TTL_MS, 30_000),
  });

  const durableRunner: ChannelSuperAgentRunner = {
    async runTurn(owner, input) {
      const job = await turnJobs.submit({
        idempotencyKey: input.requestId,
        workspaceId: owner.workspaceId,
        channelId: input.channelId,
        payload: {
          ownerId: owner.ownerId,
          chatId: input.chatId,
          title: input.title,
          text: input.text,
        },
      });
      return {
        chatId: input.chatId ?? job.id,
        state: 'running',
        assistantText: '',
        artifacts: [],
        approvals: [],
      };
    },
    async stopTurn(_owner, chatId) {
      await turnJobs.cancel(chatId);
    },
    async answerApproval(_owner, chatId) {
      return { chatId, state: 'idle', assistantText: '', artifacts: [], approvals: [] };
    },
    async getChat(_owner, chatId) {
      const job = await turnJobs.getJob?.(chatId);
      if (!job) return null;
      return {
        chatId: job.id,
        state: job.status === 'cancelled' ? 'cancelled' : job.status === 'completed' ? 'idle' : 'running',
        assistantText: '',
        artifacts: [],
        approvals: [],
      };
    },
  };

  const workerFetch = createWorkerFetch(env);
  const publicOrigin = vars.get('publicOrigin') || 'https://cloud.opendesign.local';
  const router = createChannelRouter({
    store,
    coordinator,
    runner: durableRunner,
    publicOrigin,
    fetchImpl: workerFetch,
  });

  const gateway = createChannelGatewayManager({
    store,
    coordinator,
    router,
    fetchImpl: workerFetch,
    reconcileIntervalMs: parsePositiveIntEnv(env.CHANNELS_RECONCILE_INTERVAL_MS, 20_000),
    leaseTtlMs: parsePositiveIntEnv(env.CHANNELS_LEASE_TTL_MS, 45_000),
    leaseRenewMs: parsePositiveIntEnv(env.CHANNELS_LEASE_RENEW_MS, 15_000),
  });

  const callbackWebhookUrl = env.CHANNELS_CALLBACK_WEBHOOK_URL?.trim();
  const callbackPollMs = parsePositiveIntEnv(env.CHANNELS_CALLBACK_POLL_MS, 1_000);
  let drainingCallbacks = false;

  const deliverCallback = async (cb: CallbackDelivery) => {
    try {
      const payload = (cb.payload && typeof cb.payload === 'object' ? cb.payload : {}) as Record<string, unknown>;
      const targetUrl = typeof payload.deliveryUrl === 'string' && /^https?:\/\//i.test(payload.deliveryUrl)
        ? payload.deliveryUrl
        : callbackWebhookUrl;
      if (targetUrl) {
        const res = await workerFetch(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deliveryId: cb.deliveryId,
            jobId: cb.jobId,
            channelId: cb.channelId,
            workerId: coordinator.instanceId,
            payload: cb.payload,
          }),
        });
        if (!res.ok) {
          throw new Error(`Callback delivery HTTP ${res.status}`);
        }
      } else {
        const channel = await store.getByIdPublic(cb.channelId);
        if (!channel) {
          throw new Error(`Channel ${cb.channelId} not found for callback delivery`);
        }
        await getChannelAdapter(channel.platform).sendMessage(channel, cb.payload as OutboundChannelMessage, workerFetch);
      }
      await turnJobs.markCallbackDelivered?.(cb.deliveryId);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await turnJobs.markCallbackFailed?.(cb.deliveryId, errMsg);
    }
  };

  const pollCallbacks = async () => {
    if (drainingCallbacks) return;
    drainingCallbacks = true;
    try {
      const pending = await turnJobs.claimPendingCallbacks?.(20) ?? [];
      for (const cb of pending) {
        await deliverCallback(cb);
      }
    } catch (error) {
      console.warn('[worker-channels] callback poll error:', error instanceof Error ? error.message : String(error));
    } finally {
      drainingCallbacks = false;
    }
  };

  const callbackTimer = setInterval(() => {
    void pollCallbacks();
  }, callbackPollMs);
  if (typeof (callbackTimer as unknown as { unref?: () => void }).unref === 'function') {
    (callbackTimer as unknown as { unref: () => void }).unref();
  }

  const parsedPort = vars.number('port');
  const listenPort = parsedPort !== undefined && parsedPort >= 0 ? Math.floor(parsedPort) : 4173;
  const workerHandle = startChannelsWorker({
    host: env.BIND_HOST?.trim() || '127.0.0.1',
    port: listenPort,
    getReadiness: () => ({
      ...gateway.getReadiness(),
      instanceId: coordinator.instanceId,
    }),
    checkHealth: async () => {
      const [dbOk, redisOk] = await Promise.all([
        dbHandle.checkHealth().catch(() => {
          // fail-open: treat database check error as unhealthy probe result.
          return false;
        }),
        redis.ping().then((pong) => pong === 'PONG').catch(() => {
          // fail-open: treat Redis ping error as unhealthy probe result.
          return false;
        }),
      ]);
      return dbOk && redisOk;
    },
    releaseLeases: async () => {
      clearInterval(callbackTimer);
      await gateway.close();
      await Promise.allSettled([eventBus.close(), redis.quit(), dbHandle.close()]);
    },
    exitOnSignal: true,
  });

  await gateway.start();
  void pollCallbacks();
  const { port } = await workerHandle.ready;
  console.log(JSON.stringify({ event: 'worker_channels_ready', port, instanceId: coordinator.instanceId }));
  return { port, instanceId: coordinator.instanceId, shutdown: workerHandle.shutdown };
}

const startupEnv = runtimeEnv.source;
if ((startupEnv.WORKER_ROLE === 'channels' || isMain(import.meta.url)) && !startupEnv.CHANNELS_WORKER_MANUAL_START) {
  void bootstrapChannelsWorkerFromEnv(startupEnv).catch((error) => {
    console.error('[worker-channels] startup refused:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
