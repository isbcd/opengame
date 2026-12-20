import { randomUUID } from 'node:crypto';
import type { ChannelWechatQrSession } from '../../shared/channels.ts';
import { getChannelAdapter } from './adapters/index.ts';
import { DEFAULT_ILINK_BASE_URL, pollWechatIlinkQr, startWechatIlinkQr, validateWechatIlinkBaseUrl } from './adapters/wechat.ts';
import type { ChannelRouter } from './router.ts';
import type {
  ActiveChannelTransport,
  ChannelCoordinatorPort,
  ChannelLogger,
  ChannelOwner,
  ChannelStorePort,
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

type StoredQrSession = {
  workspaceId: string;
  ownerId: string;
  targetChannelId?: string;
  qrcode: string;
  baseUrl: string;
  qrcodeSvg: string;
  qrcodeUrl: string;
  expiresAt: number;
};

const RECONCILE_INTERVAL_MS = 20_000;
const LEASE_TTL_MS = 45_000;
const LEASE_RENEW_MS = 15_000;
const QR_TTL_MS = 5 * 60_000;
const QR_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

export type ChannelGatewayManagerDeps = {
  store: ChannelStorePort;
  coordinator: ChannelCoordinatorPort;
  router: ChannelRouter;
  logger?: ChannelLogger;
  fetchImpl?: typeof fetch;
};

export function createChannelGatewayManager(deps: ChannelGatewayManagerDeps) {
  const { store, coordinator, router, logger } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const running = new Map<string, RunningEntry>();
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
    await entry.transport.stop().catch(() => {});
    if (releaseLease) await coordinator.releaseLease(channelId);
  };

  const startChannel = async (channel: DecryptedChannel) => {
    if (closed || channel.transport === 'webhook' || !channel.enabled) return;
    if (channel.platform === 'wechat' && channel.config.wechatMode === 'wecom') return;

    const signature = transportConfigSignature(channel);
    const existing = running.get(channel.id);
    if (existing && existing.configSignature === signature) return;
    if (existing) {
      // Release the existing lease before re-acquiring under Redis SET NX so reconcile restarts immediately.
      await stopEntry(channel.id, true);
    }

    const leased = await coordinator.acquireLease(channel.id, LEASE_TTL_MS);
    if (!leased) return;

    const adapter = getChannelAdapter(channel.platform);
    if (!adapter.startTransport) {
      await coordinator.releaseLease(channel.id);
      return;
    }

    const abort = new AbortController();
    const renewTimer = setInterval(() => {
      void coordinator.renewLease(channel.id, LEASE_TTL_MS).then((ok) => {
        if (!ok) {
          logger?.warn('Lost channel transport lease; stopping', { channelId: channel.id });
          void stopEntry(channel.id, false);
        }
      }).catch(() => {});
    }, LEASE_RENEW_MS);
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
            await router.handleInbound(fresh, event);
          },
          onStatus: async (status, error, botIdentity) => {
            await store.updateRuntimeState(channel.id, {
              status,
              lastError: error ?? null,
              ...(status === 'connected' ? { lastConnectedAt: new Date().toISOString() } : {}),
              ...(botIdentity ? { botIdentity } : {}),
            }).catch(() => {});
          },
        },
        { fetchImpl, signal: abort.signal },
      );

      if (closed) {
        clearInterval(renewTimer);
        abort.abort();
        await transport.stop().catch(() => {});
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
      await store.updateRuntimeState(channel.id, { status: 'error', lastError: errMsg }).catch(() => {});
    }
  };

  const reconcile = async () => {
    if (closed || reconciling) return;
    reconciling = true;
    try {
      const desired = await store.listEnabledPersistent();
      const desiredIds = new Set(desired.map((c) => c.id));
      for (const activeId of [...running.keys()]) {
        if (!desiredIds.has(activeId)) {
          await stopEntry(activeId, true);
        }
      }
      for (const channel of desired) {
        await startChannel(channel);
      }
    } catch (error) {
      logger?.warn('Channel gateway reconcile failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      reconciling = false;
    }
  };

  const reloadChannel = async (channelId: string) => {
    if (closed) return;
    const channel = await store.getByIdPublic(channelId);
    if (!channel || !channel.enabled || channel.transport === 'webhook') {
      await stopEntry(channelId, true);
      if (channel && !channel.enabled) {
        await store.updateRuntimeState(channelId, { status: 'disconnected', lastError: null }).catch(() => {});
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
        } else {
          void reloadChannel(msg.channelId);
        }
      });
      await reconcile();
      reconcileTimer = setInterval(() => {
        void reconcile();
      }, RECONCILE_INTERVAL_MS);
      if (typeof (reconcileTimer as unknown as { unref?: () => void }).unref === 'function') {
        (reconcileTimer as unknown as { unref: () => void }).unref();
      }
    },

    reconcile,
    reloadChannel,
    stopChannel: (channelId: string) => stopEntry(channelId, true),

    async startWechatQrSession(owner: ChannelOwner, options?: { baseUrl?: string; targetChannelId?: string }): Promise<ChannelWechatQrSession> {
      const baseUrl = validateWechatIlinkBaseUrl(options?.baseUrl ?? DEFAULT_ILINK_BASE_URL);
      const qr = await startWechatIlinkQr(baseUrl, fetchImpl);
      const sessionId = randomUUID();
      const expiresAt = Date.now() + QR_TTL_MS;
      const stored: StoredQrSession = {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        targetChannelId: options?.targetChannelId,
        qrcode: qr.qrcode,
        baseUrl,
        qrcodeSvg: qr.qrcodeSvg,
        qrcodeUrl: qr.qrcodeUrl,
        expiresAt,
      };
      await coordinator.setQrSession(sessionId, JSON.stringify(stored), QR_TTL_MS);
      return {
        sessionId,
        status: 'wait',
        qrcodeSvg: qr.qrcodeSvg,
        qrcodeUrl: qr.qrcodeUrl,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    },

    async pollWechatQrSession(
      owner: ChannelOwner,
      sessionId: string,
    ): Promise<{ session: ChannelWechatQrSession; confirmed?: { botToken: string; ilinkBotId?: string; ilinkUserId?: string; baseUrl?: string; targetChannelId?: string } }> {
      if (!QR_SESSION_ID_RE.test(sessionId)) {
        return {
          session: {
            sessionId,
            status: 'expired',
            error: 'QR login session not found or expired.',
            expiresAt: new Date().toISOString(),
          },
        };
      }
      const raw = await coordinator.getQrSession(sessionId);
      let stored: StoredQrSession | null = null;
      if (raw) {
        try {
          stored = JSON.parse(raw) as StoredQrSession;
        } catch {
          await coordinator.deleteQrSession(sessionId);
          stored = null;
        }
      }
      if (!stored || stored.workspaceId !== owner.workspaceId || stored.ownerId !== owner.ownerId) {
        return {
          session: {
            sessionId,
            status: 'expired',
            error: 'QR login session not found or expired.',
            expiresAt: new Date().toISOString(),
          },
        };
      }
      if (stored.expiresAt <= Date.now()) {
        await coordinator.deleteQrSession(sessionId);
        return {
          session: {
            sessionId,
            status: 'expired',
            error: 'QR code expired. Generate a new one.',
            expiresAt: new Date(stored.expiresAt).toISOString(),
          },
        };
      }

      const safeStoredBaseUrl = validateWechatIlinkBaseUrl(stored.baseUrl);
      const polled = await pollWechatIlinkQr(stored.qrcode, safeStoredBaseUrl, fetchImpl);
      if (polled.status === 'expired') {
        await coordinator.deleteQrSession(sessionId);
      }
      if (polled.status === 'confirmed' && polled.botToken) {
        const safeConfirmedBaseUrl = polled.baseUrl
          ? validateWechatIlinkBaseUrl(polled.baseUrl)
          : safeStoredBaseUrl;
        await coordinator.deleteQrSession(sessionId);
        return {
          session: {
            sessionId,
            status: 'confirmed',
            botIdentity: { botId: polled.ilinkBotId, botName: 'WeChat Bot' },
            expiresAt: new Date(stored.expiresAt).toISOString(),
          },
          confirmed: {
            botToken: polled.botToken,
            ilinkBotId: polled.ilinkBotId,
            ilinkUserId: polled.ilinkUserId,
            baseUrl: safeConfirmedBaseUrl,
            targetChannelId: stored.targetChannelId,
          },
        };
      }
      return {
        session: {
          sessionId,
          status: polled.status,
          qrcodeSvg: stored.qrcodeSvg,
          qrcodeUrl: stored.qrcodeUrl,
          expiresAt: new Date(stored.expiresAt).toISOString(),
        },
      };
    },

    activeCount: () => running.size,

    async close() {
      closed = true;
      if (reconcileTimer) {
        clearInterval(reconcileTimer);
        reconcileTimer = null;
      }
      if (unsubscribeSync) {
        await unsubscribeSync().catch(() => {});
        unsubscribeSync = null;
      }
      await Promise.allSettled([...running.keys()].map((id) => stopEntry(id, true)));
    },
  };
}

export type ChannelGatewayManager = ReturnType<typeof createChannelGatewayManager>;
