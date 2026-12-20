import { randomUUID } from 'node:crypto';
import {
  CHANNEL_CREDENTIAL_FIELDS,
  CHANNEL_PLATFORM_BY_ID,
  CHANNEL_PLATFORM_CATALOG,
  CHANNELS_API,
  CHANNEL_SLASH_COMMANDS,
  isChannelPlatform,
  isChannelTransport,
  normalizeChannelConfig,
  type ChannelCreateInput,
  type ChannelCredentialsInput,
  type ChannelPairingRecord,
  type ChannelSimulateInput,
  type ChannelSimulateResult,
  type ChannelSummary,
  type ChannelTestResult,
  type ChannelUpdateInput,
  type ChannelWechatQrSession,
} from '../../shared/channels.ts';
import { CloudError } from '../contracts/errors.ts';
import { getChannelAdapter } from './adapters/index.ts';
import { validateWechatIlinkBaseUrl } from './adapters/wechat.ts';
import { generatePairingCode, generateWebhookSecret, hashWebhookSecret, maskChannelCredentials } from './crypto.ts';
import type { ChannelGatewayManager } from './gateway-manager.ts';
import type { ChannelRouter } from './router.ts';
import type {
  ChannelCoordinatorPort,
  ChannelOwner,
  ChannelStorePort,
  DecryptedChannel,
  WebhookHttpInput,
  WebhookHttpOutput,
} from './types.ts';

function hasWebhookVerificationCredentials(channel: DecryptedChannel): boolean {
  switch (channel.platform) {
    case 'feishu':
      return Boolean(channel.credentials.verificationToken?.trim() || channel.credentials.encryptKey?.trim());
    case 'telegram':
      return Boolean(channel.credentials.webhookSecret?.trim());
    case 'discord':
      return Boolean(channel.credentials.publicKey?.trim());
    case 'slack':
      return Boolean(channel.credentials.signingSecret?.trim());
    case 'qq':
      return Boolean(channel.credentials.appSecret?.trim());
    case 'wechat':
      return channel.config.wechatMode === 'wecom'
        && Boolean(channel.credentials.wecomToken?.trim() && channel.credentials.encodingAesKey?.trim());
  }
}

function normalizeAndValidateChannelConfig(
  platform: DecryptedChannel['platform'],
  rawConfig: Parameters<typeof normalizeChannelConfig>[1],
) {
  const config = normalizeChannelConfig(platform, rawConfig);
  if (platform === 'wechat' && config.ilinkBaseUrl) {
    config.ilinkBaseUrl = validateWechatIlinkBaseUrl(config.ilinkBaseUrl);
  }
  return config;
}

function sanitizeCredentials(input: unknown): ChannelCredentialsInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const raw = input as Record<string, unknown>;
  const out: ChannelCredentialsInput = {};
  for (const field of CHANNEL_CREDENTIAL_FIELDS) {
    const val = raw[field];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0 && trimmed.length <= 4096) {
        out[field] = trimmed;
      }
    }
  }
  return out;
}

function summarizeChannel(channel: DecryptedChannel, publicOrigin: string): ChannelSummary {
  const origin = publicOrigin.replace(/\/+$/, '');
  return {
    id: channel.id,
    workspaceId: channel.workspaceId,
    ownerId: channel.ownerId,
    platform: channel.platform,
    name: channel.name,
    enabled: channel.enabled,
    transport: channel.transport,
    config: channel.config,
    credentials: maskChannelCredentials(channel.credentials),
    hasWebhookSecret: Boolean(channel.webhookSecretHash),
    webhookUrl: `${origin}${CHANNELS_API}/webhook/${channel.id}`,
    botIdentity: channel.botIdentity,
    status: channel.status,
    lastError: channel.lastError,
    lastConnectedAt: channel.lastConnectedAt,
    lastEventAt: channel.lastEventAt,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
  };
}

export type ChannelServiceDeps = {
  store: ChannelStorePort;
  coordinator: ChannelCoordinatorPort;
  router: ChannelRouter;
  gateway: ChannelGatewayManager;
  publicOrigin: string;
  fetchImpl?: typeof fetch;
};

export function createChannelService(deps: ChannelServiceDeps) {
  const { store, coordinator, router, gateway, publicOrigin } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function requireOwned(owner: ChannelOwner, id: string): Promise<DecryptedChannel> {
    const channel = await store.getByOwner(owner, id);
    if (!channel) {
      throw new CloudError('NOT_FOUND', 'Channel not found.', { status: 404 });
    }
    return channel;
  }

  return {
    async list(owner: ChannelOwner) {
      const rows = await store.listByOwner(owner);
      return {
        channels: rows.map((row) => summarizeChannel(row, publicOrigin)),
        platforms: CHANNEL_PLATFORM_CATALOG,
        webhookBaseUrl: `${publicOrigin.replace(/\/+$/, '')}${CHANNELS_API}/webhook`,
        slashCommands: CHANNEL_SLASH_COMMANDS,
      };
    },

    async get(owner: ChannelOwner, id: string): Promise<{ channel: ChannelSummary }> {
      const channel = await requireOwned(owner, id);
      return { channel: summarizeChannel(channel, publicOrigin) };
    },

    async create(owner: ChannelOwner, input: ChannelCreateInput): Promise<{ channel: ChannelSummary; webhookSecret?: string }> {
      if (!isChannelPlatform(input.platform)) {
        throw new CloudError('INVALID_ARGUMENT', 'Unsupported channel platform.', { status: 400 });
      }
      const spec = CHANNEL_PLATFORM_BY_ID[input.platform];
      const transport = input.transport && isChannelTransport(input.transport) && spec.supportedTransports.includes(input.transport)
        ? input.transport
        : spec.defaultTransport;
      const name = (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : spec.name).slice(0, 80);
      const config = normalizeAndValidateChannelConfig(input.platform, input.config);
      const credentials = sanitizeCredentials(input.credentials);
      const enabled = typeof input.enabled === 'boolean' ? input.enabled : true;

      let webhookSecret: string | undefined;
      let webhookSecretHash: string | null = null;
      if (transport === 'webhook') {
        webhookSecret = generateWebhookSecret();
        webhookSecretHash = hashWebhookSecret(webhookSecret);
      }

      const created = await store.create({
        id: randomUUID(),
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: input.platform,
        name,
        enabled,
        transport,
        config,
        credentials,
        webhookSecretHash,
        botIdentity: null,
      });

      await coordinator.publishSync({ channelId: created.id, action: enabled ? 'reload' : 'stop' });
      return {
        channel: summarizeChannel(created, publicOrigin),
        ...(webhookSecret ? { webhookSecret } : {}),
      };
    },

    async update(owner: ChannelOwner, id: string, input: ChannelUpdateInput): Promise<{ channel: ChannelSummary; webhookSecret?: string }> {
      const current = await requireOwned(owner, id);
      const spec = CHANNEL_PLATFORM_BY_ID[current.platform];
      const nextTransport = input.transport && isChannelTransport(input.transport) && spec.supportedTransports.includes(input.transport)
        ? input.transport
        : current.transport;
      const nextConfig = input.config
        ? normalizeAndValidateChannelConfig(current.platform, { ...current.config, ...input.config })
        : current.config;
      const incomingCreds = sanitizeCredentials(input.credentials);
      const mergedCreds = Object.keys(incomingCreds).length > 0
        ? { ...current.credentials, ...incomingCreds }
        : undefined;

      let webhookSecret: string | undefined;
      let webhookSecretHash: string | null | undefined;
      if (input.rotateWebhookSecret || (nextTransport === 'webhook' && !current.webhookSecretHash)) {
        webhookSecret = generateWebhookSecret();
        webhookSecretHash = hashWebhookSecret(webhookSecret);
      }

      const nextName = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : undefined;
      const updated = await store.update(owner, id, {
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
        transport: nextTransport,
        config: nextConfig,
        ...(mergedCreds ? { credentials: mergedCreds } : {}),
        ...(webhookSecretHash !== undefined ? { webhookSecretHash } : {}),
      });
      if (!updated) throw new CloudError('NOT_FOUND', 'Channel not found.', { status: 404 });

      await coordinator.publishSync({ channelId: updated.id, action: updated.enabled ? 'reload' : 'stop' });
      return {
        channel: summarizeChannel(updated, publicOrigin),
        ...(webhookSecret ? { webhookSecret } : {}),
      };
    },

    async remove(owner: ChannelOwner, id: string): Promise<{ deleted: true }> {
      const deleted = await store.delete(owner, id);
      if (!deleted) throw new CloudError('NOT_FOUND', 'Channel not found.', { status: 404 });
      await coordinator.publishSync({ channelId: id, action: 'stop' });
      return { deleted: true };
    },

    async testDraft(owner: ChannelOwner, input: ChannelCreateInput): Promise<ChannelTestResult> {
      if (!isChannelPlatform(input.platform)) {
        throw new CloudError('INVALID_ARGUMENT', 'Unsupported channel platform.', { status: 400 });
      }
      const spec = CHANNEL_PLATFORM_BY_ID[input.platform];
      const transport = input.transport && isChannelTransport(input.transport) && spec.supportedTransports.includes(input.transport)
        ? input.transport
        : spec.defaultTransport;
      const draft: DecryptedChannel = {
        id: '00000000-0000-0000-0000-000000000000',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: input.platform,
        name: input.name?.trim() || spec.name,
        enabled: true,
        transport,
        config: normalizeAndValidateChannelConfig(input.platform, input.config),
        credentialsKeyVersion: 1,
        credentialsEncrypted: '',
        webhookSecretHash: null,
        botIdentity: null,
        status: 'disconnected',
        lastError: null,
        lastConnectedAt: null,
        lastEventAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentials: sanitizeCredentials(input.credentials),
      };
      return getChannelAdapter(draft.platform).testConnection(draft, fetchImpl);
    },

    async testSaved(owner: ChannelOwner, id: string): Promise<ChannelTestResult> {
      const channel = await requireOwned(owner, id);
      const result = await getChannelAdapter(channel.platform).testConnection(channel, fetchImpl);
      if (result.ok) {
        await store.updateRuntimeState(channel.id, {
          ...(result.botIdentity ? { botIdentity: result.botIdentity } : {}),
          lastError: null,
        }).catch(() => {});
      } else {
        await store.updateRuntimeState(channel.id, {
          lastError: result.error ?? 'Connection test failed',
        }).catch(() => {});
      }
      return result;
    },

    async reconnect(owner: ChannelOwner, id: string): Promise<{ ok: true }> {
      const channel = await requireOwned(owner, id);
      await coordinator.publishSync({ channelId: channel.id, action: channel.enabled ? 'reload' : 'stop' });
      return { ok: true };
    },

    async startWechatQr(owner: ChannelOwner, input?: { baseUrl?: string; channelId?: string }): Promise<ChannelWechatQrSession> {
      if (input?.channelId) {
        await requireOwned(owner, input.channelId);
      }
      return gateway.startWechatQrSession(owner, {
        baseUrl: input?.baseUrl,
        targetChannelId: input?.channelId,
      });
    },

    async pollWechatQr(owner: ChannelOwner, sessionId: string): Promise<ChannelWechatQrSession> {
      const polled = await gateway.pollWechatQrSession(owner, sessionId);
      if (polled.session.status === 'confirmed' && polled.confirmed) {
        const { botToken, ilinkBotId, ilinkUserId, baseUrl, targetChannelId } = polled.confirmed;
        const safeBaseUrl = baseUrl ? validateWechatIlinkBaseUrl(baseUrl) : undefined;
        if (targetChannelId) {
          const existing = await store.getByOwner(owner, targetChannelId);
          if (existing) {
            const nextAllowed = ilinkUserId
              ? [...new Set([...existing.config.allowedSenders, ilinkUserId])]
              : existing.config.allowedSenders;
            await store.update(owner, targetChannelId, {
              enabled: true,
              transport: 'polling',
              config: normalizeAndValidateChannelConfig('wechat', {
                ...existing.config,
                wechatMode: 'ilink',
                ilinkBaseUrl: safeBaseUrl,
                allowedSenders: nextAllowed,
              }),
              credentials: {
                ...existing.credentials,
                ilinkBotToken: botToken,
                ...(ilinkBotId ? { ilinkBotId } : {}),
                ...(ilinkUserId ? { ilinkUserId } : {}),
              },
              botIdentity: { botId: ilinkBotId, botName: existing.name || 'WeChat Bot' },
            });
            await coordinator.publishSync({ channelId: targetChannelId, action: 'reload' });
            return { ...polled.session, channelId: targetChannelId };
          }
        }
        const created = await store.create({
          id: randomUUID(),
          workspaceId: owner.workspaceId,
          ownerId: owner.ownerId,
          platform: 'wechat',
          name: 'WeChat',
          enabled: true,
          transport: 'polling',
          config: normalizeAndValidateChannelConfig('wechat', {
            wechatMode: 'ilink',
            ilinkBaseUrl: safeBaseUrl,
            accessPolicy: 'pairing',
            autoClaimOwner: true,
            allowedSenders: ilinkUserId ? [ilinkUserId] : [],
          }),
          credentials: {
            ilinkBotToken: botToken,
            ...(ilinkBotId ? { ilinkBotId } : {}),
            ...(ilinkUserId ? { ilinkUserId } : {}),
          },
          webhookSecretHash: null,
          botIdentity: { botId: ilinkBotId, botName: 'WeChat Bot' },
        });
        await coordinator.publishSync({ channelId: created.id, action: 'reload' });
        return { ...polled.session, channelId: created.id };
      }
      return polled.session;
    },

    async handleWebhook(channelId: string, req: WebhookHttpInput): Promise<WebhookHttpOutput> {
      const channel = await store.getByIdPublic(channelId);
      if (!channel || !channel.enabled) {
        return { status: 404, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Channel not found or disabled.' }) };
      }
      if (channel.transport !== 'webhook' || (channel.platform === 'wechat' && channel.config.wechatMode !== 'wecom')) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Channel is not configured for webhook transport.' }) };
      }
      if (!hasWebhookVerificationCredentials(channel)) {
        return { status: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Webhook verification credentials are not configured.' }) };
      }
      const adapter = getChannelAdapter(channel.platform);
      if (!adapter.handleWebhook) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Webhook mode is not supported for this platform.' }) };
      }
      return adapter.handleWebhook(channel, req, {
        onInbound: async (event) => {
          const fresh = await store.getByIdPublic(channelId);
          if (!fresh || !fresh.enabled) return;
          await router.handleInbound(fresh, event);
        },
      });
    },

    async simulateMessage(owner: ChannelOwner, id: string, input: ChannelSimulateInput): Promise<ChannelSimulateResult> {
      const channel = await requireOwned(owner, id);
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text) {
        throw new CloudError('INVALID_ARGUMENT', 'Message text is required.', { status: 400 });
      }
      const chatId = input.chatId?.trim() || 'simulator';
      return router.handleInbound(
        channel,
        {
          channelId: channel.id,
          platform: channel.platform,
          eventId: `sim_${randomUUID()}`,
          chatId,
          threadKey: `sim:${chatId}`,
          senderId: input.senderId?.trim() || `owner:${owner.ownerId}`,
          senderName: input.senderName?.trim() || 'Simulator',
          chatType: input.chatType === 'group' ? 'group' : 'dm',
          isMentioned: input.isMentioned ?? true,
          text,
        },
        { dryRun: true },
      );
    },

    async listSessions(owner: ChannelOwner, id: string) {
      await requireOwned(owner, id);
      return { sessions: await store.listSessions(id, 50) };
    },

    async listMessages(owner: ChannelOwner, id: string) {
      await requireOwned(owner, id);
      return { messages: await store.listMessages(id, 50) };
    },

    async listPairings(owner: ChannelOwner, id: string) {
      await requireOwned(owner, id);
      return { pairings: await store.listPairings(id, 50) };
    },

    async createCollaboratorInvite(owner: ChannelOwner, id: string, note?: string): Promise<{ pairing: ChannelPairingRecord; joinCommand: string }> {
      await requireOwned(owner, id);
      const code = generatePairingCode(8);
      const pairing = await store.createPairing({
        channelId: id,
        kind: 'collaborator_invite',
        code,
        externalSenderName: note?.trim() ? note.trim().slice(0, 80) : null,
        role: 'collaborator',
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      });
      return { pairing, joinCommand: `/join ${code}` };
    },

    async decidePairing(
      owner: ChannelOwner,
      id: string,
      pairingId: string,
      approved: boolean,
    ): Promise<{ pairing: ChannelPairingRecord; channel: ChannelSummary }> {
      const channel = await requireOwned(owner, id);
      const pairing = await store.findPairingById(id, pairingId);
      if (!pairing) {
        throw new CloudError('NOT_FOUND', 'Pairing request not found.', { status: 404 });
      }
      const nextStatus = approved ? 'approved' : 'rejected';
      const updatedPairing = await store.updatePairingStatus(id, pairingId, nextStatus);
      let updatedChannel = channel;
      if (approved && pairing.externalSenderId) {
        const nextAllowed = [...new Set([...channel.config.allowedSenders, pairing.externalSenderId])];
        const nextCollaborators = pairing.role === 'owner'
          ? (channel.config.collaboratorSenders ?? [])
          : [...new Set([...(channel.config.collaboratorSenders ?? []), pairing.externalSenderId])];
        const saved = await store.update(owner, id, {
          config: {
            ...channel.config,
            allowedSenders: nextAllowed,
            collaboratorSenders: nextCollaborators,
          },
        });
        if (saved) updatedChannel = saved;
      }
      return {
        pairing: updatedPairing ?? { ...pairing, status: nextStatus },
        channel: summarizeChannel(updatedChannel, publicOrigin),
      };
    },
  };
}

export type ChannelService = ReturnType<typeof createChannelService>;
