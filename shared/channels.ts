/**
 * Shared contracts for multi-platform Bot Channels connecting Feishu/Lark,
 * Discord, WeChat (iLink QR / WeCom), QQ, Telegram, and Slack bots to Super Agent.
 *
 * Strictly erasable TypeScript with zero Node-only or browser-only imports so
 * `src/`, `server.ts`, `gateway/`, and `studio/` share one canonical contract.
 */

export const CHANNEL_PLATFORMS = [
  'feishu',
  'discord',
  'wechat',
  'qq',
  'telegram',
  'slack',
] as const;

export type ChannelPlatform = typeof CHANNEL_PLATFORMS[number];

export const CHANNEL_TRANSPORTS = [
  'websocket',
  'polling',
  'socket',
  'webhook',
] as const;

export type ChannelTransport = typeof CHANNEL_TRANSPORTS[number];

export const CHANNEL_ACCESS_POLICIES = [
  'pairing',
  'allowlist',
  'open',
] as const;

export type ChannelAccessPolicy = typeof CHANNEL_ACCESS_POLICIES[number];

export const CHANNEL_PAID_MEDIA_POLICIES = [
  'auto',
  'ask',
  'forbid',
] as const;

export type ChannelPaidMediaPolicy = typeof CHANNEL_PAID_MEDIA_POLICIES[number];

export const CHANNEL_STATUSES = [
  'disconnected',
  'connecting',
  'connected',
  'error',
] as const;

export type ChannelStatus = typeof CHANNEL_STATUSES[number];

export const CHANNEL_CREDENTIAL_FIELDS = [
  'appId',
  'appSecret',
  'verificationToken',
  'encryptKey',
  'botToken',
  'applicationId',
  'publicKey',
  'appToken',
  'signingSecret',
  'webhookSecret',
  'ilinkBotToken',
  'ilinkBotId',
  'ilinkUserId',
  'corpId',
  'agentId',
  'corpSecret',
  'wecomToken',
  'encodingAesKey',
] as const;

export type ChannelCredentialField = typeof CHANNEL_CREDENTIAL_FIELDS[number];

export type ChannelCredentialFieldSpec = {
  key: ChannelCredentialField;
  label: string;
  placeholder: string;
  secret: boolean;
  requiredFor?: readonly ChannelTransport[];
  requiredWhen?: 'wecom' | 'ilink';
  advanced?: boolean;
};

export type ChannelPlatformSpec = {
  id: ChannelPlatform;
  name: string;
  shortDescription: string;
  defaultTransport: ChannelTransport;
  supportedTransports: readonly ChannelTransport[];
  credentialFields: readonly ChannelCredentialFieldSpec[];
  docsSlug: string;
  supportsMediaUpload: boolean;
  supportsQrLogin: boolean;
  maxMessageChars: number;
};

export const CHANNEL_PLATFORM_CATALOG: readonly ChannelPlatformSpec[] = [
  {
    id: 'feishu',
    name: 'Feishu / Lark',
    shortDescription: 'Enterprise chat bot with WebSocket long connection (no public IP needed) or Webhook.',
    defaultTransport: 'websocket',
    supportedTransports: ['websocket', 'webhook'],
    credentialFields: [
      { key: 'appId', label: 'App ID', placeholder: 'cli_a1b2c3d4e5f6', secret: false, requiredFor: ['websocket', 'webhook'] },
      { key: 'appSecret', label: 'App Secret', placeholder: 'Paste App Secret from Feishu Open Platform', secret: true, requiredFor: ['websocket', 'webhook'] },
      { key: 'verificationToken', label: 'Verification Token', placeholder: 'Optional for Webhook event verification', secret: true, advanced: true },
      { key: 'encryptKey', label: 'Encrypt Key', placeholder: 'Optional for Webhook payload decryption', secret: true, advanced: true },
    ],
    docsSlug: 'docs/channels/feishu.md',
    supportsMediaUpload: true,
    supportsQrLogin: false,
    maxMessageChars: 4000,
  },
  {
    id: 'discord',
    name: 'Discord',
    shortDescription: 'Server and DM bot over Gateway WebSocket or signed Interactions Webhook.',
    defaultTransport: 'websocket',
    supportedTransports: ['websocket', 'webhook'],
    credentialFields: [
      { key: 'botToken', label: 'Bot Token', placeholder: 'Paste Bot Token from Discord Developer Portal', secret: true, requiredFor: ['websocket'] },
      { key: 'applicationId', label: 'Application ID', placeholder: '123456789012345678', secret: false, advanced: true },
      { key: 'publicKey', label: 'Public Key', placeholder: 'Hex Ed25519 key for Webhook verification', secret: false, requiredFor: ['webhook'], advanced: true },
    ],
    docsSlug: 'docs/channels/discord.md',
    supportsMediaUpload: true,
    supportsQrLogin: false,
    maxMessageChars: 2000,
  },
  {
    id: 'wechat',
    name: 'WeChat',
    shortDescription: 'Personal WeChat QR scan login (official iLink Bot API) or Enterprise WeCom.',
    defaultTransport: 'polling',
    supportedTransports: ['polling', 'webhook'],
    credentialFields: [
      { key: 'ilinkBotToken', label: 'Bot Token', placeholder: 'Filled automatically after QR scan', secret: true, requiredWhen: 'ilink', advanced: true },
      { key: 'ilinkBotId', label: 'Bot ID', placeholder: 'Filled automatically after QR scan', secret: false, requiredWhen: 'ilink', advanced: true },
      { key: 'ilinkUserId', label: 'Owner User ID', placeholder: 'Filled automatically after QR scan', secret: false, advanced: true },
      { key: 'corpId', label: 'Corp ID', placeholder: 'ww1234567890abcdef', secret: false, requiredWhen: 'wecom' },
      { key: 'agentId', label: 'Agent ID', placeholder: '1000002', secret: false, requiredWhen: 'wecom' },
      { key: 'corpSecret', label: 'Corp Secret', placeholder: 'Paste WeCom application Secret', secret: true, requiredWhen: 'wecom' },
      { key: 'wecomToken', label: 'Callback Token', placeholder: 'WeCom callback Token', secret: true, requiredWhen: 'wecom', advanced: true },
      { key: 'encodingAesKey', label: 'EncodingAESKey', placeholder: '43-character AES key for WeCom callback', secret: true, requiredWhen: 'wecom', advanced: true },
    ],
    docsSlug: 'docs/channels/wechat.md',
    supportsMediaUpload: false,
    supportsQrLogin: true,
    maxMessageChars: 2000,
  },
  {
    id: 'qq',
    name: 'QQ',
    shortDescription: 'Official QQ Bot API v2 supporting C2C DMs, group @mentions, and guild channels.',
    defaultTransport: 'websocket',
    supportedTransports: ['websocket', 'webhook'],
    credentialFields: [
      { key: 'appId', label: 'App ID', placeholder: '102030405', secret: false, requiredFor: ['websocket', 'webhook'] },
      { key: 'appSecret', label: 'App Secret', placeholder: 'Paste App Secret from QQ Open Platform', secret: true, requiredFor: ['websocket', 'webhook'] },
    ],
    docsSlug: 'docs/channels/qq.md',
    supportsMediaUpload: true,
    supportsQrLogin: false,
    maxMessageChars: 2000,
  },
  {
    id: 'telegram',
    name: 'Telegram',
    shortDescription: 'Fast Bot API integration via Long Polling or Webhook with inline buttons and media.',
    defaultTransport: 'polling',
    supportedTransports: ['polling', 'webhook'],
    credentialFields: [
      { key: 'botToken', label: 'Bot Token', placeholder: '123456789:AAH...', secret: true, requiredFor: ['polling', 'webhook'] },
      { key: 'webhookSecret', label: 'Webhook Secret Token', placeholder: 'Optional secret header check for Webhook mode', secret: true, advanced: true },
    ],
    docsSlug: 'docs/channels/telegram.md',
    supportsMediaUpload: true,
    supportsQrLogin: false,
    maxMessageChars: 4096,
  },
  {
    id: 'slack',
    name: 'Slack',
    shortDescription: 'Workspace bot via Socket Mode (no public URL) or Events API Webhook.',
    defaultTransport: 'socket',
    supportedTransports: ['socket', 'webhook'],
    credentialFields: [
      { key: 'botToken', label: 'Bot Token (xoxb-...)', placeholder: 'xoxb-...', secret: true, requiredFor: ['socket', 'webhook'] },
      { key: 'appToken', label: 'App Token (xapp-...)', placeholder: 'xapp-...', secret: true, requiredFor: ['socket'] },
      { key: 'signingSecret', label: 'Signing Secret', placeholder: 'Required for Events API Webhook mode', secret: true, requiredFor: ['webhook'], advanced: true },
    ],
    docsSlug: 'docs/channels/slack.md',
    supportsMediaUpload: true,
    supportsQrLogin: false,
    maxMessageChars: 3900,
  },
] as const;

export const CHANNEL_PLATFORM_BY_ID: Readonly<Record<ChannelPlatform, ChannelPlatformSpec>> =
  Object.fromEntries(CHANNEL_PLATFORM_CATALOG.map((spec) => [spec.id, spec])) as Record<ChannelPlatform, ChannelPlatformSpec>;

export const CHANNELS_API = '/cloud-api/channels';

export type ChannelSlashCommandSpec = {
  command: string;
  usage: string;
  description: string;
};

export const CHANNEL_SLASH_COMMANDS: readonly ChannelSlashCommandSpec[] = [
  { command: '/help', usage: '/help', description: 'Show OpenDesign studios, capabilities, and bot commands.' },
  { command: '/new', usage: '/new [prompt]', description: 'Start a fresh OpenDesign task.' },
  { command: '/status', usage: '/status', description: 'Check the active OpenDesign task, outputs, and studio links.' },
  { command: '/stop', usage: '/stop', description: 'Stop the currently running OpenDesign task.' },
  { command: '/deploy', usage: '/deploy [status|stop|game|design|motion] [projectId]', description: 'Publish or manage a live HTTPS share link for the latest project.' },
  { command: '/invite', usage: '/invite [note]', description: 'Generate a collaborator join code and share workspace invite links.' },
  { command: '/join', usage: '/join <code>', description: 'Redeem a collaborator invite code to gain bot access.' },
  { command: '/approve', usage: '/approve [approvalId]', description: 'Approve a pending confirmation request.' },
  { command: '/reject', usage: '/reject [approvalId]', description: 'Decline a pending confirmation request.' },
] as const;

export const CHANNEL_ROUTING_MODES = [
  'personal_agent',
  'direct_session',
] as const;

export type ChannelRoutingMode = typeof CHANNEL_ROUTING_MODES[number];

export type ChannelConfig = {
  domain?: 'feishu' | 'lark';
  sandbox?: boolean;
  wechatMode?: 'ilink' | 'wecom';
  ilinkBaseUrl?: string;
  accessPolicy: ChannelAccessPolicy;
  autoClaimOwner?: boolean;
  allowedSenders: string[];
  collaboratorSenders?: string[];
  routingMode?: ChannelRoutingMode;
  groupRequireMention: boolean;
  paidGenerationPolicy: ChannelPaidMediaPolicy;
  allowWebDeploy: boolean;
  requireDeployApproval: boolean;
  defaultModel?: string;
};

export const DEFAULT_CHANNEL_CONFIG: ChannelConfig = {
  accessPolicy: 'pairing',
  allowedSenders: [],
  collaboratorSenders: [],
  routingMode: 'personal_agent',
  groupRequireMention: true,
  paidGenerationPolicy: 'auto',
  allowWebDeploy: true,
  requireDeployApproval: false,
};

export type ChannelCredentialsInput = Partial<Record<ChannelCredentialField, string>>;

export type ChannelCredentialsMask = {
  configuredFields: ChannelCredentialField[];
  hints: Partial<Record<ChannelCredentialField, string>>;
};

export type ChannelBotIdentity = {
  botId?: string;
  botName?: string;
  botUsername?: string;
  teamName?: string;
};

export type ChannelSummary = {
  id: string;
  workspaceId: string;
  ownerId: string;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  transport: ChannelTransport;
  config: ChannelConfig;
  credentials: ChannelCredentialsMask;
  hasWebhookSecret: boolean;
  webhookUrl: string;
  botIdentity: ChannelBotIdentity | null;
  status: ChannelStatus;
  lastError: string | null;
  lastConnectedAt: string | null;
  lastEventAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChannelCreateInput = {
  platform: ChannelPlatform;
  name?: string;
  enabled?: boolean;
  transport?: ChannelTransport;
  config?: Partial<ChannelConfig>;
  credentials?: ChannelCredentialsInput;
};

export type ChannelUpdateInput = {
  name?: string;
  enabled?: boolean;
  transport?: ChannelTransport;
  config?: Partial<ChannelConfig>;
  credentials?: ChannelCredentialsInput;
  rotateWebhookSecret?: boolean;
};

export type ChannelTestResult = {
  ok: boolean;
  botIdentity?: ChannelBotIdentity;
  message?: string;
  error?: string;
};

export type ChannelSessionRecord = {
  channelId: string;
  externalThreadKey: string;
  externalChatId: string;
  externalSenderId: string;
  externalSenderName: string | null;
  superAgentChatId: string;
  contextMeta: Record<string, unknown> | null;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
};

export type ChannelPairingKind = 'pairing_request' | 'collaborator_invite';
export type ChannelPairingStatus = 'pending' | 'approved' | 'rejected' | 'used' | 'expired';

export type ChannelPairingRecord = {
  id: string;
  channelId: string;
  kind: ChannelPairingKind;
  code: string;
  externalSenderId: string | null;
  externalSenderName: string | null;
  role: string;
  status: ChannelPairingStatus;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

export const PERSONAL_AGENT_SESSION_ID = 'personal-agent';

export type ChannelMessageStatus = 'received' | 'accepted' | 'sent' | 'failed' | 'ignored';

export type ChannelMessageRecord = {
  id: string;
  channelId: string;
  externalEventId: string | null;
  direction: 'inbound' | 'outbound';
  externalChatId: string;
  externalSenderId: string | null;
  superAgentChatId: string | null;
  summary: string;
  status: ChannelMessageStatus;
  error: string | null;
  createdAt: string;
};

export type ChannelWechatQrStatus = 'wait' | 'scaned' | 'confirmed' | 'expired' | 'error';

export type ChannelWechatQrSession = {
  sessionId: string;
  status: ChannelWechatQrStatus;
  qrcodeSvg?: string;
  qrcodeUrl?: string;
  channelId?: string;
  botIdentity?: ChannelBotIdentity;
  error?: string;
  expiresAt: string;
};

export type ChannelSimulateInput = {
  text: string;
  senderId?: string;
  senderName?: string;
  chatId?: string;
  chatType?: 'dm' | 'group';
  isMentioned?: boolean;
};

export type ChannelSimulateReplyLink = {
  label: string;
  url: string;
};

export type ChannelSimulateReplyAction = {
  id: string;
  label: string;
  kind: 'approve' | 'reject' | 'deploy';
};

export type ChannelSimulateResult = {
  handled: boolean;
  ignoredReason?: string;
  command?: string;
  superAgentChatId?: string;
  replies: Array<{
    title?: string;
    text: string;
    links?: ChannelSimulateReplyLink[];
    mediaCount?: number;
    actions?: ChannelSimulateReplyAction[];
  }>;
};

export function isChannelPlatform(value: unknown): value is ChannelPlatform {
  return typeof value === 'string' && (CHANNEL_PLATFORMS as readonly string[]).includes(value);
}

export function isChannelTransport(value: unknown): value is ChannelTransport {
  return typeof value === 'string' && (CHANNEL_TRANSPORTS as readonly string[]).includes(value);
}

export function isChannelAccessPolicy(value: unknown): value is ChannelAccessPolicy {
  return typeof value === 'string' && (CHANNEL_ACCESS_POLICIES as readonly string[]).includes(value);
}

export function isChannelPaidMediaPolicy(value: unknown): value is ChannelPaidMediaPolicy {
  return typeof value === 'string' && (CHANNEL_PAID_MEDIA_POLICIES as readonly string[]).includes(value);
}

export function normalizeChannelConfig(
  platform: ChannelPlatform,
  raw?: Partial<ChannelConfig> | null,
): ChannelConfig {
  const base = DEFAULT_CHANNEL_CONFIG;
  const accessPolicy = isChannelAccessPolicy(raw?.accessPolicy) ? raw.accessPolicy : base.accessPolicy;
  const paidGenerationPolicy = isChannelPaidMediaPolicy(raw?.paidGenerationPolicy)
    ? raw.paidGenerationPolicy
    : accessPolicy === 'open'
      ? 'ask'
      : base.paidGenerationPolicy;
  const allowedSenders = Array.isArray(raw?.allowedSenders)
    ? [...new Set(raw.allowedSenders.map((id) => String(id).trim()).filter(Boolean))].slice(0, 500)
    : [];
  const collaboratorSenders = Array.isArray(raw?.collaboratorSenders)
    ? [...new Set(raw.collaboratorSenders.map((id) => String(id).trim()).filter(Boolean))].slice(0, 200)
    : [];
  const routingMode: ChannelRoutingMode = raw?.routingMode === 'direct_session'
    ? 'direct_session'
    : 'personal_agent';
  const config: ChannelConfig = {
    accessPolicy,
    allowedSenders,
    collaboratorSenders,
    routingMode,
    groupRequireMention: typeof raw?.groupRequireMention === 'boolean' ? raw.groupRequireMention : base.groupRequireMention,
    paidGenerationPolicy,
    allowWebDeploy: typeof raw?.allowWebDeploy === 'boolean' ? raw.allowWebDeploy : base.allowWebDeploy,
    requireDeployApproval: typeof raw?.requireDeployApproval === 'boolean' ? raw.requireDeployApproval : base.requireDeployApproval,
  };
  if (typeof raw?.autoClaimOwner === 'boolean') {
    config.autoClaimOwner = raw.autoClaimOwner;
  }
  if (platform === 'feishu') {
    config.domain = raw?.domain === 'lark' ? 'lark' : 'feishu';
  }
  if (platform === 'qq' && typeof raw?.sandbox === 'boolean') {
    config.sandbox = raw.sandbox;
  }
  if (platform === 'wechat') {
    config.wechatMode = raw?.wechatMode === 'wecom' ? 'wecom' : 'ilink';
    if (typeof raw?.ilinkBaseUrl === 'string' && raw.ilinkBaseUrl.trim()) {
      config.ilinkBaseUrl = raw.ilinkBaseUrl.trim().replace(/\/+$/, '');
    }
  }
  if (typeof raw?.defaultModel === 'string' && raw.defaultModel.trim()) {
    config.defaultModel = raw.defaultModel.trim().slice(0, 120);
  }
  return config;
}

/**
 * Splits a long message into platform-safe chunks, preferring paragraph, line,
 * and sentence boundaries while avoiding breaking HTTPS URLs mid-token.
 */
export function chunkChannelText(text: string, maxChars: number): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const limit = Math.max(64, Math.floor(maxChars));
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit + 1);
    let splitAt = -1;

    // 1. Prefer paragraph break in the second half.
    const paragraphIdx = window.lastIndexOf('\n\n');
    if (paragraphIdx >= Math.floor(limit * 0.4)) {
      splitAt = paragraphIdx;
    }
    // 2. Prefer single newline.
    if (splitAt < 0) {
      const lineIdx = window.lastIndexOf('\n');
      if (lineIdx >= Math.floor(limit * 0.4)) {
        splitAt = lineIdx;
      }
    }
    // 3. Prefer sentence boundary or whitespace outside URLs.
    if (splitAt < 0) {
      for (let i = limit; i >= Math.floor(limit * 0.5); i -= 1) {
        const ch = remaining[i];
        if (ch === ' ' || ch === '\t' || ch === '。' || ch === '！' || ch === '？') {
          splitAt = ch === ' ' || ch === '\t' ? i : i + 1;
          break;
        }
      }
    }
    // 4. Last resort: hard split, backing up if inside a URL token.
    if (splitAt <= 0) {
      const lastSpace = remaining.slice(0, limit).lastIndexOf(' ');
      if (lastSpace > 0 && /https?:\/\/\S+$/i.test(remaining.slice(0, limit))) {
        splitAt = lastSpace;
      } else {
        splitAt = limit;
      }
    }

    const head = remaining.slice(0, splitAt).trim();
    if (head) chunks.push(head);
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.trim()) chunks.push(remaining.trim());
  return chunks;
}
