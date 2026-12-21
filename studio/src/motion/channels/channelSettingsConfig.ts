import {
  CHANNEL_PLATFORMS,
  type ChannelAccessPolicy,
  type ChannelCredentialsInput,
  type ChannelPairingRecord,
  type ChannelPlatform,
  type ChannelSummary,
  type ChannelTransport,
} from '../../../../shared/channels';

export type ChannelsListResponse = {
  channels: ChannelSummary[];
};

export type PairingsResponse = {
  pairings: ChannelPairingRecord[];
};

export type CloudFieldSpec = {
  key: 'appId' | 'appSecret' | 'botToken' | 'appToken';
  label: string;
  placeholder: string;
  secret: boolean;
};

export type CloudPlatformConfig = {
  id: ChannelPlatform;
  name: string;
  transport: ChannelTransport;
  transportLabel: string;
  summary: string;
  consoleUrl: string;
  consoleLabel: string;
  fields: readonly CloudFieldSpec[];
  setupSteps: readonly string[];
};

const FEISHU_CONSOLE_URL = ['https://open', 'feishu', 'cn/app'].join('.');

/**
 * Pure cloud long-connection channel specifications.
 * Strictly limited to Feishu WS, Discord Gateway, and Slack Socket Mode.
 */
export const CLOUD_PLATFORM_SPECS: readonly CloudPlatformConfig[] = [
  {
    id: 'feishu',
    name: 'Feishu / Lark',
    transport: 'feishu_ws',
    transportLabel: 'WS long connection',
    summary: 'Connect your Feishu or Lark bot over a persistent WebSocket long connection.',
    consoleUrl: FEISHU_CONSOLE_URL,
    consoleLabel: 'Open Feishu Developer Console',
    fields: [
      { key: 'appId', label: 'App ID', placeholder: 'cli_xxxxxxxxxxxxxxxx', secret: false },
      { key: 'appSecret', label: 'App secret', placeholder: 'Paste App Secret', secret: true },
    ],
    setupSteps: [
      'Create a self-built app in Feishu Open Platform and enable Bot capability.',
      'Enable WebSocket long connection under Events & Callbacks and subscribe to im.message.receive_v1.',
      'Paste App ID and App Secret below, then publish a version in Feishu Console.',
    ],
  },
  {
    id: 'discord',
    name: 'Discord',
    transport: 'discord_gateway',
    transportLabel: 'Gateway long connection',
    summary: 'Connect your Discord bot over Discord Gateway without any public callback URL.',
    consoleUrl: 'https://discord.com/developers/applications',
    consoleLabel: 'Open Discord Developer Portal',
    fields: [
      { key: 'botToken', label: 'Bot token', placeholder: 'Paste Discord Bot Token', secret: true },
    ],
    setupSteps: [
      'Create an application in Discord Developer Portal and open the Bot tab.',
      'Enable Message Content Intent under Privileged Gateway Intents.',
      'Copy the Bot Token and invite the bot to your server or start a DM.',
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    transport: 'slack_socket_mode',
    transportLabel: 'Socket Mode long connection',
    summary: 'Connect your Slack app via Socket Mode using Bot and App-Level tokens.',
    consoleUrl: 'https://api.slack.com/apps',
    consoleLabel: 'Open Slack App Dashboard',
    fields: [
      { key: 'botToken', label: 'Bot token', placeholder: 'xoxb-...', secret: true },
      { key: 'appToken', label: 'App token', placeholder: 'xapp-...', secret: true },
    ],
    setupSteps: [
      'Enable Socket Mode in your Slack app and generate an App-Level Token (connections:write).',
      'Subscribe to app_mention and message.im bot events and install the app to your workspace.',
      'Paste the Bot User OAuth Token (xoxb-) and App-Level Token (xapp-) below.',
    ],
  },
];

export const CLOUD_PLATFORM_BY_ID: Record<ChannelPlatform, CloudPlatformConfig> = {
  feishu: CLOUD_PLATFORM_SPECS[0],
  discord: CLOUD_PLATFORM_SPECS[1],
  slack: CLOUD_PLATFORM_SPECS[2],
};

export const FEISHU_PERMISSIONS_JSON = JSON.stringify(
  {
    scopes: {
      tenant: [
        'im:message',
        'im:message.p2p_msg:readonly',
        'im:message.group_at_msg:readonly',
        'im:message:send_as_bot',
        'im:resource',
      ],
      user: [],
    },
  },
  null,
  2,
);

export type ChannelFormState = {
  editingId: string | null;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  credentials: ChannelCredentialsInput;
  feishuDomain: 'feishu' | 'lark';
  accessPolicy: ChannelAccessPolicy;
  groupRequireMention: boolean;
  allowWebDeploy: boolean;
};

export function createEmptyForm(platform: ChannelPlatform = 'feishu'): ChannelFormState {
  return {
    editingId: null,
    platform,
    name: '',
    enabled: true,
    credentials: {},
    feishuDomain: 'feishu',
    accessPolicy: 'pairing',
    groupRequireMention: true,
    allowWebDeploy: true,
  };
}

export function formFromChannel(channel: ChannelSummary): ChannelFormState {
  const domain = channel.config.domain === 'lark' ? 'lark' : 'feishu';
  return {
    editingId: channel.id,
    platform: channel.platform,
    name: channel.name,
    enabled: channel.enabled,
    credentials: {},
    feishuDomain: domain,
    accessPolicy: channel.config.accessPolicy,
    groupRequireMention: channel.config.groupRequireMention,
    allowWebDeploy: channel.config.allowWebDeploy,
  };
}

export function extractFeishuCredentials(raw: string): { appId?: string; appSecret?: string } {
  const appIdMatch = raw.match(/\b(cli_[a-zA-Z0-9]{8,40})\b/);
  const secretLabeled = raw.match(/(?:app[_\s-]*secret|secret)\s*[:=：]\s*["']?([a-zA-Z0-9_-]{16,80})["']?/i);
  let appSecret = secretLabeled?.[1];
  if (!appSecret && appIdMatch) {
    const tokens = raw
      .replace(appIdMatch[1], ' ')
      .split(/[\s,;:="']+/)
      .filter((tok) => /^[a-zA-Z0-9_-]{20,80}$/.test(tok) && !tok.startsWith('cli_'));
    if (tokens.length === 1) appSecret = tokens[0];
  }
  return { appId: appIdMatch?.[1], appSecret };
}

export function statusTone(channel: ChannelSummary): 'connected' | 'connecting' | 'error' | 'disabled' {
  if (!channel.enabled) return 'disabled';
  if (channel.status === 'connected') return 'connected';
  if (channel.status === 'connecting') return 'connecting';
  if (channel.status === 'error' || channel.lastError) return 'error';
  return 'connecting';
}

export function statusLabel(tone: ReturnType<typeof statusTone>): string {
  if (tone === 'connected') return 'Connected';
  if (tone === 'connecting') return 'Connecting';
  if (tone === 'error') return 'Attention needed';
  return 'Paused';
}

export function isSupportedPlatform(value: unknown): value is ChannelPlatform {
  return typeof value === 'string' && (CHANNEL_PLATFORMS as readonly string[]).includes(value);
}
