import { getChannelAdapter } from './adapters/index.ts';
import type { ChannelRouter } from './router.ts';
import type { RateLimiter } from '../infra/redis.ts';
import type {
  ActiveChannelTransport,
  ChannelCoordinatorPort,
  ChannelLogger,
  ChannelStorePort,
  ChannelSyncMessage,
  DecryptedChannel,
} from './types.ts';

type RunningEntry = {
  channelId: string;
  configSignature: string;
  transport: ActiveChannelTransport;
  abort: AbortController;
  renewTimer: ReturnType<typeof setInterval>;
};

function transportConfigSignature(channel: DecryptedChannel): string {
  return JSON.stringify({
    platform: channel.platform,
    transport: channel.transport,
    enabled: channel.enabled,
    config: channel.config,
    credentials: channel.credentials,
  });
}


const RECONCILE_INTERVAL_MS = 20_000;
const LEASE_TTL_MS = 45_000;
const LEASE_RENEW_MS = 15_000;

export type ChannelGatewayManagerDeps = {
  store: ChannelStorePort;
  coordinator: ChannelCoordinatorPort;
  router: ChannelRouter;
  logger?: ChannelLogger;
  fetchImpl?: typeof fetch;
  rateLimiter?: Pick<RateLimiter, 'consume'>;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  maxConcurrentPerChat?: number;
  reconcileIntervalMs?: number;
  leaseTtlMs?: number;
  leaseRenewMs?: number;
  onRevoke?: (msg: ChannelSyncMessage) => Promise<void> | void;
  onRateLimited?: (info: { channelId: string; dimension: string; key: string }) => Promise<void> | void;
};

export function createChannelGatewayManager(deps: ChannelGatewayManagerDeps) {
  const { store, coordinator, router, logger } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const rateLimitMax = deps.rateLimitMax ?? 60;
  const rateLimitWindowMs = deps.rateLimitWindowMs ?? 60_000;
  const maxConcurrentPerChat = deps.maxConcurrentPerChat ?? 2;
  const reconcileIntervalMs = deps.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS;
  const leaseTtlMs = deps.leaseTtlMs ?? LEASE_TTL_MS;
  const leaseRenewMs = deps.leaseRenewMs ?? LEASE_RENEW_MS;

  const running = new Map<string, RunningEntry>();
  const inboundWindows = new Map<string, number[]>();
  const activeChats = new Map<string, number>();
  let lastReconcileAt: string | null = null;
  let lastReconcileOk = true;
  const allowInbound = async (event: { channelId: string; chatId: string; senderId: string; workspaceId?: string }): Promise<boolean> => {
    const dimensions: Array<[string, string]> = [
      ['sender', `ws:rl:sender:${event.senderId}`],
      ['chat', `ws:rl:chat:${event.channelId}:${event.chatId}`],
      ['channel', `ws:rl:channel:${event.channelId}`],
      ['workspace', `ws:rl:workspace:${event.workspaceId ?? 'unknown'}`],
    ];
    if (deps.rateLimiter) {
      for (const [dimension, key] of dimensions) {
        const res = await deps.rateLimiter.consume(key, rateLimitMax, rateLimitWindowMs);
        if (!res.allowed) {
          await deps.onRateLimited?.({ channelId: event.channelId, dimension, key });
          return false;
        }
      }
    } else {
      const now = Date.now();
      for (const [dimension, key] of dimensions) {
        const values = (inboundWindows.get(key) ?? []).filter((at) => now - at < rateLimitWindowMs);
        if (values.length >= rateLimitMax) {
          await deps.onRateLimited?.({ channelId: event.channelId, dimension, key });
          return false;
        }
        values.push(now);
        inboundWindows.set(key, values);
      }
    }
    const chat = `${event.channelId}:${event.chatId}`;
    const count = activeChats.get(chat) ?? 0;
    if (count >= maxConcurrentPerChat) return false;
    activeChats.set(chat, count + 1);
    return true;
  };
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeSync: (() => Promise<void>) | null = null;
  let closed = false;
  let reconciling = false;

  const stopEntry = async (channelId: string, releaseLease = true) => {
    const entry = running.get(channelId);
    if (!entry) {
      if (releaseLease) await coordinator.releaseLease(channelId);
      return;
    }
    running.delete(channelId);
    clearInterval(entry.renewTimer);
    entry.abort.abort();
    await entry.transport.stop().catch(() => {
      // fail-open: best-effort transport shutdown during entry stop.
    });
    if (releaseLease) await coordinator.releaseLease(channelId);
  };

  const startChannel = async (channel: DecryptedChannel) => {
    if (closed || !channel.enabled) return;

    const signature = transportConfigSignature(channel);
    const existing = running.get(channel.id);
    if (existing && existing.configSignature === signature) return;
    if (existing) {
      // Release the existing lease before re-acquiring under Redis SET NX so reconcile restarts immediately.
      await stopEntry(channel.id, true);
    }

    const leased = await coordinator.acquireLease(channel.id, leaseTtlMs);
    if (!leased) return;

    const adapter = getChannelAdapter(channel.platform);
    if (!adapter.startTransport) {
      await coordinator.releaseLease(channel.id);
      return;
    }

    const abort = new AbortController();
    const renewTimer = setInterval(() => {
      void coordinator.renewLease(channel.id, leaseTtlMs).then((ok) => {
        if (!ok) {
          logger?.warn('Lost channel transport lease; stopping', { channelId: channel.id });
          void stopEntry(channel.id, false);
        }
      }).catch(() => {
        // fail-open: transient lease renewal failure retries on next interval.
      });
    }, leaseRenewMs);
    if (typeof (renewTimer as unknown as { unref?: () => void }).unref === 'function') {
      (renewTimer as unknown as { unref: () => void }).unref();
    }

    try {
      const transport = await adapter.startTransport(
        channel,
        {
          onInbound: async (event) => {
            const fresh = await store.getByIdPublic(channel.id);
            if (!fresh || !fresh.enabled) return;
            if (
              event.contextMeta?.isBot === true
              || event.contextMeta?.botMessage === true
              || (fresh.botIdentity?.botId && event.senderId === fresh.botIdentity.botId)
            ) return;
            if (!(await allowInbound({ ...event, workspaceId: fresh.workspaceId }))) return;
            const chatKey = `${fresh.id}:${event.chatId}`;
            try { await router.handleInbound(fresh, event); } finally {
              const count = activeChats.get(chatKey) ?? 1;
              if (count <= 1) activeChats.delete(chatKey); else activeChats.set(chatKey, count - 1);
            }
          },
          onStatus: async (status, error, botIdentity) => {
            await store.updateRuntimeState(channel.id, {
              status,
              lastError: error ?? null,
              ...(status === 'connected' ? { lastConnectedAt: new Date().toISOString() } : {}),
              ...(botIdentity ? { botIdentity } : {}),
            }).catch(() => {
              // fail-open: runtime status persistence is best-effort.
            });
          },
        },
        { fetchImpl, signal: abort.signal },
      );

      if (closed) {
        clearInterval(renewTimer);
        abort.abort();
        await transport.stop().catch(() => {
          // fail-open: best-effort transport shutdown when manager already closed.
        });
        await coordinator.releaseLease(channel.id);
        return;
      }

      running.set(channel.id, {
        channelId: channel.id,
        configSignature: signature,
        transport,
        abort,
        renewTimer,
      });
    } catch (error) {
      clearInterval(renewTimer);
      await coordinator.releaseLease(channel.id);
      const errMsg = error instanceof Error ? error.message : 'Failed to start channel transport';
      logger?.warn('Channel transport startup failed', { channelId: channel.id, platform: channel.platform, error: errMsg });
      await store.updateRuntimeState(channel.id, { status: 'error', lastError: errMsg }).catch(() => {
        // fail-open: startup failure is already logged above.
      });
    }
  };

  const reconcile = async () => {
    if (closed || reconciling) return;
    reconciling = true;
    try {
      const desired = await store.listEnabledPersistent();
      const desiredIds = new Set(desired.map((c) => c.id));
      for (const activeId of Array.from(running.keys())) {
        if (!desiredIds.has(activeId)) {
          await stopEntry(activeId, true);
        }
      }
      for (const channel of desired) {
        await startChannel(channel);
      }
      lastReconcileAt = new Date().toISOString();
      lastReconcileOk = true;
    } catch (error) {
      lastReconcileOk = false;
      logger?.warn('Channel gateway reconcile failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      reconciling = false;
    }
  };

  const reloadChannel = async (channelId: string) => {
    if (closed) return;
    const channel = await store.getByIdPublic(channelId);
    if (!channel || !channel.enabled) {
      await stopEntry(channelId, true);
      if (channel && !channel.enabled) {
        await store.updateRuntimeState(channelId, { status: 'disconnected', lastError: null }).catch(() => {
          // fail-open: runtime status persistence is best-effort.
        });
      }
      return;
    }
    await stopEntry(channelId, true);
    await startChannel(channel);
  };

  return {
    async start() {
      if (closed || reconcileTimer) return;
      unsubscribeSync = await coordinator.subscribeSync((msg) => {
        if (msg.action === 'stop') {
          void stopEntry(msg.channelId, true);
        } else if (msg.action === 'revoke') {
          // Revoke is deliberately stronger than reload: immediately abort in-flight turns, flush caches/grants, and stop transport.
          router.abortChannelTurns?.(msg.channelId, { workspaceId: msg.workspaceId, principal: msg.principal });
          void Promise.resolve(deps.onRevoke?.(msg)).catch(() => {
            // fail-open: revoke hook failure must not block transport shutdown.
          });
          if (msg.channelId !== '*') {
            void stopEntry(msg.channelId, true);
          }
        } else {
          void reloadChannel(msg.channelId);
        }
      });
      await reconcile();
      reconcileTimer = setInterval(() => {
        void reconcile();
      }, reconcileIntervalMs);
      if (typeof (reconcileTimer as unknown as { unref?: () => void }).unref === 'function') {
        (reconcileTimer as unknown as { unref: () => void }).unref();
      }
    },

    reconcile,
    reloadChannel,
    stopChannel: (channelId: string) => stopEntry(channelId, true),
    activeCount: () => running.size,
    getReadiness: () => ({
      gateway: closed ? 'stopped' : lastReconcileOk ? 'ok' : 'degraded',
      lastReconcileAt,
      leasedChannels: running.size,
    }),

    async close() {
      closed = true;
      if (reconcileTimer) {
        clearInterval(reconcileTimer);
        reconcileTimer = null;
      }
      if (unsubscribeSync) {
        await unsubscribeSync().catch(() => {
          // fail-open: best-effort sync unsubscribe on manager shutdown.
        });
        unsubscribeSync = null;
      }
      await Promise.allSettled([...running.keys()].map((id) => stopEntry(id, true)));
    },
  };
}

export type ChannelGatewayManager = ReturnType<typeof createChannelGatewayManager>;
